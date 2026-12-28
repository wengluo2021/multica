// @vitest-environment node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectDatabase } from "./database.ts";
import { saveDraft } from "./drafts.ts";
import { migrateDatabase } from "./migrations.ts";
import { createLocalTicketAdapter, TicketRejected, type TicketAdapter } from "./ticket-adapter.ts";
import { createTicketService } from "./tickets.ts";

test("local ticket flow creates once, queries after reconnect and reconciles a lost response", {
  skip: process.env.INCIDENT_COPILOT_TEST_DATABASE !== "1",
}, async () => {
  const client = await connectDatabase();
  const workspaceId = randomUUID(), actorId = randomUUID();
  const content = { title: "Reviewed incident", description: "Evidence checked", priority: "high" as const, source: null };
  const approval = { approvedVersion: 1, confirmed: true as const };
  const adapter = createLocalTicketAdapter();
  let calls = 0;
  const counted: TicketAdapter = { ...adapter, create: async (...args) => { calls++; return adapter.create(...args); } };
  try {
    await migrateDatabase(client, fileURLToPath(new URL("../migrations/", import.meta.url)));
    const scope = { workspaceId, issueId: randomUUID() };
    await saveDraft(client, scope, { expectedVersion: 0, content }, actorId);
    const service = createTicketService(counted);
    // Deliberately overlap only business duplicate submission requests.
    const results = await Promise.all([service.submit(scope, approval, actorId), service.submit(scope, approval, actorId)]);
    assert.equal(calls, 1);
    const success = results.find((result) => result.status !== "conflict" && result.operation.state === "submitted");
    assert.ok(success && success.status !== "conflict");
    const id = success.operation.externalId;
    assert.match(id!, /^LOCAL-/);
    const read = await createTicketService().read(scope);
    assert.equal(read?.externalId, id);
    assert.equal(read?.providerStatus, "open");
    const repeated = await service.submit(scope, approval, actorId);
    assert.ok(repeated.status === "existing");
    assert.equal(repeated.operation.externalId, id);
    assert.equal(calls, 1);
    assert.equal(await adapter.get({ ...scope, issueId: randomUUID() }, success.operation.id, id!, AbortSignal.timeout(3000)), null);
    await client.query("UPDATE incident_local_ticket SET status='closed' WHERE workspace_id=$1 AND issue_id=$2", [workspaceId, scope.issueId]);
    assert.equal((await service.read(scope))?.providerStatus, "closed");

    const lostScope = { workspaceId, issueId: randomUUID() };
    await saveDraft(client, lostScope, { expectedVersion: 0, content }, actorId);
    let lostCalls = 0;
    const lost = createTicketService({ ...adapter, create: async (...args) => {
      lostCalls++; await adapter.create(...args); throw new Error("response lost after creation");
    } });
    const uncertain = await lost.submit(lostScope, approval, actorId);
    assert.ok(uncertain.status === "recorded");
    assert.equal(uncertain.operation.state, "needs_reconcile");
    assert.equal(uncertain.operation.externalId, null);
    assert.equal((await createTicketService().read(lostScope))?.state, "submitted");
    assert.equal((await lost.submit(lostScope, approval, actorId)).status, "existing");
    assert.equal(lostCalls, 1);

    for (const rejected of [false, true]) {
      const other = { workspaceId, issueId: randomUUID() };
      await saveDraft(client, other, { expectedVersion: 0, content }, actorId);
      let attempts = 0;
      const failing = createTicketService({ ...adapter, create: async () => {
        attempts++;
        if (rejected) throw new TicketRejected("definitive rejection");
        throw new DOMException("Timed out", "TimeoutError");
      } });
      const result = await failing.submit(other, approval, actorId);
      assert.ok(result.status === "recorded");
      assert.equal(result.operation.state, rejected ? "failed" : "needs_reconcile");
      const status = await failing.read(other);
      assert.equal(status?.state, result.operation.state);
      if (!rejected) assert.equal(status?.providerStatus, "not_found");
      await failing.submit(other, approval, actorId);
      assert.equal(attempts, 1);
    }
    const unavailable = createTicketService({ ...adapter, get: async () => { throw new Error("private failure"); } });
    assert.equal((await unavailable.read(scope))?.state, "submitted");
    assert.equal((await unavailable.read(scope))?.providerStatus, "unavailable");
    const rows = await client.query("SELECT external_id FROM incident_local_ticket WHERE workspace_id=$1", [workspaceId]);
    assert.equal(rows.rowCount, 2);
  } finally {
    await client.query("DELETE FROM incident_local_ticket WHERE workspace_id=$1", [workspaceId]);
    await client.query("DELETE FROM incident_ticket_operation WHERE workspace_id=$1", [workspaceId]);
    await client.query("DELETE FROM incident_draft_revision WHERE workspace_id=$1", [workspaceId]);
    await client.end();
  }
});
