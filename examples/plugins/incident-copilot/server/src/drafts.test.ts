// @vitest-environment node
import assert from "node:assert/strict";
import { randomUUID, createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { saveDraftInputSchema, readDraftInputSchema } from "../../shared/draft.ts";
import { connectDatabase } from "./database.ts";
import { migrateDatabase } from "./migrations.ts";
import { readDraft, saveDraft, createDraftService } from "./drafts.ts";
import { createHandler } from "./handler.ts";
import { createKeywordSearch } from "./search-runbooks.ts";

const content = { title: "故障排查", description: "待人工核对的排查记录", priority: "medium" as const, source: null };

test("draft boundaries reject invalid versions, scope overrides and incomplete snapshots", () => {
  for (const expectedVersion of [-1, 0.5, 2_147_483_647, "0"]) {
    assert.equal(saveDraftInputSchema.safeParse({ expectedVersion, content }).success, false);
  }
  assert.equal(saveDraftInputSchema.safeParse({ expectedVersion: 0, content, issueId: randomUUID() }).success, false);
  assert.equal(saveDraftInputSchema.safeParse({ expectedVersion: 0, content: { ...content, source: {} } }).success, false);
  assert.equal(saveDraftInputSchema.safeParse({ expectedVersion: 0, content: { ...content, title: " " } }).success, false);
  assert.equal(readDraftInputSchema.safeParse({ workspaceId: randomUUID() }).success, false);
});

test("immutable drafts survive reconnect, reject stale saves, isolate scopes and serialize first writers", {
  skip: process.env.INCIDENT_COPILOT_TEST_DATABASE !== "1",
}, async () => {
  const client = await connectDatabase();
  const workspaceId = randomUUID();
  const scope = { workspaceId, issueId: randomUUID() };
  const actorId = randomUUID();
  let second: Awaited<ReturnType<typeof connectDatabase>> | undefined;
  try {
    await migrateDatabase(client, fileURLToPath(new URL("../migrations/", import.meta.url)));
    assert.equal(await readDraft(client, scope), null);
    const missing = await saveDraft(client, scope, { expectedVersion: 1, content }, actorId);
    assert.deepEqual(missing, { status: "conflict", current: null });
    const first = await saveDraft(client, scope, { expectedVersion: 0, content }, actorId);
    assert.equal(first.status, "saved");
    if (first.status !== "saved") throw new Error("Expected saved draft");
    assert.equal(first.draft.version, 1);
    assert.equal(first.draft.updatedBy, actorId);
    const stale = await saveDraft(client, scope, { expectedVersion: 0, content: { ...content, title: "过期覆盖" } }, actorId);
    assert.deepEqual(stale, { status: "conflict", current: first.draft });
    const updated = await saveDraft(client, scope, { expectedVersion: 1, content: { ...content, title: "第二版" } }, actorId);
    assert.equal(updated.status, "saved");
    second = await connectDatabase();
    assert.equal((await readDraft(second, scope))?.version, 2);
    assert.deepEqual(await readDraft(second, scope, 1), first.draft);
    assert.equal(await readDraft(second, scope, 3), null);
    assert.equal(await readDraft(second, { ...scope, workspaceId: randomUUID() }), null);
    assert.equal(await readDraft(second, { ...scope, issueId: randomUUID() }), null);
    await assert.rejects(saveDraft(client, scope, { expectedVersion: 2,
      content: { ...content, description: "invalid\u0000text" } }, actorId));
    assert.equal((await readDraft(client, scope))?.version, 2);
    await assert.rejects(saveDraft(client, scope, { expectedVersion: 2,
      content: { ...content, description: "x".repeat(10_001) } }, actorId));
    // Intentionally overlap only these two database writes to exercise a real conflict.
    const fresh = { workspaceId, issueId: randomUUID() };
    const outcomes = await Promise.all([
      saveDraft(client, fresh, { expectedVersion: 0, content }, actorId),
      saveDraft(second, fresh, { expectedVersion: 0, content: { ...content, title: "另一位编辑" } }, actorId),
    ]);
    assert.deepEqual(outcomes.map((entry) => entry.status).sort(), ["conflict", "saved"]);
    assert.equal((await readDraft(client, fresh))?.version, 1);
    const service = createDraftService();
    assert.equal((await service.read(scope))?.version, 2);
    const source = { query: "服务异常", advice: { status: "insufficient_evidence" as const,
      summary: "缺少具体信息。", candidateCauses: [], checks: [], conditions: [], missingInformation: ["请补充日志。"] },
    evidence: [], model: "fixture-model", promptVersion: "incident-advice-v3" as const,
    citationValidation: "references_only" as const };
    await saveDraft(client, scope, { expectedVersion: 2, content: { ...content, source } }, actorId);
    assert.deepEqual((await service.read(scope))?.content.source, source);
    assert.equal((await readDraft(client, scope, 2))?.content.source, null);
  } finally {
    await second?.end();
    await client.query("DELETE FROM incident_draft_revision WHERE workspace_id=$1", [workspaceId]);
    await client.end();
  }
});

test("draft Hook preserves signed scope and conflict output through the host bridge", async (t) => {
  const workspaceId = randomUUID(), issueId = randomUUID(), actorId = randomUUID();
  const secret = `whsec_${"cd".repeat(32)}`;
  let calls = 0;
  let fail = false;
  const draft = { version: 1, content, updatedBy: actorId, updatedAt: new Date().toISOString() };
  const server = createServer(createHandler(secret, { workspaceId, search: createKeywordSearch([]), drafts: {
    read: async (scope, version) => {
      calls++; assert.deepEqual(scope, { workspaceId, issueId }); assert.equal(version, 1);
      if (fail) throw new Error("private database detail");
      return draft;
    },
    save: async (scope, input, actor) => {
      calls++; assert.deepEqual(scope, { workspaceId, issueId }); assert.equal(actor, actorId);
      if (fail) throw new Error("private database detail");
      return input.expectedVersion === 0 ? { status: "saved", draft } : { status: "conflict", current: draft };
    },
  } }));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  let sequence = 0;
  const post = async (hook: string, input: unknown, workspace = workspaceId) => {
    const body = JSON.stringify({ version: 1, invocation_id: String(sequence++), hook_key: hook,
      trigger: "ui", workspace_id: workspace, issue_id: issueId, actor: { type: "member", id: actorId }, input });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", Buffer.from(secret.slice(6), "hex")).update(`${timestamp}.${body}`).digest("hex");
    return fetch(`http://127.0.0.1:${address.port}/hooks/incident`, { method: "POST", body,
      headers: { "x-multica-timestamp": timestamp, "x-multica-signature": `v1=${signature}` } });
  };
  assert.equal((await post("save_draft", { expectedVersion: 0, content }, randomUUID())).status, 403);
  assert.equal((await post("save_draft", { expectedVersion: 0, content, issueId: randomUUID() })).status, 400);
  assert.equal(calls, 0);
  assert.equal((await (await post("save_draft", { expectedVersion: 0, content })).json()).result.status, "saved");
  const conflict = await post("save_draft", { expectedVersion: 1, content });
  assert.equal(conflict.status, 200);
  assert.deepEqual((await conflict.json()).result, { status: "conflict", current: draft });
  assert.deepEqual((await (await post("get_incident", { version: 1 })).json()).draft, draft);
  fail = true;
  const failed = await post("save_draft", { expectedVersion: 1, content });
  assert.equal(failed.status, 200);
  assert.deepEqual((await failed.json()).result, { status: "unavailable" });
  const failedRead = await (await post("get_incident", { version: 1 })).json();
  assert.equal(failedRead.failure, "drafts_unavailable");
  assert.doesNotMatch(JSON.stringify(failedRead), /private database/);
});
