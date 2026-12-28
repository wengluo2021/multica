import { parseArgs } from "node:util";
import { z } from "zod";
import { hybridSearchInputSchema } from "../../shared/hybrid-search.ts";
import { connectDatabase } from "./database.ts";
import { embeddingFingerprint } from "./embed-runbooks.ts";
import { localEmbedding } from "./local-embedding.ts";
import { searchHybrid } from "./search-hybrid.ts";
import { queryProcessing } from "./search-vector.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  limit: { type: "string" }, candidates: { type: "string" }, k: { type: "string" },
} });
if (positionals.length !== 1) throw new Error('Usage: runbooks:search-hybrid "question" [--limit 5] [--candidates 10] [--k 60]');
const input = hybridSearchInputSchema.parse({ query: positionals[0],
  ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Number(value)])) });
const workspaceId = z.string().uuid().parse(process.env.INCIDENT_COPILOT_DEMO_WORKSPACE_ID);
const python = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_PYTHON);
const modelDir = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_MODEL_DIR);
const client = await connectDatabase();
const started = performance.now();
let worker: ReturnType<typeof localEmbedding> | undefined;
let locked = false;
try {
  const lock = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(71251, 2) AS acquired");
  if (!lock.rows[0].acquired) throw new Error("Another local embedding job is running; retry after it finishes");
  locked = true;
  const result = await searchHybrid(client, workspaceId, "demo-runbooks", input, async (text) => {
    worker ??= localEmbedding(python, modelDir);
    return worker.encode(text);
  });
  console.log(JSON.stringify({ ...result, documentFingerprint: embeddingFingerprint, queryProcessing,
    metrics: { ...worker?.metrics(), seconds: (performance.now() - started) / 1000 } }, null, 2));
} finally {
  try {
    await worker?.close();
    if (locked) await client.query("SELECT pg_advisory_unlock(71251, 2)");
  } finally {
    await client.end();
  }
}
