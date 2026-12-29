import { z } from "zod";
import { GenerationUnavailable, InvalidAdvice, type adviceMessages } from "./advice.ts";
import { GenerationFailure } from "./generation-error.ts";
import type { AdviceTimingEvent } from "./advice-diagnostics.ts";

export type GenerationCapture = { content: string; model?: string; finishReason?: string };

export function generationClient(onResponse?: (response: GenerationCapture) => void, mark?: (event: AdviceTimingEvent) => void) {
  const rawUrl = process.env.INCIDENT_COPILOT_GENERATION_URL;
  const key = process.env.INCIDENT_COPILOT_GENERATION_API_KEY;
  const model = process.env.INCIDENT_COPILOT_GENERATION_MODEL;
  if (!rawUrl || !key || !model) throw new GenerationUnavailable("Generation is not configured");
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) {
    throw new GenerationUnavailable("Generation requires an HTTPS chat-completions URL without credentials or query");
  }
  return { model, async complete(messages: ReturnType<typeof adviceMessages>, parentSignal?: AbortSignal) {
    // No retries: one explicit generation attempt, bounded below the Hook timeout.
    const deadline = AbortSignal.timeout(7_000);
    const signal = parentSignal ? AbortSignal.any([deadline, parentSignal]) : deadline;
    try {
    mark?.("generation:request");
    const response = await fetch(url, { method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages, temperature: 0, max_tokens: 1800,
        ...(url.hostname === "api.deepseek.com" ? { thinking: { type: "disabled" } } : {}),
        response_format: { type: "json_object" }, stream: false }) });
    mark?.("generation:headers");
    if (!response.ok) { await response.body?.cancel(); throw new GenerationFailure(response.status === 429 ? "rate_limited" : "provider_failed"); }
    if (!response.body) throw new InvalidAdvice("Empty generation response");
    const reader = response.body.getReader();
    const buffers: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 128 * 1024) throw new InvalidAdvice("Generation response too large");
        buffers.push(value);
      }
    } finally { await reader.cancel(); }
    mark?.("generation:body");
    let decoded: unknown;
    try { decoded = JSON.parse(Buffer.concat(buffers).toString("utf8")); }
    catch { throw new InvalidAdvice("Invalid generation response"); }
    const capture = z.object({ model: z.string().optional(), choices: z.array(z.object({
      finish_reason: z.string().optional(), message: z.object({ content: z.string().max(100_000) }),
    })).min(1) }).safeParse(decoded);
    if (capture.success) onResponse?.({ content: capture.data.choices[0].message.content,
      model: capture.data.model, finishReason: capture.data.choices[0].finish_reason });
    const envelope = z.object({ choices: z.array(z.object({ finish_reason: z.literal("stop"),
      message: z.object({ content: z.string().max(100_000) }) })).min(1).max(1) })
      .safeParse(decoded);
    if (!envelope.success) throw new InvalidAdvice("Invalid generation response");
    try {
      const value: unknown = JSON.parse(envelope.data.choices[0].message.content);
      mark?.("generation:decoded");
      return value;
    }
    catch { throw new InvalidAdvice("Generation did not return JSON"); }
    } catch (error) {
      if (signal.aborted) {
        mark?.(parentSignal?.aborted && signal.reason === parentSignal.reason ? "generation:workflow_timeout" : "generation:provider_timeout");
        throw new GenerationFailure("timeout");
      }
      if (error instanceof InvalidAdvice || error instanceof GenerationFailure) throw error;
      throw new GenerationFailure("provider_failed");
    }
  } };
}
