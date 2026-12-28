// @vitest-environment node
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createHandler } from "./handler.ts";
import { createKeywordSearch } from "./search-runbooks.ts";
import { parseRunbook } from "./runbooks.ts";
import { RetrievalBusy, RetrievalUnavailable } from "./retrieval-service.ts";
import { GenerationFailure } from "./generation-error.ts";
import { InvalidAdvice } from "./advice.ts";

const secret = `whsec_${"ab".repeat(32)}`;
const workspaceId = "11111111-1111-4111-8111-111111111111";
const issueId = "22222222-2222-4222-8222-222222222222";
const actorId = "33333333-3333-4333-8333-333333333333";
const invocation = {
  version: 1,
  hook_key: "get_incident",
  trigger: "ui",
  workspace_id: workspaceId,
  issue_id: issueId,
  actor: { type: "member", id: actorId },
  input: {},
};

function sign(body: string, timestamp = String(Math.floor(Date.now() / 1000))) {
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "hex"))
    .update(`${timestamp}.${body}`).digest("hex");
  return { "x-multica-timestamp": timestamp, "x-multica-signature": `v1=${signature}` };
}

test("Hook HTTP contract and scope validation", async (t) => {
  const book = parseRunbook(`---
id: RB-TEST-001
title: Redis 连接
service: redis
tags: [redis, timeout]
updated: 2026-12-25
---
# Redis 连接
## 排查步骤
### TEST-01：检查连接
Redis timeout 时检查连接日志。
`, "runbooks/test.md");
  let modelCalls = 0;
  const keyword = createKeywordSearch([book]);
  const server = createServer(createHandler(secret, { workspaceId, search: keyword, modelSearch: async (input) => {
    modelCalls++;
    if (input.query === "busy") throw new RetrievalBusy();
    if (input.query === "unavailable") throw new RetrievalUnavailable();
    if (input.query === "failure") throw new Error("private configuration");
    const hit = keyword({ query: "redis timeout" }).results[0];
    return input.mode === "vector" ? { mode: "vector", status: "matched", query: input.query,
      message: "Candidate only", results: [{ ...hit, score: 0.5, distance: 0.5 }] }
      : { mode: "hybrid", status: "matched", query: input.query, message: "Candidate only", k: 60,
        candidates: 10, branchCounts: { keyword: 1, vector: 1 },
        results: [{ ...hit, score: 2 / 61, ranks: { keyword: 1, vector: 1 } }] };
  }, advise: async ({ query }) => {
    if (query === "timeout") throw new GenerationFailure("timeout");
    if (query === "rate limit") throw new GenerationFailure("rate_limited");
    if (query === "invalid") throw new InvalidAdvice("private model content");
    throw new RetrievalUnavailable();
  } }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const post = (body: string, headers: Record<string, string> = sign(body)) => fetch(`${base}/hooks/incident`, {
    method: "POST", headers, body,
  });

  await t.test("health reports scaffold status", async () => {
    const response = await fetch(`${base}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok", stage: "scaffold" });
  });
  await t.test("signed invocation uses host scope and rejects replay", async () => {
    const body = JSON.stringify(invocation);
    const headers = sign(body);
    const response = await post(body, headers);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      stage: "scaffold", workspaceId, issueId,
      capabilities: { retrieval: false, generation: false, drafts: false, tickets: false },
    });
    assert.equal((await post(body, headers)).status, 401);
  });
  await t.test("unsigned requests are rejected", async () => {
    assert.equal((await post(JSON.stringify(invocation), {})).status, 401);
  });
  await t.test("signed malformed JSON is rejected without crashing", async () => {
    assert.equal((await post("{")).status, 400);
    assert.equal((await fetch(`${base}/health`)).status, 200);
  });
  await t.test("missing host issue scope is rejected", async () => {
    assert.equal((await post(JSON.stringify({ ...invocation, issue_id: undefined }))).status, 400);
  });
  await t.test("undeclared trigger is rejected", async () => {
    assert.equal((await post(JSON.stringify({ ...invocation, trigger: "agent" }))).status, 400);
  });
  await t.test("oversized request is rejected", async () => {
    assert.equal((await post("x".repeat(65537))).status, 413);
  });
  const searchInvocation = { ...invocation, hook_key: "search_runbook", input: { query: "redis timeout" } };
  await t.test("search Hook returns bounded source fragments", async () => {
    const response = await post(JSON.stringify(searchInvocation));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.mode, "keyword");
    assert.equal(result.results[0].documentId, "RB-TEST-001");
    assert.equal(result.results[0].stepId, "TEST-01");
  });
  await t.test("other workspace cannot search the demonstration corpus", async () => {
    assert.equal((await post(JSON.stringify({ ...searchInvocation,
      workspace_id: "55555555-5555-4555-8555-555555555555" }))).status, 403);
  });
  await t.test("search input rejects missing query and client scope override", async () => {
    assert.equal((await post(JSON.stringify({ ...searchInvocation, input: {} }))).status, 400);
    assert.equal((await post(JSON.stringify({ ...searchInvocation,
      input: { query: "redis", workspace_id: workspaceId } }))).status, 400);
  });
  await t.test("vector and hybrid results preserve host scope", async () => {
    for (const mode of ["vector", "hybrid"]) {
      const response = await post(JSON.stringify({ ...searchInvocation, input: { query: "redis timeout", mode } }));
      assert.equal(response.status, 200);
      const output = await response.json();
      assert.equal(output.workspaceId, workspaceId);
      assert.equal(output.issueId, issueId);
      assert.equal(output.result.mode, mode);
      assert.equal(output.result.results[0].stepId, "TEST-01");
    }
  });
  await t.test("invalid mode and foreign workspace never invoke model", async () => {
    const before = modelCalls;
    assert.equal((await post(JSON.stringify({ ...searchInvocation, input: { query: "redis", mode: "unknown" } }))).status, 400);
    assert.equal((await post(JSON.stringify({ ...searchInvocation,
      workspace_id: "55555555-5555-4555-8555-555555555555", input: { query: "redis", mode: "hybrid" } }))).status, 403);
    assert.equal(modelCalls, before);
  });
  await t.test("model busy, unavailable and failures have bounded responses", async () => {
    for (const [query, expected] of [["busy", 409], ["unavailable", 503], ["failure", 500]] as const) {
      const response = await post(JSON.stringify({ ...searchInvocation, input: { query, mode: "vector" } }));
      assert.equal(response.status, expected);
      assert.ok(!(await response.text()).includes("private configuration"));
    }
  });
  await t.test("advice validates input and workspace before requiring generation configuration", async () => {
    const advice = { ...invocation, hook_key: "generate_advice", input: { query: "数据库连接超时" } };
    const missing = await post(JSON.stringify(advice));
    assert.equal(missing.status, 200);
    assert.equal((await missing.json()).failure.code, "not_configured");
    assert.equal((await post(JSON.stringify({ ...advice, workspace_id: "55555555-5555-4555-8555-555555555555" }))).status, 403);
    assert.equal((await post(JSON.stringify({ ...advice, input: { query: "数据库连接超时", workspace_id: workspaceId } }))).status, 400);
  });
  await t.test("advice failures survive the host bridge without leaking internals", async () => {
    for (const [query, code] of [["timeout", "timeout"], ["rate limit", "rate_limited"], ["invalid", "invalid_response"]]) {
      const response = await post(JSON.stringify({ ...invocation, hook_key: "generate_advice", input: { query } }));
      assert.equal(response.status, 200);
      const output = await response.json();
      assert.equal(output.failure.code, code);
      assert.equal(output.workspaceId, workspaceId);
      assert.equal(output.issueId, issueId);
      assert.equal(output.result, undefined);
      assert.ok(!JSON.stringify(output).includes("private model content"));
    }
  });
});
