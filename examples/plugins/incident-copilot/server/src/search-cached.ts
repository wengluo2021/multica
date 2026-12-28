import type { Client } from "pg";
import { searchInputSchema } from "../../shared/search.ts";
import { createAblationCache, fuseAblationPools } from "./search-ablation.ts";
import { parseRunbook } from "./runbooks.ts";
import { searchHybrid } from "./search-hybrid.ts";

/** Dedicated experimental instance; cache identity includes scope and actual snapshot bytes. */
export function createCachedExperimentalSearch() {
  const cache = createAblationCache();
  return async (client: Client, workspace: string, corpus: string, mode: "keyword" | "hybrid", input: unknown,
    encode: (text: string) => Promise<unknown>) => {
    const parsed = searchInputSchema.parse(input);
    const scope = JSON.stringify([workspace, corpus]);
    let cacheInfo = { cacheHit: false, buildMs: 0, key: "" };
    if (mode === "keyword") {
      const documents = await client.query<{ raw: string; source: string }>(
        "SELECT raw, source FROM incident_runbook WHERE workspace_id=$1 AND corpus=$2 ORDER BY document_id", [workspace, corpus]);
      const cached = cache(scope, documents.rows.map((row) => parseRunbook(row.raw, row.source)));
      const result = cached.index(parsed, "bm25_full");
      cacheInfo = { cacheHit: cached.cacheHit, buildMs: cached.buildMs, key: cached.key };
      return { result, cache: cacheInfo };
    }
    let lexical: ReturnType<ReturnType<typeof createAblationCache>>["index"] | undefined;
    const original = await searchHybrid(client, workspace, corpus,
      { ...parsed, limit: 10, candidates: 10, k: 60 }, encode, (_result, books) => {
        const cached = cache(scope, books);
        lexical = cached.index;
        cacheInfo = { cacheHit: cached.cacheHit, buildMs: cached.buildMs, key: cached.key };
      });
    if (!lexical) throw new Error("Missing cached snapshot");
    const hits = lexical({ ...parsed, limit: 10 }, "bm25_full");
    const results = fuseAblationPools(hits.results, original.results, "interpolation").slice(0, parsed.limit);
    return { result: { ...original, results }, cache: cacheInfo };
  };
}
