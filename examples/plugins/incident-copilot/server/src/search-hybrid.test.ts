// @vitest-environment node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { hybridSearchInputSchema } from "../../shared/hybrid-search.ts";
import { connectDatabase } from "./database.ts";
import { embedRunbooks } from "./embed-runbooks.ts";
import { importRunbooks } from "./import-runbooks.ts";
import { parseRunbook } from "./runbooks.ts";
import { searchHybrid } from "./search-hybrid.ts";
import { queryInstruction } from "./search-vector.ts";

const vector = Array.from({ length: 512 }, (_, index) => index === 0 ? 1 : 0);

test("hybrid options are bounded and reject scope overrides", () => {
  assert.deepEqual(hybridSearchInputSchema.parse({ query: "Redis timeout" }),
    { query: "Redis timeout", limit: 5, candidates: 10, k: 60 });
  for (const input of [{ query: "a" }, { query: "valid", candidates: 2 }, { query: "valid", k: 0 },
    { query: "valid", candidates: 11 }, { query: "valid", workspaceId: randomUUID() }]) {
    assert.throws(() => hybridSearchInputSchema.parse(input));
  }
});

test("hybrid uses scoped database documents, serial branches and one snapshot", {
  skip: process.env.INCIDENT_COPILOT_TEST_DATABASE !== "1",
}, async () => {
  const client = await connectDatabase();
  const writer = await connectDatabase();
  const workspace = randomUUID();
  const other = randomUUID();
  const corpus = "hybrid-test";
  const book = (body: string) => parseRunbook(`---
id: RB-HYBRID-001
title: Redis timeout
service: demo
tags: [Redis]
updated: 2026-12-27
---
# Redis timeout
Declaration.
## Symptoms
${body}
## Recovery
Check recovery.
## 关联资料
References.
`, "runbooks/hybrid.md");
  const run = (query = "Redis timeout", scope = workspace, collection = corpus) =>
    searchHybrid(client, scope, collection, { query }, async (text) => {
      assert.equal(text, queryInstruction + query);
      return vector;
    });
  try {
    await importRunbooks(client, workspace, corpus, [book("Redis timeout in original source.")]);
    await importRunbooks(client, other, corpus, [book("Other workspace.")]);
    await importRunbooks(client, workspace, "other-corpus", [book("Other corpus.")]);
    const keywordOnly = await run();
    assert.deepEqual(keywordOnly.branchCounts, { keyword: 2, vector: 0 });
    assert.ok(keywordOnly.results.every((row) => row.ranks.keyword && !row.ranks.vector));
    await embedRunbooks(client, workspace, corpus, async () => vector);
    const both = await run();
    assert.deepEqual(both.branchCounts, { keyword: 2, vector: 2 });
    for (const row of both.results) {
      assert.equal(row.score, 1 / (60 + row.ranks.keyword!) + 1 / (60 + row.ranks.vector!));
      assert.equal(book("Redis timeout in original source.").raw.slice(row.startOffset, row.endOffset), row.content);
    }
    const vectorOnly = await run("zzzzzzunknown");
    assert.deepEqual(vectorOnly.branchCounts, { keyword: 0, vector: 2 });
    assert.ok(vectorOnly.results.every((row) => row.ranks.vector && !row.ranks.keyword));
    assert.equal((await run("Redis timeout", randomUUID())).status, "no_results");
    assert.equal((await run("Redis timeout", workspace, "missing-corpus")).status, "no_results");
    await assert.rejects(searchHybrid(client, workspace, corpus, { query: "Redis timeout" }, async () => {
      throw new Error("Model unavailable");
    }), /Model unavailable/);
    // Import after the document SELECT: the vector branch must still see the old snapshot.
    const originalQuery = client.query;
    let changed = false;
    client.query = (async (...args: unknown[]) => {
      const result = await Reflect.apply(originalQuery, client, args);
      if (!changed && typeof args[0] === "string" && args[0].includes("SELECT raw, source")) {
        changed = true;
        await importRunbooks(writer, workspace, corpus, [book("New source after snapshot.")]);
      }
      return result;
    }) as typeof client.query;
    try {
      const snapshot = await run();
      assert.equal(snapshot.branchCounts.vector, 2);
      assert.ok(snapshot.results.some((row) => row.content.includes("original source")));
      assert.ok(snapshot.results.every((row) => !row.content.includes("New source")));
    } finally {
      client.query = originalQuery;
    }
    await client.query("UPDATE incident_runbook_chunk SET content_hash=$3 WHERE workspace_id=$1 AND corpus=$2",
      [workspace, corpus, "a".repeat(64)]);
    await assert.rejects(run(), /inconsistent/);
    assert.equal((await client.query("SELECT 1 AS healthy")).rows[0].healthy, 1);
  } finally {
    await client.query("DELETE FROM incident_runbook_chunk WHERE workspace_id=ANY($1::uuid[])", [[workspace, other]]);
    await client.query("DELETE FROM incident_runbook WHERE workspace_id=ANY($1::uuid[])", [[workspace, other]]);
    await writer.end();
    await client.end();
  }
});
