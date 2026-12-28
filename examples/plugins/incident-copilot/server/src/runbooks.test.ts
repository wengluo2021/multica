// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { chunkRunbook, loadRunbooks, parseRunbook } from "./runbooks.ts";

const header = `---
id: RB-TEST-001
title: 测试手册
service: demo-api, PostgreSQL
tags: [连接超时, timeout]
updated: 2026-12-24
---
# 测试手册
`;

test("fifty demonstration runbooks preserve steps, exact source and deterministic output", async () => {
  const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
  assert.equal(books.length, 50);
  const ids = new Set<string>();
  for (const book of books) {
    const chunks = chunkRunbook(book);
    assert.deepEqual(chunks, chunkRunbook(book));
    assert.equal(chunks.filter((chunk) => chunk.stepId).length, 3);
    for (const heading of ["适用现象", "需要收集的信息", "排查步骤", "处理建议与操作条件", "恢复验证", "关联资料"]) {
      assert.ok(book.raw.includes(`## ${heading}\n`), `${book.source}: ${heading}`);
    }
    for (const link of book.raw.matchAll(/\]\(([a-z0-9-]+\.md)\)/g)) {
      const target = books.find((entry) => entry.source === `runbooks/${link[1]}`);
      assert.ok(target, `${book.source}: missing ${link[1]}`);
      assert.notEqual(target.documentId, book.documentId);
    }
    for (const chunk of chunks) {
      assert.ok(!ids.has(chunk.chunkId));
      ids.add(chunk.chunkId);
      assert.equal(book.raw.slice(chunk.startOffset, chunk.endOffset), chunk.content);
      assert.equal(chunk.startLine, book.raw.slice(0, chunk.startOffset).split("\n").length);
      assert.equal(chunk.endLine, book.raw.slice(0, chunk.endOffset - 1).split("\n").length);
      assert.ok(chunk.embeddingText.includes(book.title));
      assert.equal(chunk.oversized, false);
      assert.match(chunk.contentHash, /^[a-f0-9]{64}$/);
    }
  }
});

test("original v1 source bytes remain unchanged after corpus expansion", async () => {
  const config = JSON.parse(await readFile(new URL("../../evals/retrieval-config.v1.json", import.meta.url), "utf8"));
  const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
  for (const expected of config.inputs.documents) {
    const book = books.find((entry) => entry.documentId === expected.documentId);
    assert.ok(book);
    assert.equal(book.contentHash, expected.sha256);
    assert.equal(book.source, expected.source);
  }
});

test("CRLF, nested headings and fenced headings keep exact offsets and parent step", () => {
  const raw = (header + `## 排查步骤
### TEST-01：检查连接
说明文字。
#### 连接日志
\`\`\`text
## not a heading
timeout
\`\`\`
## 恢复验证
恢复成功。
`).replaceAll("\n", "\r\n");
  const book = parseRunbook(raw, "runbooks/test.md");
  const chunks = chunkRunbook(book);
  const code = chunks.find((chunk) => chunk.content.includes("not a heading"))!;
  assert.equal(code.stepId, "TEST-01");
  assert.deepEqual(code.headingPath, ["测试手册", "排查步骤", "TEST-01：检查连接", "连接日志"]);
  assert.equal(raw.slice(code.startOffset, code.endOffset), code.content);
  assert.equal(chunks.at(-1)?.stepId, undefined);
});

test("long prose splits with overlap without losing characters or cutting Unicode pairs", () => {
  const prose = "检查数据库连接😀。".repeat(40);
  const book = parseRunbook(header + `## 排查步骤\n### TEST-01：检查\n\n${prose}\n`, "runbooks/test.md");
  const chunks = chunkRunbook(book, { maxCharacters: 80, overlapCharacters: 12 });
  assert.ok(chunks.length > 2);
  let coveredUntil = chunks[0].startOffset;
  for (const chunk of chunks) {
    assert.ok(chunk.startOffset <= coveredUntil);
    assert.ok(chunk.characterCount <= 80);
    assert.ok(!/[\uD800-\uDBFF]$/.test(chunk.content));
    assert.ok(!/^[\uDC00-\uDFFF]/.test(chunk.content));
    assert.equal(book.raw.slice(chunk.startOffset, chunk.endOffset), chunk.content);
    coveredUntil = chunk.endOffset;
  }
  assert.equal(coveredUntil, book.raw.trimEnd().length);
  assert.ok(chunks[1].startOffset < chunks[0].endOffset);
});

test("oversized fenced code and lists are kept intact and explicitly flagged", () => {
  const code = `\`\`\`log\n${"error\n".repeat(30)}\`\`\``;
  const list = Array.from({ length: 20 }, (_, index) => `- 检查项目 ${index}`).join("\n\n");
  const book = parseRunbook(header + `## 日志\n${code}\n\n## 检查\n${list}\n`, "runbooks/test.md");
  const chunks = chunkRunbook(book, { maxCharacters: 64, overlapCharacters: 8 });
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].content, code);
  assert.equal(chunks[1].content, list);
  assert.ok(chunks.every((chunk) => chunk.oversized));
});

test("long sections group paragraphs without omitting body text", () => {
  const paragraphs = ["检查连接。".repeat(8), "检查配置。".repeat(8), "验证结果。".repeat(8)];
  const book = parseRunbook(header + `## 检查\n\n${paragraphs.join("\n\n")}\n`, "test.md");
  const chunks = chunkRunbook(book, { maxCharacters: 64, overlapCharacters: 8 });
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks.map((chunk) => chunk.content), paragraphs);
  assert.ok(chunks.every((chunk) => !chunk.oversized));
});

test("invalid metadata, dates, source paths, duplicate steps and open fences fail explicitly", () => {
  const valid = header + "## 现象\n连接失败。\n";
  for (const raw of [
    valid.replace("2026-12-24", "2026-02-30"),
    valid.replace("id: RB-TEST-001", "id: invalid"),
    valid.replace("title: 测试手册", "title: 测试手册\ntitle: 重复"),
    valid.replace("# 测试手册", "# 其他标题"),
    header + "## 步骤\n### TEST-01：一\n说明。\n### TEST-01：二\n说明。",
    valid + "\n```log\nunclosed",
  ]) assert.throws(() => parseRunbook(raw, "runbooks/test.md"));
  assert.throws(() => parseRunbook(valid, "../test.md"));
  assert.throws(() => chunkRunbook(parseRunbook(valid, "test.md"), { maxCharacters: 50, overlapCharacters: 50 }));
});
