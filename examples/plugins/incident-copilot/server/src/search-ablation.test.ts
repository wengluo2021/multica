// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRetrievalFreeze } from "./check-retrieval-freeze.ts";
import { createRankedSearch } from "./search-ranked.ts";
import { createAblationIndex, createAblationCache, fuseAblationPools } from "./search-ablation.ts";
import { parseRunbook } from "./runbooks.ts";

test("optimized full variant exactly preserves v3 scores and rankings across all fixed queries", async () => {
  const { books, suite } = await checkRetrievalFreeze("v3");
  const index = createAblationIndex(books);
  const reference = createRankedSearch(books);
  for (const fixture of suite.cases) {
    const input = { query: fixture.query, limit: 10 };
    assert.deepEqual(index(input).results.map((hit) => [hit.chunkId, hit.score]),
      reference(input).results.map((hit) => [hit.chunkId, hit.score]));
  }
});

test("scope/content changes invalidate cache and document order does not", async () => {
  const { books } = await checkRetrievalFreeze("v3");
  const cache = createAblationCache();
  const first = cache("workspace-a", books);
  assert.equal(first.cacheHit, false);
  assert.equal(cache("workspace-a", [...books].reverse()).index, first.index);
  assert.equal(cache("workspace-b", books).cacheHit, false);
  const changed = [...books];
  changed[0] = parseRunbook(books[0].raw.replace("## 恢复验证", "## 恢复验证\n\n新增核对信息。"), books[0].source);
  assert.notEqual(cache("workspace-b", changed).key, first.key);
});

test("fusion uses same union for both strategies and handles empty branches", () => {
  const lexical = [{ chunkId: "a", documentId: "doc", score: 4 }, { chunkId: "b", documentId: "doc", score: 1 }];
  const original = [{ chunkId: "b", documentId: "doc", score: 0.03 }, { chunkId: "c", documentId: "doc", score: 0.02 }];
  for (const strategy of ["interpolation", "rrf_union"] as const) {
    const results = fuseAblationPools(lexical, original, strategy);
    assert.deepEqual(new Set(results.map((hit) => hit.chunkId)), new Set(["a", "b", "c"]));
    assert.ok(results.every((hit) => Number.isFinite(hit.score)));
    assert.deepEqual(fuseAblationPools([], [], strategy), []);
  }
});
