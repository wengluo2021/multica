import { retrievalInputSchema } from "../../shared/retrieval.ts";
import { connectDatabase } from "./database.ts";
import { localEmbedding } from "./local-embedding.ts";
import { searchVector } from "./search-vector.ts";
import { searchHybrid } from "./search-hybrid.ts";

export class RetrievalUnavailable extends Error {}
export class RetrievalBusy extends Error {}

export function createModelSearch(workspaceId: string, workerScript?: string) {
  let busy = false;
  return async (raw: unknown) => {
    const input = retrievalInputSchema.parse(raw);
    const python = process.env.INCIDENT_COPILOT_EMBEDDING_PYTHON;
    const modelDir = process.env.INCIDENT_COPILOT_EMBEDDING_MODEL_DIR;
    if (!python || !modelDir || !process.env.INCIDENT_COPILOT_DATABASE_URL) {
      throw new RetrievalUnavailable("Model search is not configured");
    }
    if (busy) throw new RetrievalBusy("A model request is already running");
    busy = true;
    let client: Awaited<ReturnType<typeof connectDatabase>> | undefined;
    let worker: ReturnType<typeof localEmbedding> | undefined;
    try {
      client = await connectDatabase();
      const lock = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(71251, 2) AS acquired");
      if (!lock.rows[0].acquired) throw new RetrievalBusy("A model job is already running");
      const encode = async (text: string) => {
        worker ??= localEmbedding(python, modelDir, workerScript);
        return worker.encode(text);
      };
      const query = { query: input.query, limit: input.limit };
      return input.mode === "vector"
        ? await searchVector(client, workspaceId, "demo-runbooks", query, encode)
        : await searchHybrid(client, workspaceId, "demo-runbooks", query, encode);
    } finally {
      try { await worker?.close(); }
      finally {
        try { await client?.end(); }
        finally { busy = false; }
      }
    }
  };
}
