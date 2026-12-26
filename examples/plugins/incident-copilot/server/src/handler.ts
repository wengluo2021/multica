import type { RequestListener, ServerResponse } from "node:http";
import { z } from "zod";
import { getIncident } from "../../shared/incident.ts";
import { createHookVerifier } from "./verify-hook.ts";
import { searchInputSchema } from "../../shared/search.ts";
import type { KeywordSearch } from "./search-runbooks.ts";

const invocationSchema = z.object({
  version: z.literal(1),
  hook_key: z.enum(["get_incident", "search_runbook"]),
  trigger: z.enum(["ui", "manual"]),
  workspace_id: z.string().uuid(),
  issue_id: z.string().uuid(),
  actor: z.object({ type: z.literal("member"), id: z.string().uuid() }),
  input: z.unknown().optional(),
});

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

export function createHandler(signingSecret: string, searchOptions?: {
  workspaceId: string;
  search: KeywordSearch;
}): RequestListener {
  if (searchOptions) z.string().uuid().parse(searchOptions.workspaceId);
  const verify = createHookVerifier(signingSecret);
  return async (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      json(response, 200, { status: "ok", stage: "scaffold" });
      return;
    }
    if (request.method !== "POST" || request.url !== "/hooks/incident") {
      json(response, 404, { error: "not_found" });
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 64 * 1024) {
          json(response, 413, { error: "body_too_large" });
          return;
        }
        chunks.push(chunk);
      }
      const rawBody = Buffer.concat(chunks);
      if (!verify(rawBody, request.headers)) {
        json(response, 401, { error: "invalid_hook_signature" });
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString("utf8"));
      } catch {
        json(response, 400, { error: "invalid_json" });
        return;
      }
      const invocation = invocationSchema.safeParse(parsed);
      if (!invocation.success) {
        json(response, 400, { error: "invalid_invocation" });
        return;
      }
      if (invocation.data.hook_key === "search_runbook") {
        const input = searchInputSchema.safeParse(invocation.data.input);
        if (!input.success) {
          json(response, 400, { error: "invalid_search_input" });
          return;
        }
        if (!searchOptions) {
          json(response, 503, { error: "search_not_configured" });
          return;
        }
        if (invocation.data.workspace_id !== searchOptions.workspaceId) {
          json(response, 403, { error: "runbook_workspace_forbidden" });
          return;
        }
        json(response, 200, searchOptions.search(input.data));
        return;
      }
      json(response, 200, getIncident(invocation.data.workspace_id, invocation.data.issue_id));
    } catch {
      if (!response.headersSent) json(response, 500, { error: "incident_service_failed" });
      else response.end();
    }
  };
}
