// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadRunbooks } from "./runbooks.ts";
import { createKeywordSearch, queryTerms } from "./search-runbooks.ts";
import { searchResultSchema } from "../../shared/search.ts";

test("keyword retrieval on actual runbooks", async (t) => {
  const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
  const search = createKeywordSearch(books);
  for (const [query, documentId] of [
    ["支付接口 500", "RB-PAY-001"],
    ["timeout acquiring a connection", "RB-DB-001"],
    ["Redis ETIMEDOUT", "RB-REDIS-001"],
    ["订单接口响应慢", "RB-ORDER-001"],
    ["发布后异常", "RB-DEPLOY-001"],
    ["No space left on device", "RB-HOST-001"],
  ]) {
    await t.test(query, () => {
      const result = search({ query });
      assert.equal(result.status, "matched");
      assert.equal(result.results[0].documentId, documentId);
      assert.ok(searchResultSchema.safeParse(result).success);
      assert.deepEqual(result, search({ query }));
      for (const hit of result.results) {
        const book = books.find((book) => book.documentId === hit.documentId)!;
        assert.equal(book.raw.slice(hit.startOffset, hit.endOffset), hit.content);
        assert.ok(hit.matchedTerms.length > 0);
        assert.ok(!hit.headingPath.includes("关联资料"));
      }
    });
  }
  await t.test("absent terms and stop-word queries return explicit no-results", () => {
    for (const query of ["请帮我一下", "zzunknownerrorzz", "95001"]) {
      const result = search({ query });
      assert.equal(result.status, "no_results", query);
      assert.deepEqual(result.results, []);
      assert.match(result.message, /未找到/);
    }
  });
  await t.test("generic lexical overlap is not semantic support for unrelated questions", () => {
    const result = search({ query: "蓝牙耳机无法配对" });
    assert.equal(result.status, "matched");
    assert.ok(result.results.every((hit) => !hit.content.includes("蓝牙")));
    assert.ok(result.results.some((hit) => hit.matchedTerms.includes("无法")));
  });
  await t.test("English case normalization and ASCII token boundaries", () => {
    assert.deepEqual(search({ query: "ETIMEDOUT" }), {
      ...search({ query: "etimedout" }), query: "ETIMEDOUT",
    });
    assert.equal(search({ query: "ETIMEDOUTsuffix" }).status, "no_results");
    assert.ok(queryTerms("请检查 Redis 连接超时").includes("redis"));
  });
  await t.test("bounded input and output", () => {
    assert.equal(search({ query: "数据库连接", limit: 1 }).results.length, 1);
    for (const input of [{ query: " " }, { query: "x".repeat(501) }, { query: "redis", limit: 11 },
      { query: "redis", limit: 1.5 }, { query: "redis", workspaceId: "other" }]) {
      assert.throws(() => search(input));
    }
  });
});
