import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { z } from "zod";
import { draftScopeSchema, type DraftScope } from "../../shared/draft.ts";
import { submitTicketInputSchema, ticketOperationSchema, type SubmitTicketInput } from "../../shared/ticket.ts";
import { connectDatabase } from "./database.ts";
import { readDraft } from "./drafts.ts";
import { createLocalTicketAdapter, providerTicketSchema, TicketRejected, type TicketAdapter } from "./ticket-adapter.ts";

type Row = { id: string; provider: string; state: string; snapshot_json: unknown;
  approved_by: string; external_id: string | null; created_at: Date; updated_at: Date };
function fromRow(row: Row) {
  return ticketOperationSchema.parse({ id: row.id, provider: row.provider, state: row.state,
    snapshot: row.snapshot_json, approvedBy: row.approved_by, externalId: row.external_id,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() });
}

export async function readTicketOperation(client: Client, rawScope: DraftScope) {
  const scope = draftScopeSchema.parse(rawScope);
  // A lost worker may have sent a request. Expiry never grants another creation attempt.
  await client.query(`UPDATE incident_ticket_operation SET state='needs_reconcile', updated_at=clock_timestamp()
    WHERE workspace_id=$1 AND issue_id=$2 AND provider='local_demo' AND state='submitting'
    AND started_at < clock_timestamp() - interval '2 minutes'`, [scope.workspaceId, scope.issueId]);
  const result = await client.query<Row>(`SELECT * FROM incident_ticket_operation
    WHERE workspace_id=$1 AND issue_id=$2 AND provider='local_demo'`, [scope.workspaceId, scope.issueId]);
  return result.rows[0] ? fromRow(result.rows[0]) : null;
}

/** Freezes a human-approved revision; this function never calls an external provider. */
export async function approveTicket(client: Client, rawScope: DraftScope, raw: SubmitTicketInput, actorId: string) {
  const scope = draftScopeSchema.parse(rawScope);
  const input = submitTicketInputSchema.parse(raw);
  z.string().uuid().parse(actorId);
  await client.query("BEGIN");
  try {
    // Share the draft writer's lock so approval and a new revision have a definite order.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 71253))",
      [`${scope.workspaceId}:${scope.issueId}`]);
    const existing = await readTicketOperation(client, scope);
    if (existing) {
      await client.query("COMMIT");
      return { status: "existing" as const, operation: existing };
    }
    const draft = await readDraft(client, scope);
    if (!draft || draft.version !== input.approvedVersion) {
      await client.query("COMMIT");
      return { status: "conflict" as const, currentVersion: draft?.version ?? null };
    }
    const result = await client.query<Row>(`INSERT INTO incident_ticket_operation
      (workspace_id, issue_id, provider, id, state, snapshot_json, approved_by)
      VALUES ($1,$2,'local_demo',$3,'approved',$4,$5) RETURNING *`,
    [scope.workspaceId, scope.issueId, randomUUID(), JSON.stringify(draft), actorId]);
    const operation = fromRow(result.rows[0]);
    await client.query("COMMIT");
    return { status: "recorded" as const, operation };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/** Internal adapter boundary: only the winning UPDATE may send a creation request. */
export async function claimTicketOperation(client: Client, rawScope: DraftScope, operationId: string) {
  const scope = draftScopeSchema.parse(rawScope);
  z.string().uuid().parse(operationId);
  const result = await client.query<Row>(`UPDATE incident_ticket_operation
    SET state='submitting', started_at=clock_timestamp(), updated_at=clock_timestamp()
    WHERE workspace_id=$1 AND issue_id=$2 AND provider='local_demo' AND id=$3 AND state='approved'
    RETURNING *`, [scope.workspaceId, scope.issueId, operationId]);
  return result.rows[0] ? fromRow(result.rows[0]) : null;
}

const outcomeSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("submitted"), externalId: z.string().trim().min(1).max(200) }).strict(),
  z.object({ state: z.literal("needs_reconcile") }).strict(),
  z.object({ state: z.literal("failed") }).strict(),
]);
/** Failed means the adapter has definitive evidence that no ticket was created. */
export async function finishTicketOperation(client: Client, rawScope: DraftScope, operationId: string,
  rawOutcome: z.infer<typeof outcomeSchema>) {
  const scope = draftScopeSchema.parse(rawScope);
  z.string().uuid().parse(operationId);
  const outcome = outcomeSchema.parse(rawOutcome);
  const result = await client.query<Row>(`UPDATE incident_ticket_operation
    SET state=$4, external_id=$5, updated_at=clock_timestamp()
    WHERE workspace_id=$1 AND issue_id=$2 AND provider='local_demo' AND id=$3 AND state='submitting'
    RETURNING *`, [scope.workspaceId, scope.issueId, operationId, outcome.state,
    outcome.state === "submitted" ? outcome.externalId : null]);
  return result.rows[0] ? fromRow(result.rows[0]) : null;
}

export function createTicketService(adapter: TicketAdapter = createLocalTicketAdapter()) {
  const withClient = async <T>(run: (client: Client) => Promise<T>) => {
    const client = await connectDatabase();
    try {
      await client.query("SET statement_timeout = '2500ms'");
      return await run(client);
    } finally { await client.end(); }
  };
  const read = async (scope: DraftScope) => {
    let operation = await withClient((client) => readTicketOperation(client, scope));
    if (!operation || !["submitted", "needs_reconcile"].includes(operation.state)) return operation;
    try {
      const found = operation.state === "submitted"
        ? await adapter.get(scope, operation.id, operation.externalId!, AbortSignal.timeout(3000))
        : await adapter.find(scope, operation.id, AbortSignal.timeout(3000));
      if (!found) return { ...operation, providerStatus: "not_found" as const };
      const ticket = providerTicketSchema.parse(found);
      if (operation.state === "submitted" && ticket.externalId !== operation.externalId) throw new Error("Ticket ID mismatch");
      if (operation.state === "needs_reconcile") {
        const id = operation.id;
        operation = await withClient(async (client) => {
          const result = await client.query<Row>(`UPDATE incident_ticket_operation
            SET state='submitted', external_id=$4, updated_at=clock_timestamp()
            WHERE workspace_id=$1 AND issue_id=$2 AND provider='local_demo' AND id=$3
            AND state='needs_reconcile' RETURNING *`, [scope.workspaceId, scope.issueId, id, ticket.externalId]);
          return result.rows[0] ? fromRow(result.rows[0]) : await readTicketOperation(client, scope);
        });
      }
      return operation ? { ...operation, providerStatus: ticket.status } : null;
    } catch { return operation ? { ...operation, providerStatus: "unavailable" as const } : null; }
  };
  return {
    async submit(scope: DraftScope, input: SubmitTicketInput, actorId: string) {
      const approved = await withClient((client) => approveTicket(client, scope, input, actorId));
      if (approved.status === "conflict") return approved;
      // A retry of an earlier approval must not dispatch an old snapshot without fresh review.
      if (approved.status === "existing") return { ...approved, operation: (await read(scope)) ?? approved.operation };
      const claimed = await withClient((client) => claimTicketOperation(client, scope, approved.operation.id));
      if (!claimed) return { status: "existing" as const, operation: (await read(scope)) ?? approved.operation };
      try {
        const ticket = providerTicketSchema.parse(await adapter.create(scope, claimed.id,
          claimed.snapshot.content, AbortSignal.timeout(3000)));
        const finished = await withClient((client) => finishTicketOperation(client, scope, claimed.id,
          { state: "submitted", externalId: ticket.externalId }));
        if (!finished) throw new Error("Ticket outcome not persisted");
        return { status: "recorded" as const, operation: { ...finished, providerStatus: ticket.status } };
      } catch (error) {
        const finished = await withClient((client) => finishTicketOperation(client, scope, claimed.id,
          { state: error instanceof TicketRejected ? "failed" : "needs_reconcile" }));
        if (!finished) throw new Error("Ticket outcome not persisted");
        return { status: "recorded" as const, operation: finished };
      }
    },
    read,
  };
}
export type TicketService = ReturnType<typeof createTicketService>;
