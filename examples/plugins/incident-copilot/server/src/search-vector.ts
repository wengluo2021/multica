import type { Client } from "pg";
import { z } from "zod";
import { searchInputSchema } from "../../shared/search.ts";
import { vectorSearchResultSchema, type VectorSearchResult } from "../../shared/vector-search.ts";
import { embeddingFingerprint, validateVector } from "./embed-runbooks.ts";

export const queryInstruction = "为这个句子生成表示以用于检索相关文章：";
export const queryProcessing = "query-instruction-cls-l2-v1";

export function queryEmbeddingText(query: string) {
  return queryInstruction + searchInputSchema.parse({ query }).query;
}

type SearchRow = {
  document_id: string; chunk_id: string; content: string; content_hash: string;
  document_hash: string; metadata: unknown; distance: number;
};

/** Server-selected scope only; this developer CLI helper does not authenticate end users. */
export async function searchVector(client: Client, workspaceId: string, corpus: string,
  input: unknown, encode: (text: string) => Promise<unknown>): Promise<VectorSearchResult> {
  z.string().uuid().parse(workspaceId);
  z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).parse(corpus);
  const { query, limit } = searchInputSchema.parse(input);
  const vector = validateVector(await encode(queryEmbeddingText(query)));
  const fp = embeddingFingerprint;
  // Materialization keeps the final distance sort exact even if an ANN index is added later.
  const found = await client.query<SearchRow>(`WITH candidates AS MATERIALIZED (
    SELECT document_id, chunk_id, content, content_hash, document_hash, metadata, embedding
    FROM incident_runbook_chunk
    WHERE workspace_id=$1 AND corpus=$2
      AND embedding IS NOT NULL
      AND embedding_model=$3 AND embedding_revision=$4 AND embedding_quantization=$5
      AND embedding_processing=$6 AND embedding_artifact_sha256=$7
      AND chunking_version='markdown-steps-v1'
      AND embedding_input_hash=encode(sha256(convert_to(embedding_text, 'UTF8')), 'hex')
      AND abs(vector_norm(embedding)-1) <= 0.0001
      AND jsonb_typeof(metadata->'headingPath')='array'
      AND jsonb_array_length(CASE WHEN jsonb_typeof(metadata->'headingPath')='array'
        THEN metadata->'headingPath' ELSE '[]'::jsonb END)>1
      AND metadata->'headingPath'->>1 <> '关联资料'
    )
    SELECT document_id, chunk_id, content, content_hash, document_hash, metadata,
      embedding <=> $8::vector AS distance
    FROM candidates ORDER BY distance, document_id COLLATE "C", chunk_id COLLATE "C" LIMIT $9`,
  [workspaceId, corpus, fp.model, fp.revision, fp.quantization, fp.processing,
    fp.artifactSha256, JSON.stringify(vector), limit]);
  const metadataSchema = vectorSearchResultSchema.shape.results.element.pick({
    title: true, source: true, headingPath: true, stepId: true,
    startLine: true, endLine: true, startOffset: true, endOffset: true,
  });
  const results = found.rows.map((row) => {
    const distance = z.number().finite().parse(row.distance);
    // Floating-point roundoff can put a cosine distance just outside [0, 2].
    const bounded = Math.max(0, Math.min(2, distance));
    return {
      ...metadataSchema.parse(row.metadata), documentId: row.document_id, chunkId: row.chunk_id,
      content: row.content, contentHash: row.content_hash, documentHash: row.document_hash,
      score: 1 - bounded, distance: bounded,
    };
  });
  return vectorSearchResultSchema.parse({
    mode: "vector", query, status: results.length ? "matched" : "no_results",
    message: results.length
      ? "以下是向量相近的候选资料，相似度不是故障概率；可能没有相关资料，请核对原文，不能据此确定根因。"
      : "当前范围内没有可用的正文向量，请检查资料导入、向量化及模型配置；这不代表已判断问题无相关资料。",
    results,
  });
}
