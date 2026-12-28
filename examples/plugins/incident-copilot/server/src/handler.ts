import type { RequestListener, ServerResponse } from "node:http";
import { z } from "zod";
import { getIncident } from "../../shared/incident.ts";
import { createHookVerifier } from "./verify-hook.ts";
import { retrievalInputSchema, scopedRetrievalSchema, type RetrievalInput } from "../../shared/retrieval.ts";
import { RetrievalBusy, RetrievalUnavailable } from "./retrieval-service.ts";
import type { KeywordSearch } from "./search-runbooks.ts";
import { adviceInputSchema, scopedAdviceSchema } from "../../shared/advice.ts";
import { GenerationUnavailable, InvalidAdvice } from "./advice.ts";
import { GenerationFailure } from "./generation-error.ts";
import { adviceFailureSchema } from "../../shared/advice-failure.ts";
import { draftResponseSchema, readDraftInputSchema, saveDraftInputSchema } from "../../shared/draft.ts";
import type { DraftService } from "./drafts.ts";
import { submitTicketInputSchema, getTicketStatusInputSchema, ticketResponseSchema } from "../../shared/ticket.ts";
import type { TicketService } from "./tickets.ts";

const invocationSchema = z.object({
  version: z.literal(1),
  hook_key: z.enum(["get_incident", "save_draft", "search_runbook", "generate_advice", "submit_ticket", "get_ticket_status"]),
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
  modelSearch?: (input: RetrievalInput) => Promise<unknown>;
  advise?: (input: { query: string }) => Promise<unknown>;
  drafts?: DraftService;
  tickets?: TicketService;
}): RequestListener {
  if (searchOptions) z.string().uuid().parse(searchOptions.workspaceId);
  const verify = createHookVerifier(signingSecret);
  return async (request, response) => {
    let adviceScope: { workspaceId: string; issueId: string } | undefined;
    let draftScope: { workspaceId: string; issueId: string } | undefined;
    let readingDraft = false;
    let ticketScope: { workspaceId: string; issueId: string } | undefined;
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
      if (invocation.data.hook_key === "submit_ticket" || invocation.data.hook_key === "get_ticket_status") {
        const submitting = invocation.data.hook_key === "submit_ticket";
        const input = submitting ? submitTicketInputSchema.safeParse(invocation.data.input)
          : getTicketStatusInputSchema.safeParse(invocation.data.input ?? {});
        if (!input.success) { json(response, 400, { error: "invalid_ticket_input" }); return; }
        if (!searchOptions) { json(response, 503, { error: "tickets_not_configured" }); return; }
        if (invocation.data.workspace_id !== searchOptions.workspaceId) {
          json(response, 403, { error: "incident_workspace_forbidden" }); return;
        }
        ticketScope = { workspaceId: invocation.data.workspace_id, issueId: invocation.data.issue_id };
        if (!searchOptions.tickets) throw new Error("Ticket ledger unavailable");
        const result = submitting
          ? await searchOptions.tickets.submit(ticketScope, submitTicketInputSchema.parse(input.data), invocation.data.actor.id)
          : { status: "current" as const, operation: await searchOptions.tickets.read(ticketScope) };
        json(response, 200, ticketResponseSchema.parse({ ...ticketScope, result }));
        return;
      }
      if (invocation.data.hook_key === "save_draft" || invocation.data.hook_key === "get_incident") {
        readingDraft = invocation.data.hook_key === "get_incident";
        const input = readingDraft ? readDraftInputSchema.safeParse(invocation.data.input ?? {})
          : saveDraftInputSchema.safeParse(invocation.data.input);
        if (!input.success) { json(response, 400, { error: "invalid_draft_input" }); return; }
        if (searchOptions && invocation.data.workspace_id !== searchOptions.workspaceId) {
          json(response, 403, { error: "incident_workspace_forbidden" }); return;
        }
        draftScope = { workspaceId: invocation.data.workspace_id, issueId: invocation.data.issue_id };
        if (readingDraft && !searchOptions?.drafts) {
          json(response, 200, getIncident(draftScope.workspaceId, draftScope.issueId)); return;
        }
        if (!searchOptions?.drafts) throw new Error("Draft service unavailable");
        if (readingDraft) {
          const { version } = readDraftInputSchema.parse(input.data);
          const draft = await searchOptions.drafts.read(draftScope, version);
          json(response, 200, { ...getIncident(draftScope.workspaceId, draftScope.issueId), stage: "drafts",
            capabilities: { retrieval: true, generation: !!searchOptions.advise, drafts: true, tickets: !!searchOptions.tickets }, draft });
        } else {
          const result = await searchOptions.drafts.save(draftScope, saveDraftInputSchema.parse(input.data), invocation.data.actor.id);
          json(response, 200, draftResponseSchema.parse({ ...draftScope, result }));
        }
        return;
      }
      if (invocation.data.hook_key === "generate_advice") {
        const input = adviceInputSchema.safeParse(invocation.data.input);
        if (!input.success) { json(response, 400, { error: "invalid_advice_input" }); return; }
        if (!searchOptions) { json(response, 503, { error: "generation_not_configured" }); return; }
        if (invocation.data.workspace_id !== searchOptions.workspaceId) {
          json(response, 403, { error: "runbook_workspace_forbidden" }); return;
        }
        adviceScope = { workspaceId: invocation.data.workspace_id, issueId: invocation.data.issue_id };
        if (!searchOptions.advise) throw new GenerationUnavailable("Generation is not configured");
        const result = await searchOptions.advise(input.data);
        json(response, 200, scopedAdviceSchema.parse({ workspaceId: invocation.data.workspace_id,
          issueId: invocation.data.issue_id, result }));
        return;
      }
      if (invocation.data.hook_key === "search_runbook") {
        const input = retrievalInputSchema.safeParse(invocation.data.input);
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
        const { query, limit, mode } = input.data;
        if (mode !== "keyword" && !searchOptions.modelSearch) {
          json(response, 503, { error: "model_search_not_configured" });
          return;
        }
        const result = mode === "keyword" ? searchOptions.search({ query, limit })
          : await searchOptions.modelSearch!(input.data);
        const scoped = scopedRetrievalSchema.parse({ workspaceId: invocation.data.workspace_id,
          issueId: invocation.data.issue_id, result });
        // Keep the existing top-level keyword response fields for installed clients.
        json(response, 200, { ...scoped.result, ...scoped });
        return;
      }
      json(response, 200, getIncident(invocation.data.workspace_id, invocation.data.issue_id));
    } catch (error) {
      if (ticketScope && !response.headersSent) {
        json(response, 200, ticketResponseSchema.parse({ ...ticketScope, result: { status: "unavailable" } }));
        return;
      }
      if (draftScope && !response.headersSent) {
        if (readingDraft) json(response, 200, { ...getIncident(draftScope.workspaceId, draftScope.issueId),
          failure: "drafts_unavailable" });
        else json(response, 200, draftResponseSchema.parse({ ...draftScope, result: { status: "unavailable" } }));
        return;
      }
      if (adviceScope && !response.headersSent) {
        const code = error instanceof GenerationFailure ? error.code
          : error instanceof RetrievalBusy ? "busy"
          : error instanceof GenerationUnavailable || error instanceof RetrievalUnavailable ? "not_configured"
          : error instanceof InvalidAdvice ? "invalid_response" : "provider_failed";
        const messages = {
          timeout: "生成超时，本次未取得有效建议。请稍后手动重试。",
          busy: "已有模型任务正在处理，请等待完成后再试。",
          not_configured: "生成或检索配置不完整，请联系服务管理员检查配置。",
          rate_limited: "生成服务请求过于频繁，请稍后再试。",
          provider_failed: "暂时无法完成生成，可能是模型或检索服务不可用。请稍后重试；持续失败请联系管理员。",
          invalid_response: "返回的建议或证据未通过校验，本次未展示建议。请重试；持续失败请联系管理员。",
        };
        // The host discards non-2xx bodies; explicit business failures must survive the bridge.
        json(response, 200, adviceFailureSchema.parse({ ...adviceScope, failure: { code,
          message: messages[code], retryable: code !== "not_configured" } }));
        return;
      }
      if (error instanceof GenerationUnavailable) { json(response, 503, { error: "generation_not_configured" }); return; }
      if (error instanceof InvalidAdvice) { json(response, 502, { error: "invalid_generated_advice" }); return; }
      if (error instanceof RetrievalBusy) { json(response, 409, { error: "model_search_busy" }); return; }
      if (error instanceof RetrievalUnavailable) { json(response, 503, { error: "model_search_not_configured" }); return; }
      if (!response.headersSent) json(response, 500, { error: "incident_service_failed" });
      else response.end();
    }
  };
}
