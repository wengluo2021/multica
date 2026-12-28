// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Client } from "pg";
import { scoreRetrieval, runRetrievalCases, type RetrievalCase } from "./evaluate-retrieval.ts";
import { embeddingFingerprint, embeddingInputHash } from "./embed-runbooks.ts";
import { chunkRunbook, parseRunbook } from "./runbooks.ts";
import { verifyRetrievalSnapshot } from "./retrieval-snapshot.ts";
import { randomUUID } from "node:crypto";
import { connectDatabase } from "./database.ts";
import { importRunbooks } from "./import-runbooks.ts";
import { embedRunbooks } from "./embed-runbooks.ts";
import { checkRetrievalFreeze } from "./check-retrieval-freeze.ts";
import { retrievalOptions } from "./retrieval-suite.ts";

const cases: RetrievalCase[] = [
  { id: "r01", category: "test", query: "Redis timeout", kind: "answerable", relevantChunks: ["a", "b"], rationale: "test" },
  { id: "r02", category: "test", query: "unknown query", kind: "no_evidence", relevantChunks: [], rationale: "test" },
];
const ranking = (query: string) => ({ query, status: "matched", results: [{ documentId: "doc", chunkId: "a",
  score: 1, contentHash: "hash", documentHash: "hash", source: "runbooks/test.md" }] });

test("retrieval metrics count labeled fragments and exclude negative cases", () => {
  assert.deepEqual(scoreRetrieval(cases[0], ranking(cases[0].query)).metrics,
    { recallAt5: 0.5, top1Relevant: 1, hitAt5: 1, labeledChunksFound: ["a"] });
  assert.equal(scoreRetrieval(cases[1], ranking(cases[1].query)).metrics, null);
  assert.throws(() => scoreRetrieval(cases[0], ranking("wrong query")));
  const duplicate = ranking(cases[0].query);
  duplicate.results.push(duplicate.results[0]);
  assert.throws(() => scoreRetrieval(cases[0], duplicate));
});

test("version options preserve v1 positional output and reject unsupported versions", () => {
  assert.deepEqual(retrievalOptions([]), { version: "v1", output: undefined });
  assert.deepEqual(retrievalOptions(["new-run"]), { version: "v1", output: "new-run" });
  assert.deepEqual(retrievalOptions(["--version", "v2", "new-run"]), { version: "v2", output: "new-run" });
  for (const args of [["--version", "v4"], ["--unknown"], ["one", "two"]]) assert.throws(() => retrievalOptions(args));
  assert.throws(() => retrievalOptions(["output"], false));
});

test("v2 runs all 300 mocked queries serially and reports fixed cohort denominators", async () => {
  const { suite } = await checkRetrievalFreeze("v2");
  let saved = 0;
  const summary = await runRetrievalCases(suite.cases, {
    async verify() {}, async start() {}, async stop() {},
    async execute(mode, fixture) {
      const modeIndex = ["keyword", "vector", "hybrid"].indexOf(mode);
      assert.equal(saved, modeIndex * 100 + Number(fixture.id.slice(1)) - 1);
      if (fixture.id === "r001" || fixture.id === "r013" || fixture.id === "r089") throw new Error("test failure");
      return { ...ranking(fixture.query), results: fixture.relevantChunks.map((chunkId) =>
        ({ ...ranking(fixture.query).results[0], chunkId })) , status: fixture.relevantChunks.length ? "matched" : "no_results" };
    },
    async save() { saved++; },
  });
  assert.equal(saved, 300);
  for (const mode of summary) {
    assert.equal(mode.denominator, 88);
    assert.equal(mode.failures, 3);
    assert.equal(mode.macroRecallAt5, 86 / 88);
    assert.equal(mode.cohorts.regression.denominator, 12);
    assert.equal(mode.cohorts.regression.macroRecallAt5, 11 / 12);
    assert.equal(mode.cohorts.expanded.denominator, 76);
    assert.equal(mode.cohorts.expanded.macroRecallAt5, 75 / 76);
    assert.equal(mode.cohorts.special.cases, 12);
    assert.equal(mode.cohorts.special.denominator, 0);
    assert.equal(mode.cohorts.special.macroRecallAt5, null);
    assert.equal(mode.cohorts.special.failures, 1);
    assert.equal(mode.specialCases.length, 12);
    assert.equal(mode.specialCases[0].candidateCount, null);
    assert.equal(mode.specialCases[1].candidateCount, 0);
    assert.equal(mode.specialCases[0].status, null);
    assert.equal(mode.specialCases[1].status, "no_results");
  }
});

test("executor awaits each artifact, preserves errors and fixed metric denominators", async () => {
  const events: string[] = [];
  let saved = true;
  const summary = await runRetrievalCases(cases, {
    async verify(mode, phase) { events.push(`${mode}:${phase}`); },
    async start(mode) { events.push(`${mode}:start`); },
    async stop(mode) { events.push(`${mode}:stop`); },
    async execute(mode, fixture) {
      assert.ok(saved);
      saved = false;
      events.push(`${mode}:${fixture.id}`);
      if (mode === "vector" && fixture.kind === "answerable") throw new Error("private details");
      return ranking(fixture.query);
    },
    async save(mode, fixture, record) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(!JSON.stringify(record).includes("private details"));
      events.push(`${mode}:${fixture.id}:saved`);
      saved = true;
    },
  });
  assert.deepEqual(events, ["keyword", "vector", "hybrid"].flatMap((mode) =>
    [`${mode}:before`, `${mode}:start`, `${mode}:r01`, `${mode}:r01:saved`, `${mode}:r02`,
      `${mode}:r02:saved`, `${mode}:stop`, `${mode}:after`]));
  assert.equal(summary[0].macroRecallAt5, 0.5);
  assert.equal(summary[1].macroRecallAt5, 0);
  assert.equal(summary[1].denominator, 1);
  assert.equal(summary[1].failures, 1);
});

test("snapshot mismatch and artifact failures stop subsequent execution and close worker", async () => {
  for (const failure of ["verify", "save", "start"]) {
    let executions = 0;
    let stops = 0;
    await assert.rejects(runRetrievalCases(cases, {
      async verify() { if (failure === "verify") throw new Error("mismatch"); },
      async start() { if (failure === "start") throw new Error("worker failed"); },
      async stop() { stops++; },
      async execute() { executions++; return ranking(cases[0].query); },
      async save() { throw new Error("disk full"); },
    }));
    assert.equal(executions, failure === "save" ? 1 : 0);
    assert.equal(stops, failure === "verify" ? 0 : 1);
  }
});

test("snapshot checks all content, metadata, vectors and fingerprints, including nonretrieved chunks", async () => {
  const book = parseRunbook(`---
id: RB-TEST-001
title: Redis timeout
service: demo
tags: [Redis]
updated: 2026-12-27
---
# Redis timeout
Declaration.
## Symptoms
Redis timeout.
`, "runbooks/test.md");
  const documents = [{ document_id: book.documentId, source: book.source, content_hash: book.contentHash,
    raw: book.raw, metadata: { title: book.title, services: book.services, tags: book.tags, updated: book.updated } }];
  const fp = embeddingFingerprint;
  const rows = chunkRunbook(book).sort((a, b) => a.chunkId < b.chunkId ? -1 : 1).map((chunk) => {
    const { content, embeddingText, contentHash, documentHash, chunkingVersion, ...metadata } = chunk;
    return { document_id: chunk.documentId, chunk_id: chunk.chunkId, content, embedding_text: embeddingText,
      content_hash: contentHash, document_hash: documentHash, chunking_version: chunkingVersion,
      metadata: JSON.parse(JSON.stringify(metadata)),
      embedding: JSON.stringify(Array.from({ length: 512 }, (_, i) => i === 0 ? 1 : 0)),
      embedding_model: fp.model, embedding_revision: fp.revision, embedding_quantization: fp.quantization,
      embedding_processing: fp.processing, embedding_artifact_sha256: fp.artifactSha256,
      embedding_input_hash: embeddingInputHash(embeddingText) };
  });
  const client = { async query(sql: string) { return { rows: sql.includes("FROM incident_runbook_chunk") ? rows : documents }; } } as Client;
  assert.equal((await verifyRetrievalSnapshot(client, "test", [book])).chunks, rows.length);
  const original = structuredClone(rows[0]);
  for (const change of [{ content: "tampered" }, { embedding_model: "other" },
    { embedding: "null" }, { metadata: {} }]) {
    Object.assign(rows[0], change);
    await assert.rejects(verifyRetrievalSnapshot(client, "test", [book]));
    Object.assign(rows[0], original);
  }
});

test("database snapshot matches imported frozen corpus and rejects stale persisted metadata", {
  skip: process.env.INCIDENT_COPILOT_TEST_DATABASE !== "1",
}, async () => {
  const client = await connectDatabase();
  const workspace = randomUUID();
  try {
    const { books } = await checkRetrievalFreeze();
    await importRunbooks(client, workspace, "demo-runbooks", books);
    await embedRunbooks(client, workspace, "demo-runbooks",
      async () => Array.from({ length: 512 }, (_, i) => i === 0 ? 1 : 0));
    const snapshot = await verifyRetrievalSnapshot(client, workspace, books);
    assert.equal(snapshot.documents, 6);
    assert.equal(snapshot.chunks, 54);
    assert.equal((await verifyRetrievalSnapshot(client, workspace, books)).sha256, snapshot.sha256);
    await client.query("UPDATE incident_runbook_chunk SET embedding_input_hash=$2 WHERE workspace_id=$1", [workspace, "a".repeat(64)]);
    await assert.rejects(verifyRetrievalSnapshot(client, workspace, books));
  } finally {
    await client.query("DELETE FROM incident_runbook_chunk WHERE workspace_id=$1", [workspace]);
    await client.query("DELETE FROM incident_runbook WHERE workspace_id=$1", [workspace]);
    await client.end();
  }
});

test("v2 database verification handles file order and rejects incomplete corpus", {
  skip: process.env.INCIDENT_COPILOT_TEST_DATABASE !== "1",
}, async () => {
  const client = await connectDatabase();
  const workspace = randomUUID();
  try {
    const { books } = await checkRetrievalFreeze("v2");
    await importRunbooks(client, workspace, "demo-runbooks", books.slice(0, 6));
    await assert.rejects(verifyRetrievalSnapshot(client, workspace, books), /documents differ/);
    await importRunbooks(client, workspace, "demo-runbooks", books);
    await embedRunbooks(client, workspace, "demo-runbooks",
      async () => Array.from({ length: 512 }, (_, i) => i === 0 ? 1 : 0));
    const snapshot = await verifyRetrievalSnapshot(client, workspace, books);
    assert.equal(snapshot.documents, 50);
    assert.equal(snapshot.chunks, 450);
    assert.equal((await verifyRetrievalSnapshot(client, workspace, [...books].reverse())).sha256, snapshot.sha256);
  } finally {
    await client.query("DELETE FROM incident_runbook_chunk WHERE workspace_id=$1", [workspace]);
    await client.query("DELETE FROM incident_runbook WHERE workspace_id=$1", [workspace]);
    await client.end();
  }
});
