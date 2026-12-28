import type { Client } from "pg";
import { z } from "zod";
import { draftSchema, draftScopeSchema, readDraftInputSchema, saveDraftInputSchema,
  type DraftScope, type SaveDraftInput } from "../../shared/draft.ts";
import { validateAdvice } from "./advice.ts";
import { connectDatabase } from "./database.ts";

type Row = { version: number; content_json: unknown; updated_by: string; updated_at: Date };
function fromRow(row: Row) {
  return draftSchema.parse({ version: row.version, content: row.content_json,
    updatedBy: row.updated_by, updatedAt: row.updated_at.toISOString() });
}

export async function readDraft(client: Client, rawScope: DraftScope, version?: number) {
  const scope = draftScopeSchema.parse(rawScope);
  readDraftInputSchema.parse({ version });
  const result = await client.query<Row>(`SELECT version, content_json, updated_by, updated_at
    FROM incident_draft_revision WHERE workspace_id=$1 AND issue_id=$2
    AND ($3::integer IS NULL OR version=$3) ORDER BY version DESC LIMIT 1`,
  [scope.workspaceId, scope.issueId, version ?? null]);
  return result.rows[0] ? fromRow(result.rows[0]) : null;
}

/** Owns a transaction on an idle dedicated connection. Versions are immutable snapshots. */
export async function saveDraft(client: Client, rawScope: DraftScope, raw: SaveDraftInput, actorId: string) {
  const scope = draftScopeSchema.parse(rawScope);
  const input = saveDraftInputSchema.parse(raw);
  z.string().uuid().parse(actorId);
  if (input.content.source) validateAdvice(input.content.source.advice, input.content.source.evidence);
  if (Buffer.byteLength(JSON.stringify(input.content), "utf8") > 48 * 1024) throw new Error("Draft snapshot too large");
  await client.query("BEGIN");
  try {
    // Serialize even the first save, when no row exists to lock. Hash collisions only add contention.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 71253))",
      [`${scope.workspaceId}:${scope.issueId}`]);
    const current = await readDraft(client, scope);
    if ((current?.version ?? 0) !== input.expectedVersion) {
      await client.query("COMMIT");
      return { status: "conflict" as const, current };
    }
    const result = await client.query<Row>(`INSERT INTO incident_draft_revision
      (workspace_id, issue_id, version, content_json, updated_by) VALUES ($1,$2,$3,$4,$5)
      RETURNING version, content_json, updated_by, updated_at`,
    [scope.workspaceId, scope.issueId, input.expectedVersion + 1, JSON.stringify(input.content), actorId]);
    const draft = fromRow(result.rows[0]);
    await client.query("COMMIT");
    return { status: "saved" as const, draft };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export function createDraftService() {
  const withClient = async <T>(run: (client: Client) => Promise<T>) => {
    const client = await connectDatabase();
    try {
      await client.query("SET statement_timeout = '2500ms'");
      return await run(client);
    } finally { await client.end(); }
  };
  return {
    read: (scope: DraftScope, version?: number) => withClient((client) => readDraft(client, scope, version)),
    save: (scope: DraftScope, input: SaveDraftInput, actorId: string) =>
      withClient((client) => saveDraft(client, scope, input, actorId)),
  };
}
export type DraftService = ReturnType<typeof createDraftService>;
