import type { Client } from "pg";
import { z } from "zod";
import { hybridSearchInputSchema, hybridSearchResultSchema } from "../../shared/hybrid-search.ts";
import { validateVector } from "./embed-runbooks.ts";
import { candidateKey, fuseRanks } from "./rrf.ts";
import { parseRunbook } from "./runbooks.ts";
import { createKeywordSearch } from "./search-runbooks.ts";
import { queryEmbeddingText, searchVector } from "./search-vector.ts";
import type { Runbook } from "./runbooks.ts";

/** Owns a read-only transaction on a dedicated idle connection; errors never silently degrade a branch. */
export async function searchHybrid(client: Client, workspaceId: string, corpus: string,
  input: unknown, encode: (text: string) => Promise<unknown>,
  onSnapshot?: (result: z.infer<typeof hybridSearchResultSchema>, books: Runbook[]) => void) {
  z.string().uuid().parse(workspaceId);
  z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).parse(corpus);
  const { query, limit, candidates, k } = hybridSearchInputSchema.parse(input);
  // Finish local inference before opening the database snapshot.
  const vector = validateVector(await encode(queryEmbeddingText(query)));
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const documents = await client.query<{ raw: string; source: string }>(`SELECT raw, source FROM incident_runbook
      WHERE workspace_id=$1 AND corpus=$2 ORDER BY document_id`, [workspaceId, corpus]);
    const books = documents.rows.map((row) => parseRunbook(row.raw, row.source));
    const keyword = createKeywordSearch(books)({ query, limit: candidates });
    // Verify reconstructed keyword fragments against the persisted snapshot before fusion.
    const stored = await client.query<{ document_id: string; chunk_id: string; content_hash: string;
      document_hash: string; chunking_version: string }>(`SELECT document_id, chunk_id, content_hash,
      document_hash, chunking_version FROM incident_runbook_chunk WHERE workspace_id=$1 AND corpus=$2`,
    [workspaceId, corpus]);
    const identities = new Map(stored.rows.map((row) => [candidateKey({ documentId: row.document_id,
      chunkId: row.chunk_id }), row]));
    for (const hit of keyword.results) {
      const saved = identities.get(candidateKey(hit));
      if (!saved || saved.content_hash !== hit.contentHash || saved.document_hash !== hit.documentHash
        || saved.chunking_version !== "markdown-steps-v1") throw new Error("Keyword corpus snapshot is inconsistent; reimport runbooks");
    }
    const semantic = await searchVector(client, workspaceId, corpus, { query, limit: candidates }, async () => vector);
    const keywords = new Map(keyword.results.map((hit) => [candidateKey(hit), hit]));
    const vectors = new Map(semantic.results.map((hit) => [candidateKey(hit), hit]));
    const results = fuseRanks([keyword.results, semantic.results], k).slice(0, limit).map((entry) => {
      const key = candidateKey(entry);
      const lexical = keywords.get(key);
      const semanticHit = vectors.get(key);
      const hit = lexical ?? semanticHit;
      if (!hit) throw new Error("Missing fused candidate");
      return {
        ...hit, score: entry.score, ranks: { keyword: entry.ranks[0], vector: entry.ranks[1] },
        keywordScore: lexical?.score, vectorScore: semanticHit?.score, matchedTerms: lexical?.matchedTerms ?? [],
      };
    });
    const result = hybridSearchResultSchema.parse({ mode: "hybrid", query, k, candidates,
      branchCounts: { keyword: keyword.results.length, vector: semantic.results.length },
      status: results.length ? "matched" : "no_results",
      message: results.length
        ? "以下是关键词与向量排名融合的候选资料，RRF 分数不是相关概率或故障结论，请核对原文；无关问题也可能返回候选。"
        : "当前范围内两路均没有候选，请检查资料与配置或补充问题；这不等于已完成语义拒答。",
      results });
    onSnapshot?.(result, books);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
