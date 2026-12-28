import { createHash } from "node:crypto";
import type { Client } from "pg";
import { z } from "zod";

export const embeddingFingerprint = {
  model: "Xenova/bge-small-zh-v1.5",
  revision: "75c43b069aac4d136ba6bc1122f995fedcfd2781",
  quantization: "int8",
  processing: "document-cls-l2-v1;tokenizer=48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26;ort=1.32.0;numpy=2.5.5;tokenizers=0.21.4",
  artifactSha256: "b9837c19ce154ff0726d398ee77abbc03a7faf0476c6f93016c84e531be7ebb5",
};

export function embeddingInputHash(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function validateVector(value: unknown): number[] {
  const vector = z.array(z.number().finite()).length(512).parse(value);
  const norm = Math.hypot(...vector);
  if (Math.abs(norm - 1) > 0.0001) throw new Error("Expected an L2-normalized vector");
  return vector;
}

type ChunkRow = {
  document_id: string; chunk_id: string; embedding_text: string; chunking_version: string;
  embedding_model: string | null; embedding_revision: string | null; embedding_quantization: string | null;
  embedding_processing: string | null; embedding_artifact_sha256: string | null;
  embedding_input_hash: string | null; embedding: string | null;
};

export async function embedRunbooks(client: Client, workspaceId: string, corpus: string,
  encode: (text: string) => Promise<unknown>) {
  z.string().uuid().parse(workspaceId);
  z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).parse(corpus);
  // Prevent competing embedding jobs without holding row locks during inference.
  const lock = await client.query<{ acquired: boolean }>(
    "SELECT pg_try_advisory_lock(71251, 2) AS acquired");
  if (!lock.rows[0].acquired) throw new Error("Another embedding job is running");
  const result = { total: 0, written: 0, skipped: 0, changed: 0 };
  const fp = embeddingFingerprint;
  try {
    const rows = await client.query<ChunkRow>(`SELECT document_id, chunk_id, embedding_text, chunking_version,
      embedding::text, embedding_model, embedding_revision, embedding_quantization, embedding_processing,
      embedding_artifact_sha256, embedding_input_hash FROM incident_runbook_chunk
      WHERE workspace_id=$1 AND corpus=$2 ORDER BY document_id, chunk_id`, [workspaceId, corpus]);
    if (!rows.rows.length) throw new Error("No chunks found in the requested workspace and corpus");
    result.total = rows.rows.length;
    for (const row of rows.rows) {
      const inputHash = embeddingInputHash(row.embedding_text);
      if (row.embedding !== null && row.embedding_model === fp.model && row.embedding_revision === fp.revision
        && row.embedding_quantization === fp.quantization && row.embedding_processing === fp.processing
        && row.embedding_artifact_sha256 === fp.artifactSha256 && row.embedding_input_hash === inputHash) {
        try {
          validateVector(JSON.parse(row.embedding));
          result.skipped++;
          continue;
        } catch {
          // Repair malformed or unnormalized stored vectors instead of trusting metadata alone.
        }
      }
      const vector = validateVector(await encode(row.embedding_text));
      // Each successful row commits independently, so interrupted runs can resume.
      const updated = await client.query(`UPDATE incident_runbook_chunk SET embedding=$7::vector,
        embedding_model=$8, embedding_revision=$9, embedding_quantization=$10, embedding_processing=$11,
        embedding_artifact_sha256=$12, embedding_input_hash=$13, embedded_at=now()
        WHERE workspace_id=$1 AND corpus=$2 AND document_id=$3 AND chunk_id=$4
          AND embedding_text=$5 AND chunking_version=$6`,
      [workspaceId, corpus, row.document_id, row.chunk_id, row.embedding_text, row.chunking_version,
        JSON.stringify(vector), fp.model, fp.revision, fp.quantization, fp.processing, fp.artifactSha256, inputHash]);
      if (updated.rowCount === 1) result.written++;
      else result.changed++;
    }
    return result;
  } finally {
    await client.query("SELECT pg_advisory_unlock(71251, 2)");
  }
}
