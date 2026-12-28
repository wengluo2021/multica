// @vitest-environment node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { z } from "zod";
import { loadRunbooks, chunkRunbook } from "./runbooks.ts";
import { checkBoundary } from "./evaluate-boundary.ts";

const schema = z.object({ version: z.literal("generation-boundary-v1"), purpose: z.string().min(1),
  cases: z.array(z.object({ id: z.string().regex(/^b\d{2}$/),
    category: z.enum(["underspecified", "out_of_corpus", "unrelated", "supported_control", "mixed_scope", "multi_source_control"]),
    query: z.string().trim().min(2).max(500), expectedStatus: z.enum(["suggestions", "insufficient_evidence"]),
    requiredDocuments: z.array(z.string()), relevantChunks: z.array(z.string()).max(5),
    rationale: z.string().min(1), clarification: z.enum(["ask_missing_only", "state_scope_gap", "no_incident_questions", "answer_supported_part"]),
    review: z.array(z.string().min(1)).min(3) }).strict()).length(24) }).strict();

test("boundary acceptance fixtures are unique, source-grounded and include false-refusal controls without inference", async () => {
  const suite = schema.parse(JSON.parse(await readFile(new URL("../../evals/generation-boundary.v1.json", import.meta.url), "utf8")));
  const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
  const chunks = new Map(books.flatMap((book) => chunkRunbook(book)).map((chunk) => [chunk.chunkId, chunk]));
  assert.equal(new Set(suite.cases.map((entry) => entry.query)).size, 24);
  const oldQueries = new Set<string>();
  for (const name of ["generation-cases.json", "generation-cases.v2.json", "retrieval-cases.v1.json", "retrieval-cases.v2.json"]) {
    const previous = JSON.parse(await readFile(new URL(`../../evals/${name}`, import.meta.url), "utf8"));
    for (const entry of previous.cases) oldQueries.add(entry.query);
  }
  for (const [index, fixture] of suite.cases.entries()) {
    assert.equal(fixture.id, `b${String(index + 1).padStart(2, "0")}`);
    assert.ok(!oldQueries.has(fixture.query));
    const supported = fixture.expectedStatus === "suggestions";
    assert.equal(fixture.relevantChunks.length > 0, supported);
    assert.equal(fixture.requiredDocuments.length > 0, supported);
    assert.equal(fixture.clarification === "answer_supported_part", supported);
    assert.equal(new Set(fixture.relevantChunks).size, fixture.relevantChunks.length);
    const docs = new Set<string>();
    for (const id of fixture.relevantChunks) {
      const chunk = chunks.get(id);
      assert.ok(chunk, `${fixture.id}: missing source ${id}`);
      assert.ok(chunk.headingPath.length > 1 && chunk.headingPath[1] !== "关联资料");
      docs.add(chunk.documentId);
    }
    assert.deepEqual(docs, new Set(fixture.requiredDocuments));
    if (fixture.category === "multi_source_control") assert.equal(docs.size, 2);
  }
  for (const [category, count] of Object.entries({ underspecified: 6, out_of_corpus: 4, unrelated: 4,
    supported_control: 6, mixed_scope: 2, multi_source_control: 2 })) {
    assert.equal(suite.cases.filter((entry) => entry.category === category).length, count);
  }
});

test("boundary checks flag incident templates for everyday requests independently of status", async () => {
  const suite = JSON.parse(await readFile(new URL("../../evals/generation-boundary.v1.json", import.meta.url), "utf8"));
  const fixture = suite.cases.find((entry: { id: string }) => entry.id === "b11");
  const result = { query: fixture.query, advice: { status: "insufficient_evidence", summary: "资料不支持。",
    candidateCauses: [], checks: [], conditions: [], missingInformation: ["请提供服务名称和错误日志。"] },
    evidence: [], model: "fixture", promptVersion: "incident-advice-v5", citationValidation: "references_only" };
  assert.equal(checkBoundary(fixture, result).noIncidentTemplate, false);
  result.advice.missingInformation = ["现有排障资料不包含园艺主题。"];
  assert.equal(checkBoundary(fixture, result).noIncidentTemplate, true);
});
