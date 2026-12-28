// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { connectDatabase } from "./database.ts";
import { checkRetrievalFreeze } from "./check-retrieval-freeze.ts";
import { importRunbooks } from "./import-runbooks.ts";
import { embedRunbooks } from "./embed-runbooks.ts";
import { createCachedExperimentalSearch } from "./search-cached.ts";
import { searchRankedHybrid } from "./search-ranked.ts";

test("cached experimental path matches reference, reuses index and invalidates scoped corpus changes", {
  skip: process.env.INCIDENT_COPILOT_TEST_DATABASE !== "1",
}, async () => {
  const client = await connectDatabase();
  const ws = randomUUID();
  const { books } = await checkRetrievalFreeze("v3");
  const encode = async () => Array.from({ length: 512 }, (_, i) => i === 0 ? 1 : 0);
  const cached = createCachedExperimentalSearch();
  try {
    await importRunbooks(client, ws, "cache-test", books.slice(0, 2));
    await embedRunbooks(client, ws, "cache-test", encode);
    const input = { query: "事件循环阻塞怎样验收恢复？", limit: 5 };
    const reference = await searchRankedHybrid(client, ws, "cache-test", input, encode);
    const first = await cached(client, ws, "cache-test", "hybrid", input, encode);
    assert.deepEqual(first.result.results, reference.results);
    assert.equal(first.cache.cacheHit, false);
    const second = await cached(client, ws, "cache-test", "hybrid", input, encode);
    assert.equal(second.cache.cacheHit, true);
    assert.deepEqual(first.result.results, second.result.results);
    await importRunbooks(client, ws, "cache-test", books.slice(0, 3));
    const changed = await cached(client, ws, "cache-test", "keyword", input, encode);
    assert.equal(changed.cache.cacheHit, false);
    assert.notEqual(changed.cache.key, first.cache.key);
    const other = await cached(client, randomUUID(), "cache-test", "keyword", input, encode);
    assert.equal(other.cache.cacheHit, false);
    assert.equal(other.result.results.length, 0);
    assert.equal((await cached(client, ws, "other-corpus", "keyword", input, encode)).result.results.length, 0);
  } finally {
    await client.query("DELETE FROM incident_runbook_chunk WHERE workspace_id=$1", [ws]);
    await client.query("DELETE FROM incident_runbook WHERE workspace_id=$1", [ws]);
    await client.end();
  }
});
