import { z } from "zod";
import { connectDatabase } from "./database.ts";
import { embedRunbooks, embeddingFingerprint } from "./embed-runbooks.ts";
import { localEmbedding } from "./local-embedding.ts";

const workspaceId = z.string().uuid().parse(process.env.INCIDENT_COPILOT_DEMO_WORKSPACE_ID);
const python = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_PYTHON);
const modelDir = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_MODEL_DIR);
const started = performance.now();
const client = await connectDatabase();
let worker: ReturnType<typeof localEmbedding> | undefined;
try {
  const result = await embedRunbooks(client, workspaceId, "demo-runbooks", async (text) => {
    worker ??= localEmbedding(python, modelDir);
    return worker.encode(text);
  });
  console.log(JSON.stringify({ ...result, ...worker?.metrics(), fingerprint: embeddingFingerprint,
    seconds: (performance.now() - started) / 1000 }));
  if (result.changed) process.exitCode = 1;
} finally {
  await worker?.close();
  await client.end();
}
