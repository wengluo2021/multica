// @vitest-environment node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectDatabase } from "./database.ts";
import { migrateDatabase } from "./migrations.ts";
import { importRunbooks } from "./import-runbooks.ts";
import { parseRunbook } from "./runbooks.ts";

test("database migration and corpus synchronization", {
  skip: process.env.INCIDENT_COPILOT_TEST_DATABASE !== "1",
}, async () => {
  const client = await connectDatabase();
  const workspace = randomUUID();
  const other = randomUUID();
  const makeBook = (body: string, id = "RB-TEST-001") => parseRunbook(`---
id: ${id}
title: 测试资料
service: demo
tags: [测试]
updated: 2026-12-25
---
# 测试资料
## 现象
${body}
`, "runbooks/test.md");
  const count = async (scope: string) => (await client.query<{ count: string }>(
    "SELECT count(*) FROM incident_runbook_chunk WHERE workspace_id=$1 AND corpus='storage-test'", [scope])).rows[0].count;
  try {
    const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));
    await migrateDatabase(client, migrations);
    assert.deepEqual(await migrateDatabase(client, migrations), []);
    const first = makeBook("原始内容\n## 验证\n完成。");
    await importRunbooks(client, workspace, "storage-test", [first, makeBook("待删除", "RB-TEST-002")]);
    await importRunbooks(client, other, "storage-test", [first]);
    assert.equal(await count(workspace), "3");
    await importRunbooks(client, workspace, "storage-test", [first, makeBook("待删除", "RB-TEST-002")]);
    assert.equal(await count(workspace), "3");
    await assert.rejects(importRunbooks(client, workspace, "storage-test", []));
    assert.equal(await count(workspace), "3");
    // A NUL is rejected by PostgreSQL after the first document has been updated.
    await assert.rejects(importRunbooks(client, workspace, "storage-test", [
      makeBook("尚未提交的修改"), makeBook("失败\u0000内容", "RB-TEST-002"),
    ]));
    assert.equal(await count(workspace), "3");
    const unchanged = await client.query<{ raw: string }>(
      "SELECT raw FROM incident_runbook WHERE workspace_id=$1 AND corpus=$2 AND document_id=$3",
      [workspace, "storage-test", first.documentId]);
    assert.equal(unchanged.rows[0].raw, first.raw);
    const vector = JSON.stringify(Array.from({ length: 512 }, (_, index) => index === 0 ? 1 : 0));
    const embed = async (value: string) => client.query(`UPDATE incident_runbook_chunk SET
      embedding=$3::vector, embedding_model='test-model', embedding_revision='test-revision',
      embedding_quantization='int8', embedding_processing='cls-l2-test-v1',
      embedding_artifact_sha256=$4, embedding_input_hash=$4, embedded_at=now()
      WHERE workspace_id=$1 AND corpus=$2`, [workspace, "storage-test", value, "a".repeat(64)]);
    await assert.rejects(embed("[1,2,3]"), /512/);
    await assert.rejects(client.query(`UPDATE incident_runbook_chunk SET embedding=$3::vector
      WHERE workspace_id=$1 AND corpus=$2`, [workspace, "storage-test", vector]), /incident_chunk_embedding_complete/);
    await embed(vector);
    const embeddings = async () => (await client.query<{ count: string }>(
      "SELECT count(*) FROM incident_runbook_chunk WHERE workspace_id=$1 AND corpus=$2 AND embedding IS NOT NULL",
      [workspace, "storage-test"])).rows[0].count;
    await importRunbooks(client, workspace, "storage-test", [first, makeBook("待删除", "RB-TEST-002")]);
    assert.equal(await embeddings(), "3");
    // Metadata-only changes preserve vector inputs and do not discard vectors.
    await importRunbooks(client, workspace, "storage-test", [
      parseRunbook(first.raw.replace("2026-12-25", "2026-12-26"), first.source),
      makeBook("待删除", "RB-TEST-002"),
    ]);
    assert.equal(await embeddings(), "3");
    await importRunbooks(client, workspace, "storage-test", [makeBook("更新后的内容")]);
    assert.equal(await count(workspace), "1");
    assert.equal(await embeddings(), "0");
    const cleared = await client.query<{ embedding_model: string | null; embedded_at: Date | null }>(
      "SELECT embedding_model, embedded_at FROM incident_runbook_chunk WHERE workspace_id=$1 AND corpus=$2",
      [workspace, "storage-test"]);
    assert.equal(cleared.rows[0].embedding_model, null);
    assert.equal(cleared.rows[0].embedded_at, null);
    assert.equal(await count(other), "2");
    const content = await client.query<{ content: string }>(
      "SELECT content FROM incident_runbook_chunk WHERE workspace_id=$1 AND corpus=$2", [workspace, "storage-test"]);
    assert.equal(content.rows[0].content, "更新后的内容");
  } finally {
    await client.query("DELETE FROM incident_runbook_chunk WHERE workspace_id=ANY($1::uuid[]) AND corpus=$2", [[workspace, other], "storage-test"]);
    await client.query("DELETE FROM incident_runbook WHERE workspace_id=ANY($1::uuid[]) AND corpus=$2", [[workspace, other], "storage-test"]);
    await client.end();
  }
});
