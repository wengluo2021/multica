import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { z } from "zod";
import { createAdviceService } from "./advice-service.ts";
import { generationSuiteSchema, runGenerationCases } from "./evaluate-generation.ts";
import { embeddingFingerprint } from "./embed-runbooks.ts";
import { promptVersion } from "./advice.ts";
import { parseArgs } from "node:util";
import { checkRetrievalFreeze } from "./check-retrieval-freeze.ts";
import { connectDatabase } from "./database.ts";
import { verifyRetrievalSnapshot } from "./retrieval-snapshot.ts";
import { boundarySuiteSchema, checkBoundary } from "./evaluate-boundary.ts";

const options = parseArgs({ allowPositionals: true, options: { version: { type: "string", default: "v1" }, boundary: { type: "boolean", default: false } } });
const version = z.enum(["v1", "v2"]).parse(options.values.version);
if (options.positionals.length > 1) throw new Error("Usage: generation:eval [--version v2] [output-directory]");
const workspace = z.string().uuid().parse(process.env.INCIDENT_COPILOT_DEMO_WORKSPACE_ID);
const suitePath = options.values.boundary ? "../../evals/generation-boundary.v1.json"
  : version === "v1" ? "../../evals/generation-cases.json" : "../../evals/generation-cases.v2.json";
const suiteText = await readFile(new URL(suitePath, import.meta.url), "utf8");
const boundary = options.values.boundary ? boundarySuiteSchema.parse(JSON.parse(suiteText)) : undefined;
const suite = boundary ? { version: boundary.version, cases: boundary.cases.map((entry) => ({ ...entry, excludedDocuments: [] })) }
  : generationSuiteSchema.parse(JSON.parse(suiteText));
if (!boundary && suite.version !== `generation-acceptance-${version}`) throw new Error("Suite version mismatch");
const output = options.positionals[0] ? resolve(options.positionals[0]) : fileURLToPath(new URL(
  `../../evals/results/${boundary ? "boundary" : "generation"}-${promptVersion}-${new Date().toISOString().replace(/[:.]/g, "-")}/`, import.meta.url));
await mkdir(output, { recursive: false, mode: 0o700 });
const save = (name: string, value: unknown) => writeFile(resolve(output, name), JSON.stringify(value, null, 2) + "\n",
  { flag: "wx", mode: 0o600 });
const frozen = version === "v2" || boundary ? await checkRetrievalFreeze("v2") : undefined;
const snapshot = async () => {
  if (!frozen) return null;
  const client = await connectDatabase();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await verifyRetrievalSnapshot(client, workspace, frozen.books);
    await client.query("COMMIT");
    return result;
  } finally { await client.end(); }
};
const before = await snapshot();
await save("before.json", before);
const implementation = [];
for (const path of ["advice.ts", "advice-service.ts", "generation-client.ts", "evaluate-generation.ts", "evaluate-generation-cli.ts", "evaluate-boundary.ts"]) {
  implementation.push({ path, sha256: createHash("sha256").update(await readFile(new URL(path, import.meta.url))).digest("hex") });
}
if (frozen) {
  await writeFile(resolve(output, "retrieval-config.v2.json"), frozen.configRaw, { flag: "wx", mode: 0o600 });
  const modelDir = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_MODEL_DIR);
  const modelHash = createHash("sha256").update(await readFile(resolve(modelDir, "model.onnx"))).digest("hex");
  const tokenizerHash = createHash("sha256").update(await readFile(resolve(modelDir, "tokenizer.json"))).digest("hex");
  if (modelHash !== embeddingFingerprint.artifactSha256 || tokenizerHash !== "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26") throw new Error("Model artifact mismatch");
  await save("embedding-artifacts.json", { modelHash, tokenizerHash });
}
await save("manifest.json", { suite, suiteSha256: createHash("sha256").update(suiteText).digest("hex"),
  startedAt: new Date().toISOString(), model: process.env.INCIDENT_COPILOT_GENERATION_MODEL,
  embeddingFingerprint, promptVersion, serial: true,
  corpus: frozen?.report, before,
  implementation,
  parameters: { temperature: 0, maxTokens: 1800, providerTimeoutMs: 7000, workflowTimeoutMs: 10000,
    candidates: 10, selectedHits: 3, rrfK: 60 },
  note: "Final answer content only; no credentials, authorization headers or reasoning content are recorded." });
let capture: Record<string, unknown> = {};
const boundarySummary: { id: string; checks: ReturnType<typeof checkBoundary> | null }[] = [];
const summary = await runGenerationCases(suite.cases, async (fixture) => {
  const service = createAdviceService(workspace, undefined, {
    evidence: (evidence) => { capture.evidence = evidence; },
    prompt: (messages) => { capture.messages = messages; },
    response: (response) => { capture.rawFinalResponse = response; },
  });
  return service({ query: fixture.query });
}, async (fixture, record) => {
  const boundaryFixture = boundary?.cases.find((entry) => entry.id === fixture.id);
  const boundaryChecks = boundaryFixture && record.result ? checkBoundary(boundaryFixture, record.result) : null;
  if (boundary) boundarySummary.push({ id: fixture.id, checks: boundaryChecks });
  await save(`${fixture.id}.json`, { fixture, ...record, capture, boundaryChecks });
  capture = {};
  console.log(JSON.stringify({ case: fixture.id, checks: record.checks ?? null, failure: record.failure ?? null }));
});
await save("summary.json", { finishedAt: new Date().toISOString(), cases: summary,
  boundaryChecks: boundarySummary, humanReview: "pending", note: "Automatic checks are not semantic correctness or retrieval accuracy." });
const after = await snapshot();
await save("after.json", after);
if (before?.sha256 !== after?.sha256) throw new Error("Corpus changed during generation evaluation");
const currentSuiteText = await readFile(new URL(suitePath, import.meta.url), "utf8");
if (currentSuiteText !== suiteText) throw new Error("Generation suite changed during evaluation");
for (const entry of implementation) {
  if (createHash("sha256").update(await readFile(new URL(entry.path, import.meta.url))).digest("hex") !== entry.sha256) {
    throw new Error("Generation implementation changed during evaluation");
  }
}
console.log(JSON.stringify({ output, completed: summary.filter((entry) => entry.completed).length,
  automaticPassed: summary.filter((entry) => entry.automaticPassed).length, total: summary.length }));
if (summary.some((entry) => !entry.automaticPassed)) process.exitCode = 1;
if (boundarySummary.some((entry) => !entry.checks || !entry.checks.noIncidentTemplate)) process.exitCode = 1;
