// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRunbook } from "./runbooks.ts";
import { createRankedSearch } from "./search-ranked.ts";
import { checkRetrievalFreeze } from "./check-retrieval-freeze.ts";

test("experimental ranker preserves source and uses section intent without labels", () => {
  const book = parseRunbook(`---
id: RB-TEST-001
title: 测试缓存
service: demo
tags: [缓存]
updated: 2026-12-28
---
# 测试缓存
## 排查步骤
### TEST-01：观察
缓存命中恢复，查看统计。
## 恢复验证
缓存命中恢复，查看统计。
`, "runbooks/test.md");
  const search = createRankedSearch([book]);
  const result = search({ query: "缓存调整后怎样验收命中恢复？" });
  assert.equal(result.results[0].headingPath[1], "恢复验证");
  for (const hit of result.results) assert.equal(book.raw.slice(hit.startOffset, hit.endOffset), hit.content);
  assert.equal(search({ query: "应该还是怎样" }).results.length, 0);
  assert.deepEqual(result, search({ query: result.query }));
});

test("v3 shares exact v2 labels and adds a frozen ranking implementation", async () => {
  const v2 = await checkRetrievalFreeze("v2");
  const v3 = await checkRetrievalFreeze("v3");
  assert.ok(v2.raw.equals(v3.raw));
  assert.deepEqual(v2.config.inputs.documents, v3.config.inputs.documents);
  assert.equal(v3.config.inputs.implementation.length, v2.config.inputs.implementation.length + 1);
});
