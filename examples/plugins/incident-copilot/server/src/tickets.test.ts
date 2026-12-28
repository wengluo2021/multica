// @vitest-environment node
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { submitTicketInputSchema, ticketResponseSchema } from "../../shared/ticket.ts";
import { connectDatabase } from "./database.ts";
import { saveDraft } from "./drafts.ts";
import { createHandler } from "./handler.ts";
import { migrateDatabase } from "./migrations.ts";
import { createKeywordSearch } from "./search-runbooks.ts";
import { approveTicket, claimTicketOperation, finishTicketOperation, readTicketOperation, createTicketService } from "./tickets.ts";

const content = { title: "Incident review", description: "Human-reviewed evidence", priority: "high" as const, source: null };

test("ticket contract requires explicit approval and rejects client-controlled scope and outcomes", () => {
  for (const input of [{ approvedVersion: 1 }, { approvedVersion: 1, confirmed: false },
    { approvedVersion: 0, confirmed: true }, { approvedVersion: 1.5, confirmed: true },
    { approvedVersion: 1, confirmed: true, externalId: "invented" },
    { approvedVersion: 1, confirmed: true, workspaceId: randomUUID() }]) {
    assert.equal(submitTicketInputSchema.safeParse(input).success, false);
  }
  assert.equal(submitTicketInputSchema.safeParse({ approvedVersion: 1, confirmed: true }).success, true);
});

test("ticket ledger freezes approval, serializes contenders, persists results and never reclaims uncertain work", {
  skip: process.env.INCIDENT_COPILOT_TEST_DATABASE !== "1",
}, async () => {
  const client = await connectDatabase();
  const workspaceId = randomUUID(), actorId = randomUUID();
  const scope = { workspaceId, issueId: randomUUID() };
  const approval = { approvedVersion: 1, confirmed: true as const };
  let second: Awaited<ReturnType<typeof connectDatabase>> | undefined;
  try {
    await migrateDatabase(client, fileURLToPath(new URL("../migrations/", import.meta.url)));
    assert.equal(await readTicketOperation(client, scope), null);
    assert.deepEqual(await approveTicket(client, scope, approval, actorId), { status: "conflict", currentVersion: null });
    await saveDraft(client, scope, { expectedVersion: 0, content }, actorId);
    assert.deepEqual(await approveTicket(client, scope, { ...approval, approvedVersion: 2 }, actorId),
      { status: "conflict", currentVersion: 1 });
    second = await connectDatabase();
    // Deliberate two-connection overlap is confined to concurrency correctness tests.
    const approvals = await Promise.all([
      approveTicket(client, scope, approval, actorId), approveTicket(second, scope, approval, randomUUID()),
    ]);
    assert.deepEqual(approvals.map((result) => result.status).sort(), ["existing", "recorded"]);
    const recorded = approvals.find((result) => result.status === "recorded");
    assert.ok(recorded && recorded.status === "recorded");
    const operation = recorded.operation;
    assert.equal(operation.state, "approved");
    assert.equal(operation.externalId, null);
    await saveDraft(client, scope, { expectedVersion: 1, content: { ...content, title: "Later changes" } }, actorId);
    assert.deepEqual((await createTicketService().read(scope))?.snapshot.content, content);
    const duplicate = await approveTicket(client, scope, { ...approval, approvedVersion: 2 }, actorId);
    assert.equal(duplicate.status, "existing");
    assert.equal(await readTicketOperation(client, { ...scope, workspaceId: randomUUID() }), null);
    assert.equal(await readTicketOperation(client, { ...scope, issueId: randomUUID() }), null);
    assert.equal(await claimTicketOperation(client, { ...scope, issueId: randomUUID() }, operation.id), null);
    assert.equal(await finishTicketOperation(client, scope, operation.id, { state: "submitted", externalId: "DEMO-1" }), null);
    const claims = await Promise.all([
      claimTicketOperation(client, scope, operation.id), claimTicketOperation(second, scope, operation.id),
    ]);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal((await finishTicketOperation(client, scope, operation.id,
      { state: "submitted", externalId: "DEMO-1" }))?.externalId, "DEMO-1");
    assert.equal(await finishTicketOperation(client, scope, operation.id, { state: "failed" }), null);
    assert.equal((await createTicketService().read(scope))?.externalId, "DEMO-1");
    assert.equal(await claimTicketOperation(client, scope, operation.id), null);

    for (const outcome of ["expired", "needs_reconcile", "failed"] as const) {
      const other = { workspaceId, issueId: randomUUID() };
      await saveDraft(client, other, { expectedVersion: 0, content }, actorId);
      const result = await approveTicket(client, other, approval, actorId);
      assert.ok(result.status === "recorded");
      await claimTicketOperation(client, other, result.operation.id);
      if (outcome === "expired") {
        await client.query(`UPDATE incident_ticket_operation SET started_at=clock_timestamp()-interval '3 minutes'
          WHERE workspace_id=$1 AND issue_id=$2`, [workspaceId, other.issueId]);
      } else {
        await finishTicketOperation(client, other, result.operation.id, { state: outcome });
      }
      const persisted = await createTicketService().read(other);
      assert.equal(persisted?.state, outcome === "expired" ? "needs_reconcile" : outcome);
      assert.equal(await claimTicketOperation(client, other, result.operation.id), null);
      assert.equal((await approveTicket(client, other, approval, actorId)).status, "existing");
    }
    // Approval racing a save must either freeze v1 first or reject the now-stale approval.
    const racing = { workspaceId, issueId: randomUUID() };
    await saveDraft(client, racing, { expectedVersion: 0, content }, actorId);
    const [approved] = await Promise.all([
      approveTicket(client, racing, approval, actorId),
      saveDraft(second, racing, { expectedVersion: 1, content: { ...content, title: "Revision two" } }, actorId),
    ]);
    if (approved.status === "recorded") assert.equal(approved.operation.snapshot.version, 1);
    else assert.deepEqual(approved, { status: "conflict", currentVersion: 2 });
    // A failed insert must release the transaction and leave no partial operation.
    await client.query(`CREATE FUNCTION pg_temp.reject_ticket_fixture() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'fixture rejection'; END $$`);
    await client.query(`CREATE TRIGGER reject_ticket_fixture BEFORE INSERT ON incident_ticket_operation
      FOR EACH ROW WHEN (NEW.workspace_id = '${workspaceId}'::uuid)
      EXECUTE FUNCTION pg_temp.reject_ticket_fixture()`);
    const rollback = { workspaceId, issueId: randomUUID() };
    try {
      await saveDraft(client, rollback, { expectedVersion: 0, content }, actorId);
      await assert.rejects(approveTicket(client, rollback, approval, actorId));
      assert.equal(await readTicketOperation(client, rollback), null);
    } finally { await client.query("DROP TRIGGER reject_ticket_fixture ON incident_ticket_operation"); }
    assert.equal((await approveTicket(client, rollback, approval, actorId)).status, "recorded");
  } finally {
    await second?.end();
    await client.query("DELETE FROM incident_ticket_operation WHERE workspace_id=$1", [workspaceId]);
    await client.query("DELETE FROM incident_draft_revision WHERE workspace_id=$1", [workspaceId]);
    await client.end();
  }
});

test("ticket Hooks bind human actor and host scope, preserve ledger failures and forbid client outcomes", async (t) => {
  const workspaceId = randomUUID(), issueId = randomUUID(), actorId = randomUUID();
  const secret = `whsec_${"ef".repeat(32)}`;
  const operation = { id: randomUUID(), provider: "local_demo" as const, state: "approved" as const,
    snapshot: { version: 1, content, updatedBy: actorId, updatedAt: new Date().toISOString() },
    approvedBy: actorId, externalId: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  let calls = 0, fail = false;
  const server = createServer(createHandler(secret, { workspaceId, search: createKeywordSearch([]), tickets: {
    submit: async (scope, input, actor) => {
      calls++; assert.deepEqual(scope, { workspaceId, issueId }); assert.equal(actor, actorId);
      if (fail) throw new Error("private database detail");
      return input.approvedVersion === 1 ? { status: "recorded", operation } : { status: "conflict", currentVersion: 1 };
    },
    read: async (scope) => {
      calls++; assert.deepEqual(scope, { workspaceId, issueId });
      if (fail) throw new Error("private database detail");
      return operation;
    },
  } }));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  let sequence = 0;
  const post = async (hook: string, input: unknown, overrides = {}) => {
    const body = JSON.stringify({ version: 1, invocation_id: String(sequence++), hook_key: hook, trigger: "ui",
      workspace_id: workspaceId, issue_id: issueId, actor: { type: "member", id: actorId }, input, ...overrides });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", Buffer.from(secret.slice(6), "hex")).update(`${timestamp}.${body}`).digest("hex");
    return fetch(`http://127.0.0.1:${address.port}/hooks/incident`, { method: "POST", body,
      headers: { "x-multica-timestamp": timestamp, "x-multica-signature": `v1=${signature}` } });
  };
  const approval = { approvedVersion: 1, confirmed: true };
  assert.equal((await post("submit_ticket", approval, { workspace_id: randomUUID() })).status, 403);
  assert.equal((await post("submit_ticket", approval, { actor: { type: "agent", id: actorId } })).status, 400);
  assert.equal((await post("submit_ticket", approval, { trigger: "agent" })).status, 400);
  assert.equal((await post("submit_ticket", { approvedVersion: 1 })).status, 400);
  assert.equal((await post("get_ticket_status", { externalId: "other-ticket" })).status, 400);
  assert.equal(calls, 0);
  const result = ticketResponseSchema.parse(await (await post("submit_ticket", approval)).json());
  assert.deepEqual(result.result, { status: "recorded", operation });
  assert.equal((await (await post("submit_ticket", { ...approval, approvedVersion: 2 })).json()).result.status, "conflict");
  assert.deepEqual((await (await post("get_ticket_status", {})).json()).result, { status: "current", operation });
  fail = true;
  for (const hook of ["submit_ticket", "get_ticket_status"]) {
    const response = await post(hook, hook === "submit_ticket" ? approval : {});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { workspaceId, issueId, result: { status: "unavailable" } });
  }
});
