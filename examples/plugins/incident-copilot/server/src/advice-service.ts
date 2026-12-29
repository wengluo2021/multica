import { adviceInputSchema, adviceResultSchema, type Evidence } from "../../shared/advice.ts";
import { generateAdvice, prepareEvidence, promptVersion, type adviceMessages, type AdviceSelectionTrace } from "./advice.ts";
import { generationClient, type GenerationCapture } from "./generation-client.ts";
import { connectDatabase } from "./database.ts";
import { localEmbedding } from "./local-embedding.ts";
import { RetrievalBusy, RetrievalUnavailable } from "./retrieval-service.ts";
import { searchHybrid } from "./search-hybrid.ts";
import { GenerationFailure } from "./generation-error.ts";
import type { AdviceTimingEvent } from "./advice-diagnostics.ts";

export type AdviceObserver = {
  evidence?: (evidence: Evidence[]) => void;
  prompt?: (messages: ReturnType<typeof adviceMessages>) => void;
  response?: (response: GenerationCapture) => void;
  timing?: (event: AdviceTimingEvent) => void;
  vector?: (vector: number[]) => void;
  fusion?: (result: Awaited<ReturnType<typeof searchHybrid>>) => void;
  selection?: (trace: AdviceSelectionTrace) => void;
};

export function createAdviceService(workspaceId: string, workerScript?: string, observer?: AdviceObserver) {
  let busy = false;
  return async (raw: unknown) => {
    const { query } = adviceInputSchema.parse(raw);
    const mark = observer?.timing;
    const generator = generationClient(observer?.response, mark);
    const python = process.env.INCIDENT_COPILOT_EMBEDDING_PYTHON;
    const modelDir = process.env.INCIDENT_COPILOT_EMBEDDING_MODEL_DIR;
    if (!python || !modelDir || !process.env.INCIDENT_COPILOT_DATABASE_URL) {
      throw new RetrievalUnavailable("Retrieval configuration is required");
    }
    if (busy) throw new RetrievalBusy("Advice generation is busy");
    busy = true;
    const deadline = AbortSignal.timeout(10_000);
    const started = performance.now();
    mark?.("workflow:start");
    let client: Awaited<ReturnType<typeof connectDatabase>> | undefined;
    let worker: ReturnType<typeof localEmbedding> | undefined;
    try {
      client = await connectDatabase();
      mark?.("db:connected");
      deadline.throwIfAborted();
      await client.query("SET statement_timeout = '1500ms'");
      const lock = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(71251, 2) AS acquired");
      if (!lock.rows[0].acquired) throw new RetrievalBusy("A model job is already running");
      mark?.("db:ready");
      let evidence: Evidence[] = [];
      await searchHybrid(client, workspaceId, "demo-runbooks", { query, limit: 10 }, async (text) => {
        mark?.("embedding:start");
        worker ??= localEmbedding(python, modelDir, workerScript, deadline);
        const vector = await worker.encode(text);
        mark?.("embedding:done");
        observer?.vector?.(vector);
        return vector;
      }, (result, books) => {
        mark?.("retrieval:fused");
        observer?.fusion?.(result);
        evidence = prepareEvidence(result, books, observer?.selection);
        mark?.("evidence:ready");
        observer?.evidence?.(evidence);
      });
      mark?.("retrieval:committed");
      // Release local inference resources before calling the remote generator.
      await worker?.close();
      worker = undefined;
      mark?.("embedding:closed");
      deadline.throwIfAborted();
      const retrievalMs = performance.now() - started;
      const generationStarted = performance.now();
      const advice = await generateAdvice(query, evidence, (messages) => {
        observer?.prompt?.(messages);
        return generator.complete(messages, deadline);
      });
      mark?.("advice:validated");
      deadline.throwIfAborted();
      return adviceResultSchema.parse({ query, advice, evidence, model: generator.model,
        promptVersion, citationValidation: "references_only", timings: { retrievalMs,
          generationMs: performance.now() - generationStarted, totalMs: performance.now() - started } });
    } catch (error) {
      if (deadline.aborted) {
        mark?.("workflow:deadline_observed");
        throw new GenerationFailure("timeout");
      }
      throw error;
    } finally {
      mark?.("cleanup:start");
      try { await worker?.close(); }
      finally {
        try { await client?.end(); }
        finally { busy = false; mark?.("cleanup:done"); }
      }
    }
  };
}
