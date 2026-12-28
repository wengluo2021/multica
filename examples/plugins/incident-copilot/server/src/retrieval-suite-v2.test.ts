// @vitest-environment node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { v2SuiteSchema as schema } from "./retrieval-suite.ts";
import { loadRunbooks, chunkRunbook } from "./runbooks.ts";

test("v2 source annotations cover all fifty documents without executing retrieval", async () => {
  const suite = schema.parse(JSON.parse(await readFile(new URL("../../evals/retrieval-cases.v2.json", import.meta.url), "utf8")));
  const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
  const chunks = new Map(books.flatMap((book) => chunkRunbook(book)).map((chunk) => [chunk.chunkId, chunk]));
  assert.equal(new Set(suite.cases.map((entry) => entry.query)).size, 100);
  const covered = new Set<string>();
  for (const [index, entry] of suite.cases.entries()) {
    assert.equal(entry.id, `r${String(index + 1).padStart(3, "0")}`);
    assert.equal(entry.kind === "answerable", entry.relevantChunks.length > 0);
    assert.equal(entry.cohort === "special", entry.kind !== "answerable");
    assert.equal(new Set(entry.relevantChunks).size, entry.relevantChunks.length);
    const documents = new Set<string>();
    for (const id of entry.relevantChunks) {
      const chunk = chunks.get(id);
      assert.ok(chunk, `${entry.id}: missing ${id}`);
      assert.ok(chunk.headingPath.length > 1 && chunk.headingPath[1] !== "关联资料");
      documents.add(chunk.documentId);
      covered.add(chunk.documentId);
    }
    if (entry.category === "multi_source") assert.ok(documents.size >= 2, entry.id);
    if (entry.category === "collection") assert.ok(entry.relevantChunks.some((id) => chunks.get(id)?.headingPath[1] === "需要收集的信息"));
    if (entry.category === "conditions") assert.ok(entry.relevantChunks.some((id) =>
      chunks.get(id)?.headingPath[1] === "处理建议与操作条件" || chunks.get(id)?.stepId));
    if (entry.category === "recovery") assert.ok(entry.relevantChunks.some((id) => chunks.get(id)?.headingPath[1] === "恢复验证"));
  }
  assert.equal(covered.size, 50);
  assert.equal(suite.cases.filter((entry) => entry.kind === "answerable").length, 88);
  assert.equal(suite.cases.filter((entry) => entry.kind === "underspecified").length, 6);
  assert.equal(suite.cases.filter((entry) => entry.kind === "no_evidence").length, 6);
  assert.equal(suite.cases.filter((entry) => entry.category === "multi_source").length, 12);
  assert.equal(suite.cases.filter((entry) => entry.cohort === "expanded").length, 76);
  const previous = JSON.parse(await readFile(new URL("../../evals/retrieval-cases.v1.json", import.meta.url), "utf8"));
  for (const [index, entry] of suite.cases.slice(0, 12).entries()) {
    assert.equal(entry.cohort, "regression");
    assert.equal(entry.query, previous.cases[index].query);
    assert.deepEqual(entry.relevantChunks, previous.cases[index].relevantChunks);
  }
  assert.equal(suite.cases[31].query, previous.cases[13].query);
  assert.equal(suite.cases[31].kind, "answerable");
});
