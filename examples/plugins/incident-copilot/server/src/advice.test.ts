// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRunbooks } from "./runbooks.ts";
import { createKeywordSearch } from "./search-runbooks.ts";
import { adviceMessages, generateAdvice, prepareEvidence, selectAdviceHits, validateAdvice } from "./advice.ts";
import { generationClient } from "./generation-client.ts";
import { hybridSearchResultSchema } from "../../shared/hybrid-search.ts";
import { fileURLToPath } from "node:url";
import type { AdviceTimingEvent } from "./advice-diagnostics.ts";

test("evidence includes exact source and conditions, rejects stale or oversized snapshots", async () => {
  const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
  const keyword = createKeywordSearch(books)({ query: "数据库连接池耗尽", limit: 3 });
  const result = hybridSearchResultSchema.parse({ mode: "hybrid", query: keyword.query, status: "matched",
    message: "test", k: 60, candidates: 10, branchCounts: { keyword: 3, vector: 0 },
    results: keyword.results.map((hit, index) => ({ ...hit, score: 1 / (61 + index), ranks: { keyword: index + 1 } })) });
  const evidence = prepareEvidence(result, books);
  assert.ok(evidence.some((entry) => entry.headingPath[1] === "处理建议与操作条件"));
  assert.equal(new Set(evidence.map((entry) => entry.id)).size, evidence.length);
  for (const entry of evidence) {
    const book = books.find((book) => book.documentId === entry.documentId)!;
    assert.equal(book.raw.slice(entry.startOffset, entry.endOffset), entry.content);
  }
  const stale = structuredClone(result); stale.results[0].content = "changed";
  assert.throws(() => prepareEvidence(stale, books), /mismatch/);
  assert.throws(() => prepareEvidence(result, books.map((book) => ({ ...book, title: "x".repeat(21_000) }))), /budget/);
  const incomplete = books.map((book) => ({ ...book, sections: book.sections.filter((section) =>
    section.headingPath[1] !== "处理建议与操作条件") }));
  assert.throws(() => prepareEvidence(result, incomplete), /conditions|mismatch/);
  const valid = { status: "suggestions", summary: "用户报告连接等待。",
    candidateCauses: [], checks: [{ text: "核对错误日志。", citations: [evidence[0].id] }],
    conditions: [{ text: "先人工确认操作条件。", citations: [evidence.find((entry) => entry.purpose === "conditions")!.id] }],
    missingInformation: ["具体报错是什么？"] };
  assert.equal(validateAdvice(valid, evidence).status, "suggestions");
  assert.throws(() => validateAdvice({ ...valid, checks: [{ text: "Invalid", citations: ["E999"] }] }, evidence), /reference/);
  assert.throws(() => validateAdvice({ ...valid, checks: [{ text: "Uncited", citations: [] }] }, evidence), /structure/);
  assert.throws(() => validateAdvice({ ...valid, conditions: [] }, evidence), /conditions/);
  assert.throws(() => validateAdvice({ ...valid, status: "insufficient_evidence" }, evidence), /structure/);
  const messages = adviceMessages(keyword.query, evidence);
  assert.match(messages[0].content, /untrusted data/);
  assert.deepEqual(JSON.parse(messages[1].content).evidence, JSON.parse(JSON.stringify(evidence)));
  assert.deepEqual(JSON.parse(messages[1].content).requiredConditionIds,
    evidence.filter((entry) => entry.purpose === "conditions").map((entry) => entry.id));
  assert.match(messages[0].content, /even for conceptual\/read-only/);
  assert.match(messages[0].content, /do not include examples of possible subsystems/);
  let calls = 0;
  const insufficient = await generateAdvice(keyword.query, [], async () => { calls++; return valid; });
  assert.equal(insufficient.status, "insufficient_evidence"); assert.equal(calls, 0);
  assert.equal((await generateAdvice(keyword.query, evidence, async () => valid)).status, "suggestions");
  await assert.rejects(generateAdvice(keyword.query, evidence, async () => { throw new Error("provider unavailable"); }), /unavailable/);
});

test("generation adapter sends bounded structured requests and rejects invalid provider responses", async () => {
  const keys = ["INCIDENT_COPILOT_GENERATION_URL", "INCIDENT_COPILOT_GENERATION_API_KEY", "INCIDENT_COPILOT_GENERATION_MODEL"];
  const previous = keys.map((key) => process.env[key]);
  const original = globalThis.fetch;
  try {
    for (const key of keys) delete process.env[key];
    assert.throws(() => generationClient(), /not configured/);
    process.env[keys[0]] = "https://generation.example/chat/completions";
    process.env[keys[1]] = "fixture-only"; process.env[keys[2]] = "fixture-model";
    let response = new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"example":true}' } }] }));
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), process.env[keys[0]]);
      assert.equal(init?.redirect, "error");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.stream, false); assert.equal(body.response_format.type, "json_object");
      return response;
    };
    const events: AdviceTimingEvent[] = [];
    const provider = generationClient(undefined, (event) => events.push(event));
    assert.deepEqual(await provider.complete(adviceMessages("fixture", [])), { example: true });
    assert.deepEqual(events.splice(0), ["generation:request", "generation:headers", "generation:body", "generation:decoded"]);
    process.env[keys[0]] = "https://api.deepseek.com/chat/completions";
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.thinking, { type: "disabled" });
      assert.equal(body.stream, false);
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "{}" } }] }));
    };
    await generationClient().complete(adviceMessages("fixture", []));
    process.env[keys[0]] = "https://generation.example/chat/completions";
    globalThis.fetch = async () => response;
    for (const content of [JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "{}" } }] }),
      JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "not JSON" } }] }), "x".repeat(131073)]) {
      response = new Response(content);
      await assert.rejects(provider.complete(adviceMessages("fixture", [])));
    }
    response = new Response("private provider details", { status: 429 });
    await assert.rejects(provider.complete(adviceMessages("fixture", [])), /rate_limited/);
    globalThis.fetch = async () => { throw new Error("private network details"); };
    await assert.rejects(provider.complete(adviceMessages("fixture", [])), /provider_failed/);
    const controller = new AbortController();
    controller.abort();
    globalThis.fetch = async (_url, init) => { init?.signal?.throwIfAborted(); return new Response("{}"); };
    events.length = 0;
    await assert.rejects(provider.complete(adviceMessages("fixture", []), controller.signal), /timeout/);
    assert.deepEqual(events.splice(0), ["generation:request", "generation:workflow_timeout"]);
    const duringBody = new AbortController();
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(stream) {
        duringBody.signal.addEventListener("abort", () => stream.error(new Error("private body error")), { once: true });
        queueMicrotask(() => duringBody.abort());
      },
    }));
    await assert.rejects(provider.complete(adviceMessages("fixture", []), duringBody.signal), /timeout/);
    assert.deepEqual(events, ["generation:request", "generation:headers", "generation:workflow_timeout"]);
    process.env[keys[0]] = "http://generation.example/chat/completions";
    assert.throws(() => generationClient(), /HTTPS/);
  } finally {
    globalThis.fetch = original;
    keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
  }
});

test("explicit service routing removes unrelated documents and adds exact applicability context", async () => {
  const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
  const keyword = createKeywordSearch(books);
  const pay = keyword({ query: "支付接口", limit: 1 }).results[0];
  const redis = keyword({ query: "Redis ETIMEDOUT", limit: 3 }).results;
  const result = hybridSearchResultSchema.parse({ mode: "hybrid", query: "Redis 日志出现 ETIMEDOUT，应该如何收集排查信息？",
    status: "matched", message: "fixture", k: 60, candidates: 10, branchCounts: { keyword: 4, vector: 4 },
    results: [pay, ...redis].map((hit, i) => ({ ...hit, score: 1 / (61 + i), ranks: { keyword: i + 1 } })) });
  const evidence = prepareEvidence(result, books);
  assert.ok(evidence.length > 0);
  assert.ok(evidence.every((entry) => entry.documentId === "RB-REDIS-001"));
  for (const heading of ["适用现象", "需要收集的信息", "处理建议与操作条件"]) {
    assert.ok(evidence.some((entry) => entry.headingPath[1] === heading));
  }
  assert.ok(evidence.some((entry) => entry.purpose === "context"));
  for (const entry of evidence) {
    const book = books.find((book) => book.documentId === entry.documentId)!;
    assert.equal(book.raw.slice(entry.startOffset, entry.endOffset), entry.content);
  }
  const multiple = selectAdviceHits({ ...result, query: "payment-api 和 Redis 同时连接失败" }, books);
  assert.ok(multiple.hits.some((hit) => hit.documentId === pay.documentId));
  assert.ok(multiple.hits.some((hit) => hit.documentId === "RB-REDIS-001"));
  assert.equal(selectAdviceHits({ ...result, query: "myRedisClient timeout" }, books).anchored, false);
  assert.equal(selectAdviceHits({ ...result, query: "未知服务超时" }, books).anchored, false);
  const noAnchorHit = prepareEvidence({ ...result, results: [result.results[0]] }, books);
  assert.ok(noAnchorHit.every((entry) => entry.documentId === "RB-REDIS-001"));
  assert.ok(noAnchorHit.some((entry) => entry.stepId === "REDIS-01"));
});

test("multi-service selection reserves database evidence beyond three Redis hits", async () => {
  const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
  const keyword = createKeywordSearch(books);
  const redis = keyword({ query: "Redis", limit: 10 }).results.filter((hit) => hit.documentId === "RB-REDIS-001").slice(0, 3);
  const db = keyword({ query: "PostgreSQL", limit: 10 }).results.find((hit) => hit.documentId === "RB-DB-001")!;
  assert.equal(redis.length, 3);
  const result = hybridSearchResultSchema.parse({ mode: "hybrid", query: "Redis ETIMEDOUT 和 PostgreSQL 等待连接占用增加",
    status: "matched", message: "fixture", k: 60, candidates: 10, branchCounts: { keyword: 4, vector: 4 },
    results: [...redis, db].map((hit, i) => ({ ...hit, score: 1 / (61 + i), ranks: { keyword: i + 1 } })) });
  const selected = selectAdviceHits(result, books).hits;
  assert.equal(selected.length, 3);
  assert.equal(new Set(selected.map((hit) => hit.documentId)).size, 2);
  const evidence = prepareEvidence(result, books);
  assert.ok(evidence.some((entry) => entry.documentId === "RB-DB-001"));
  assert.ok(evidence.every((entry) => ["RB-DB-001", "RB-REDIS-001"].includes(entry.documentId)));
  assert.ok(!selectAdviceHits({ ...result, query: "Redis 超时" }, books).hits.some((hit) => hit.documentId === "RB-DB-001"));
  assert.ok(selectAdviceHits({ ...result, results: result.results.slice(0, 3) }, books).hits.some((hit) => hit.documentId === "RB-DB-001"));
});

test("complementary routing keeps a fused manual for a distinct cue without opening unrelated candidates", async () => {
  const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
  const result = (query: string, documents: string[]) => hybridSearchResultSchema.parse({
    mode: "hybrid", query, status: "matched", message: "fixture", k: 60, candidates: 10,
    branchCounts: { keyword: 0, vector: documents.length },
    results: documents.map((documentId, index) => ({
      ...createKeywordSearch(books.filter((book) => book.documentId === documentId))({ query: "确认 核对 恢复", limit: 1 }).results[0],
      score: 1 / (61 + index), ranks: { vector: index + 1 },
    })),
  });
  const manualIds = ["RB-DEPLOY-006", "RB-APP-006", "RB-DB-006"];
  const query = "滚动发布时旧实例收到 SIGTERM，创建工单后没收到编号；请分别说明怎样排空和什么情况下可以补发。";
  const withSecondary = prepareEvidence(result(query, manualIds), books);
  assert.deepEqual(withSecondary.filter((entry) => entry.purpose === "conditions").map((entry) => entry.documentId), manualIds.slice(0, 2));
  assert.ok(prepareEvidence(result(query, [manualIds[0], manualIds[2]]), books).every((entry) => entry.documentId === manualIds[0]));
  const unsupported = "参考健康探针配置不当手册，startup probe 访问另一个端口。另外，手册能解释链接器 R_X86_64_PC32 重定位错误吗？";
  const mixed = prepareEvidence(result(unsupported, ["RB-DEPLOY-004", "RB-NET-005", "RB-DB-001"]), books);
  assert.deepEqual([...new Set(mixed.map((entry) => entry.documentId))], ["RB-DEPLOY-004"]);
  const single = "一个编排实例的业务端口正常，但 startup probe 用另一个端口且报 connection refused。在放宽启动探针期限前先核对什么？";
  assert.ok(prepareEvidence(result(single, ["RB-DEPLOY-004", "RB-DB-001"]), books).every((entry) => entry.documentId === "RB-DEPLOY-004"));
  const unrelatedTopic = "PostgreSQL副本读到旧值，同时想分析CUDA张量保留；请分别说明现有资料能支持哪部分。";
  assert.ok(prepareEvidence(result(unrelatedTopic, ["RB-DB-006", "RB-DB-002"]), books).every((entry) => entry.documentId === "RB-DB-006"));
});

test("collection and operation conditions cannot support causes; insufficient clarification stays neutral", async () => {
  const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
  const hits = createKeywordSearch(books)({ query: "Redis ETIMEDOUT", limit: 3 });
  const result = hybridSearchResultSchema.parse({ mode: "hybrid", query: hits.query, status: "matched",
    message: "fixture", k: 60, candidates: 10, branchCounts: { keyword: 3, vector: 0 },
    results: hits.results.map((hit, i) => ({ ...hit, score: 1 / (61 + i), ranks: { keyword: i + 1 } })) });
  const evidence = prepareEvidence(result, books);
  const condition = evidence.find((entry) => entry.headingPath[1] === "处理建议与操作条件")!;
  const collection = evidence.find((entry) => entry.headingPath[1] === "需要收集的信息")!;
  const step = evidence.find((entry) => entry.headingPath[1] === "排查步骤")!;
  const valid = { status: "suggestions", summary: "用户报告 Redis 超时。", candidateCauses: [],
    checks: [{ text: "核对超时错误类型。", citations: [step.id] }],
    conditions: [{ text: "调整前请值班人员核对条件。", citations: [condition.id] }], missingInformation: [] };
  for (const source of [collection, condition]) {
    assert.throws(() => validateAdvice({ ...valid,
      candidateCauses: [{ text: "CPU 或内存异常可能导致超时。", citations: [source.id] }] }, evidence), /troubleshooting-step/);
    assert.throws(() => validateAdvice({ ...valid,
      candidateCauses: [{ text: "存在待确认异常。", citations: [step.id, source.id] }] }, evidence), /troubleshooting-step/);
  }
  assert.equal(validateAdvice(valid, evidence).candidateCauses.length, 0);
  const filtered = await generateAdvice(hits.query, evidence, async () => ({ ...valid, candidateCauses: [
    { text: "CPU 或内存异常可能导致超时。", citations: [collection.id] },
    { text: "需要区分连接路径或处理延迟。", citations: [step.id] },
  ] }));
  assert.equal(filtered.candidateCauses.length, 1);
  assert.deepEqual(filtered.candidateCauses[0].citations, [step.id]);
  await assert.rejects(generateAdvice(hits.query, evidence, async () => ({ ...valid,
    candidateCauses: [{ text: "未知来源。", citations: ["E999"] }] })), /reference/);
  const insufficient = await generateAdvice("服务出问题", evidence, async () => ({ status: "insufficient_evidence",
    summary: "用户报告服务异常。", candidateCauses: [], checks: [], conditions: [],
    missingInformation: ["具体错误是什么？"] }));
  assert.equal(insufficient.missingInformation.length, 1);
  assert.doesNotMatch(insufficient.missingInformation.join(""), /支付|Redis|PostgreSQL/);
  assert.match(insufficient.missingInformation.join(""), /错误/);
  for (const key of ["candidateCauses", "checks", "conditions"] as const) {
    await assert.rejects(generateAdvice("只有一次不明确异常", evidence, async () => ({ status: "insufficient_evidence",
      summary: "资料不足", candidateCauses: [], checks: [], conditions: [], missingInformation: ["具体异常是什么？"],
      [key]: [{ text: "先重启。", citations: [step.id] }] })), /must not include/);
  }
  assert.match(adviceMessages("fixture", [])[0].content, /ask at most three neutral questions/);
});

test("topic routing excludes shared-service distractors and expands missing diagnostic steps from snapshot", async () => {
  const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
  const fixture = (query: string) => hybridSearchResultSchema.parse({ mode: "hybrid", query,
    status: "no_results", message: "fixture", k: 60, candidates: 10,
    branchCounts: { keyword: 0, vector: 0 }, results: [] });
  for (const [query, documentId, step] of [
    ["Redis 日志出现 ETIMEDOUT，如何收集信息？", "RB-REDIS-001", "REDIS-01"],
    ["网关504需要区分建立连接、响应头和读内容超时", "RB-NET-004", "PROXY-01"],
    ["缓存不存在的商品，避免刚创建的商品一直读不到", "RB-REDIS-006", "MISS-03"],
    ["Redis调整淘汰策略后如何验证恢复", "RB-REDIS-004", "EVICT-03"],
    ["Kafka消费者心跳正常却反复重平衡，批处理很慢", "RB-MQ-002", "REBAL-01"],
  ]) {
    const evidence = prepareEvidence(fixture(query), books);
    assert.ok(evidence.length);
    assert.ok(evidence.every((entry) => entry.documentId === documentId), query);
    assert.ok(evidence.some((entry) => entry.stepId === step));
    assert.ok(evidence.some((entry) => entry.purpose === "conditions"));
    assert.ok(evidence.some((entry) => entry.headingPath[1] === "恢复验证"));
    assert.throws(() => validateAdvice({ status: "suggestions", summary: "fixture", candidateCauses: [],
      checks: [{ text: "fixture", citations: [evidence[0].id] }], conditions: [], missingInformation: [] }, evidence), /conditions/);
  }
  const multi = prepareEvidence(fixture("应用堆稳定但RSS涨，随后容器OOMKilled，检查堆外来源与终止证据"), books);
  assert.deepEqual(new Set(multi.map((entry) => entry.documentId)), new Set(["RB-APP-002", "RB-HOST-002"]));
  assert.ok(multi.length <= 12);
  const implicit = prepareEvidence(fixture("Redis连接故障时数据库回源量上升，连接长期被事务占用，核对时序与占用证据"), books);
  assert.ok(implicit.some((entry) => entry.documentId === "RB-DB-001"));
  assert.match(adviceMessages("fixture", [])[0].content, /ask only for information not already supplied/);
});
