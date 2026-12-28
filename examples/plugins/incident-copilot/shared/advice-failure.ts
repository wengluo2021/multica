import { z } from "zod";

export const adviceFailureSchema = z.object({
  workspaceId: z.string().uuid(), issueId: z.string().uuid(),
  failure: z.object({ code: z.enum(["timeout", "busy", "not_configured", "rate_limited", "provider_failed", "invalid_response"]),
    message: z.string(), retryable: z.boolean() }),
});
