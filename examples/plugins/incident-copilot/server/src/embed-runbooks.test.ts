// @vitest-environment node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { connectDatabase } from "./database.ts";
import { embedRunbooks, embeddingInputHash, validateVector } from "./embed-runbooks.ts";
import { importRunbooks } from "./import-runbooks.ts";
import { parseRunbook } from "./runbooks.ts";

const vector = Array.from({ length: 512 }, (_, index) => index === 0 ? 1 : 0);

test("embedding vectors must be finite, 512 dimensional and normalized", () => {
  assert.deepEqual(validateVector(vector), vector);
  for (const invalid of [[1, 2], Array(512).fill(0), Array(512).fill(1),
    vector.map((n, i) => i === 0 ? NaN : n), vector.map((n, i) => i === 0 ? Infinity : n)]) {
    assert.throws(() => validateVector(invalid));
  }
  assert.equal(embeddingInputHash("test"), "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08");
});

test("embedding job resumes, isolates scopes and rejects stale inference", {
  skip: process.env.INCIDENT_COPILOT_TEST_DATABASE !== "1",
}, async () => {
  const client = await connectDatabase();
  const workspace = randomUUID();
  const other = randomUUID();
  const corpus = "embedding-test";
  const book = (body: string) => parseRunbook(`---
id: RB-EMBED-001
title: Embedding fixture
service: demo
tags: [embedding]
updated: 2026-12-27
---
# Embedding fixture
## Symptoms
${body}
## Verification
Check recovery.
`, "runbooks/embedding-fixture.md");
  const run = (encode: (text: string) => Promise<unknown>) => embedRunbooks(client, workspace, corpus, encode);
  const fail = async () => { throw new Error("Inference must not run"); };
  try {
    await importRunbooks(client, workspace, corpus, [book("Original symptoms.")]);
    await importRunbooks(client, other, corpus, [book("Other workspace.")]);
    let calls = 0;
    await assert.rejects(run(async () => {
      if (++calls === 2) throw new Error("Interrupted inference");
      return vector;
    }), /Interrupted inference/);
    assert.deepEqual(await run(async () => vector), { total: 2, written: 1, skipped: 1, changed: 0 });
    assert.deepEqual(await run(fail), { total: 2, written: 0, skipped: 2, changed: 0 });
    const stored = await client.query<{ embedding_text: string; embedding_input_hash: string }>(
      "SELECT embedding_text, embedding_input_hash FROM incident_runbook_chunk WHERE workspace_id=$1 AND corpus=$2",
      [workspace, corpus]);
    for (const row of stored.rows) assert.equal(row.embedding_input_hash, embeddingInputHash(row.embedding_text));
    const untouched = await client.query<{ count: string }>(`SELECT count(embedding) FROM incident_runbook_chunk
      WHERE workspace_id=$1 AND corpus=$2`, [other, corpus]);
    assert.equal(untouched.rows[0].count, "0");
    await client.query("UPDATE incident_runbook_chunk SET embedding_revision='old' WHERE workspace_id=$1 AND corpus=$2",
      [workspace, corpus]);
    assert.deepEqual(await run(async () => vector), { total: 2, written: 2, skipped: 0, changed: 0 });
    await importRunbooks(client, workspace, corpus, [book("Changed symptoms.")]);
    await assert.rejects(run(async () => Array(512).fill(0)), /normalized/);
    let changed = false;
    const stale = await run(async () => {
      if (!changed) {
        changed = true;
        await importRunbooks(client, workspace, corpus, [book("Changed again during inference.")]);
      }
      return vector;
    });
    assert.deepEqual(stale, { total: 2, written: 0, skipped: 1, changed: 1 });
    assert.deepEqual(await run(async () => vector), { total: 2, written: 1, skipped: 1, changed: 0 });
    const competitor = await connectDatabase();
    try {
      await competitor.query("SELECT pg_advisory_lock(71251, 2)");
      await assert.rejects(run(fail), /Another embedding job/);
    } finally {
      await competitor.end();
    }
    await assert.rejects(embedRunbooks(client, randomUUID(), corpus, fail), /No chunks/);
    assert.equal((await run(fail)).skipped, 2);
  } finally {
    await client.query("DELETE FROM incident_runbook_chunk WHERE workspace_id=ANY($1::uuid[]) AND corpus=$2",
      [[workspace, other], corpus]);
    await client.query("DELETE FROM incident_runbook WHERE workspace_id=ANY($1::uuid[]) AND corpus=$2",
      [[workspace, other], corpus]);
    await client.end();
  }
});
