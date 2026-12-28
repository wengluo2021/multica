import { randomUUID } from "node:crypto";
import { z } from "zod";
import { draftContentSchema, draftScopeSchema, type DraftScope } from "../../shared/draft.ts";
import { connectDatabase } from "./database.ts";

export const providerTicketSchema = z.object({
  externalId: z.string().trim().min(1).max(200),
  status: z.enum(["open", "closed"]),
});
export type ProviderTicket = z.infer<typeof providerTicketSchema>;
export interface TicketAdapter {
  create(scope: DraftScope, correlationId: string, content: z.infer<typeof draftContentSchema>, signal: AbortSignal): Promise<ProviderTicket>;
  find(scope: DraftScope, correlationId: string, signal: AbortSignal): Promise<ProviderTicket | null>;
  get(scope: DraftScope, correlationId: string, externalId: string, signal: AbortSignal): Promise<ProviderTicket | null>;
}

/** Only a definitive provider rejection may use this error. Timeouts are ambiguous. */
export class TicketRejected extends Error {}

/** Persistent simulation of a ticket provider, separate from the submission ledger. */
export function createLocalTicketAdapter(): TicketAdapter {
  const run = async (rawScope: DraftScope, correlationId: string, signal: AbortSignal,
    query: (client: Awaited<ReturnType<typeof connectDatabase>>, scope: DraftScope) => Promise<ProviderTicket | null>) => {
    const scope = draftScopeSchema.parse(rawScope);
    z.string().uuid().parse(correlationId);
    signal.throwIfAborted();
    const client = await connectDatabase();
    try {
      await client.query("SET statement_timeout = '1500ms'");
      signal.throwIfAborted();
      const result = await query(client, scope);
      signal.throwIfAborted();
      return result;
    } finally { await client.end(); }
  };
  type Row = { external_id: string; status: string };
  const parse = (row?: Row) => row ? providerTicketSchema.parse({ externalId: row.external_id, status: row.status }) : null;
  return {
    async create(scope, correlationId, rawContent, signal) {
      const content = draftContentSchema.parse(rawContent);
      const result = await run(scope, correlationId, signal, async (client, checkedScope) => {
        // The simulated provider supports its own correlation key; other providers may not.
        await client.query(`INSERT INTO incident_local_ticket
          (workspace_id, issue_id, correlation_id, external_id, content_json) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (workspace_id, issue_id, correlation_id) DO NOTHING`,
        [checkedScope.workspaceId, checkedScope.issueId, correlationId, `LOCAL-${randomUUID()}`, JSON.stringify(content)]);
        const found = await client.query<Row>(`SELECT external_id, status FROM incident_local_ticket
          WHERE workspace_id=$1 AND issue_id=$2 AND correlation_id=$3`,
        [checkedScope.workspaceId, checkedScope.issueId, correlationId]);
        return parse(found.rows[0]);
      });
      if (!result) throw new Error("Local ticket result unavailable");
      return result;
    },
    find: (scope, correlationId, signal) => run(scope, correlationId, signal, async (client, checkedScope) => {
      const result = await client.query<Row>(`SELECT external_id, status FROM incident_local_ticket
        WHERE workspace_id=$1 AND issue_id=$2 AND correlation_id=$3`,
      [checkedScope.workspaceId, checkedScope.issueId, correlationId]);
      return parse(result.rows[0]);
    }),
    get: (scope, correlationId, externalId, signal) => run(scope, correlationId, signal, async (client, checkedScope) => {
      z.string().min(1).max(200).parse(externalId);
      const result = await client.query<Row>(`SELECT external_id, status FROM incident_local_ticket
        WHERE workspace_id=$1 AND issue_id=$2 AND correlation_id=$3 AND external_id=$4`,
      [checkedScope.workspaceId, checkedScope.issueId, correlationId, externalId]);
      return parse(result.rows[0]);
    }),
  };
}
