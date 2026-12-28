// @vitest-environment node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { connectDatabase } from "./database.ts";
import { embedRunbooks } from "./embed-runbooks.ts";
import { importRunbooks } from "./import-runbooks.ts";
import { parseRunbook } from "./runbooks.ts";
import { queryEmbeddingText, queryInstruction, searchVector } from "./search-vector.ts";

const unit = (axis: number) => Array.from({ length: 512 }, (_, i) => i === axis ? 1 : 0);

test("queries use the BGE instruction and reject invalid inputs", () => {
  assert.equal(queryEmbeddingText("  数据库连接超时  "), queryInstruction + "数据库连接超时");
  for (const query of ["", " ", "a", "x".repeat(501)]) assert.throws(() => queryEmbeddingText(query));
});

test("exact vector search filters scope, stale inputs, models and non-body sections", {
  skip: process.env.INCIDENT_COPILOT_TEST_DATABASE !== "1",
}, async () => {
  const client = await connectDatabase();
  const workspace = randomUUID();
  const other = randomUUID();
  const corpus = "vector-test";
  const makeBook = (id: string) => parseRunbook(`---
id: ${id}
title: Vector fixture
service: demo
tags: [vector]
updated: 2026-12-27
---
# Vector fixture
Demonstration declaration.
## Symptoms
symptoms
## Verification
verification
## 关联资料
No additional references.
`, `runbooks/${id}.md`);
  const run = (scope = workspace, collection = corpus, limit = 10) => searchVector(client, scope, collection,
    { query: "数据库连接超时", limit }, async (text) => {
      assert.equal(text, queryInstruction + "数据库连接超时");
      return unit(0);
    });
  try {
    const books = [makeBook("RB-VECTOR-001"), makeBook("RB-VECTOR-002")];
    await importRunbooks(client, workspace, corpus, books);
    assert.equal((await run()).status, "no_results");
    for (const [scope, collection] of [[workspace, corpus], [other, corpus], [workspace, "other-corpus"]]) {
      await importRunbooks(client, scope, collection, books);
      await embedRunbooks(client, scope, collection, async (text) => text.includes("\n\nverification") ? unit(1) : unit(0));
    }
    const result = await run();
    assert.equal(result.results.length, 4);
    assert.deepEqual(result.results.map((hit) => hit.documentId),
      ["RB-VECTOR-001", "RB-VECTOR-002", "RB-VECTOR-001", "RB-VECTOR-002"]);
    assert.deepEqual(result.results.map((hit) => hit.distance), [0, 0, 1, 1]);
    assert.equal((await run(workspace, corpus, 1)).results.length, 1);
    for (const hit of result.results) {
      const book = books.find((entry) => entry.documentId === hit.documentId)!;
      assert.equal(book.raw.slice(hit.startOffset, hit.endOffset), hit.content);
      assert.ok(hit.headingPath.length > 1 && hit.headingPath[1] !== "关联资料");
    }
    assert.equal((await run(randomUUID())).results.length, 0);
    assert.equal((await run(workspace, "missing-corpus")).results.length, 0);
    // Each fingerprint component must match; restore fixtures between cases.
    for (const field of ["embedding_model", "embedding_revision", "embedding_quantization", "embedding_processing",
      "embedding_artifact_sha256", "embedding_input_hash"]) {
      const value = field.endsWith("sha256") || field.endsWith("hash") ? "a".repeat(64) : "incompatible";
      await client.query(`UPDATE incident_runbook_chunk SET ${field}=$3 WHERE workspace_id=$1 AND corpus=$2`,
        [workspace, corpus, value]);
      assert.equal((await run()).status, "no_results");
      await embedRunbooks(client, workspace, corpus, async () => unit(0));
    }
    await client.query(`UPDATE incident_runbook_chunk SET embedding_text=embedding_text || ' changed'
      WHERE workspace_id=$1 AND corpus=$2`, [workspace, corpus]);
    assert.equal((await run()).results.length, 0);
    await embedRunbooks(client, workspace, corpus, async () => unit(0));
    await client.query(`UPDATE incident_runbook_chunk SET embedding=$3::vector
      WHERE workspace_id=$1 AND corpus=$2`, [workspace, corpus, JSON.stringify(Array(512).fill(0))]);
    assert.equal((await run()).results.length, 0);
    await assert.rejects(searchVector(client, workspace, corpus, { query: "合法问题" }, async () => [1, 2]));
    let calls = 0;
    for (const input of [{ query: "a" }, { query: "合法问题", limit: 11 }, { query: "合法问题", workspaceId: other }]) {
      await assert.rejects(searchVector(client, workspace, corpus, input, async () => { calls++; return unit(0); }));
    }
    assert.equal(calls, 0);
  } finally {
    await client.query("DELETE FROM incident_runbook_chunk WHERE workspace_id=ANY($1::uuid[])", [[workspace, other]]);
    await client.query("DELETE FROM incident_runbook WHERE workspace_id=ANY($1::uuid[])", [[workspace, other]]);
    await client.end();
  }
});
