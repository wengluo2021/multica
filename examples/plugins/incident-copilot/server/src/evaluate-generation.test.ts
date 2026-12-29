// @vitest-environment node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { checkGenerationCase, generationSuiteSchema, runGenerationCases } from "./evaluate-generation.ts";
import { GenerationFailure } from "./generation-error.ts";

test("fixed generation cases are valid and runner persists each result serially", async () => {
  const suite = generationSuiteSchema.parse(JSON.parse(await readFile(new URL("../../evals/generation-cases.json", import.meta.url), "utf8")));
  assert.equal(suite.cases.length, 6);
  assert.throws(() => generationSuiteSchema.parse({ ...suite, cases: [suite.cases[0], suite.cases[0]] }));
  const fixture = suite.cases.find((entry) => entry.id === "unrelated-cooking")!;
  const output = { query: fixture.query, advice: { status: "insufficient_evidence", summary: "No evidence",
    candidateCauses: [], checks: [], conditions: [], missingInformation: ["Provide relevant material"] },
    evidence: [], model: "test-only", promptVersion: "incident-advice-v2", citationValidation: "references_only" };
  assert.equal(checkGenerationCase(fixture, output).expectedStatus, true);
  assert.equal(checkGenerationCase({ ...fixture, requiredDocuments: ["missing"] }, output).requiredSources, false);
  const events: string[] = [];
  const summary = await runGenerationCases([fixture, { ...fixture, id: "failure-case" },
    { ...fixture, id: "timeout-case" }, { ...fixture, id: "last-case" }],
    async (entry) => {
      events.push(`execute:${entry.id}`);
      await Promise.resolve();
      if (entry.id === "failure-case") throw new Error("credential must not be persisted");
      if (entry.id === "timeout-case") throw new GenerationFailure("timeout");
      return output;
    }, async (entry, record) => {
      events.push(`save:${entry.id}`);
      assert.ok(!JSON.stringify(record).includes("credential"));
      assert.equal(record.failureCode, entry.id === "timeout-case" ? "timeout" : undefined);
      assert.equal((record.humanReview as { status: string }).status, "pending");
    });
  assert.deepEqual(events, ["execute:unrelated-cooking", "save:unrelated-cooking", "execute:failure-case",
    "save:failure-case", "execute:timeout-case", "save:timeout-case", "execute:last-case", "save:last-case"]);
  assert.deepEqual(summary.map((entry) => entry.completed), [true, false, false, true]);
});
