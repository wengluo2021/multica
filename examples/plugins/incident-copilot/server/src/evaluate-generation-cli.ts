import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { z } from "zod";
import { createAdviceService, type AdviceObserver } from "./advice-service.ts";
import { rankSnapshot, replayAdviceCandidates, traceRequiredDocuments, type AdviceTimingEvent } from "./advice-diagnostics.ts";
import { generationSuiteSchema, runGenerationCases } from "./evaluate-generation.ts";
import { embeddingFingerprint } from "./embed-runbooks.ts";
import { promptVersion } from "./advice.ts";
import { parseArgs } from "node:util";
import { checkRetrievalFreeze } from "./check-retrieval-freeze.ts";
import { connectDatabase } from "./database.ts";
import { verifyRetrievalSnapshot } from "./retrieval-snapshot.ts";
import { boundarySuiteSchema, checkBoundary } from "./evaluate-boundary.ts";

const options = parseArgs({ allowPositionals: true, options: { version: { type: "string", default: "v1" }, boundary: { type: "boolean", default: false }, holdout: { type: "boolean", default: false }, diagnostics: { type: "boolean", default: false } } });
const version = z.enum(["v1", "v2"]).parse(options.values.version);
const holdout = options.values.holdout;
const diagnostics = options.values.diagnostics;
if (options.positionals.length > 1 || (holdout && options.values.boundary) || (diagnostics && !holdout)) {
  throw new Error("Usage: generation:eval [--version v2] [--boundary | --holdout [--diagnostics]] [output-directory]");
}
const workspace = z.string().uuid().parse(process.env.INCIDENT_COPILOT_DEMO_WORKSPACE_ID);
const suitePath = options.values.boundary ? "../../evals/generation-boundary.v1.json"
  : holdout ? "../../evals/generation-holdout.v1.json"
    : version === "v1" ? "../../evals/generation-cases.json" : "../../evals/generation-cases.v2.json";
const suiteText = await readFile(new URL(suitePath, import.meta.url), "utf8");
const boundary = options.values.boundary ? boundarySuiteSchema.parse(JSON.parse(suiteText)) : undefined;
const suite = boundary ? { version: boundary.version, cases: boundary.cases.map((entry) => ({ ...entry, excludedDocuments: [] })) }
  : generationSuiteSchema.parse(JSON.parse(suiteText));
if (!boundary && suite.version !== (holdout ? "generation-holdout-v1" : `generation-acceptance-${version}`)) throw new Error("Suite version mismatch");
const output = options.positionals[0] ? resolve(options.positionals[0]) : fileURLToPath(new URL(
  `../../evals/results/${boundary ? "boundary" : diagnostics ? "holdout-diagnostics" : holdout ? "holdout" : "generation"}-${promptVersion}-${new Date().toISOString().replace(/[:.]/g, "-")}/`, import.meta.url));
await mkdir(output, { recursive: false, mode: 0o700 });
const save = (name: string, value: unknown) => writeFile(resolve(output, name), JSON.stringify(value, null, 2) + "\n",
  { flag: "wx", mode: 0o600 });
const frozen = version === "v2" || boundary || holdout ? await checkRetrievalFreeze("v2") : undefined;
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
for (const path of ["advice.ts", "advice-service.ts", "generation-client.ts", "evaluate-generation.ts", "evaluate-generation-cli.ts", "evaluate-boundary.ts", "advice-diagnostics.ts"]) {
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
  embeddingFingerprint, promptVersion, serial: true, diagnostics,
  corpus: frozen?.report, before,
  implementation,
  parameters: { temperature: 0, maxTokens: 1800, providerTimeoutMs: 7000, workflowTimeoutMs: 10000,
    candidates: 10, selectedHits: 3, rrfK: 60 },
  note: "Final answer content only; no credentials, authorization headers or reasoning content are recorded." });
let capture: Record<string, unknown> = {};
let evidence: Parameters<NonNullable<AdviceObserver["evidence"]>>[0] | undefined;
let vector: number[] | undefined;
let fusion: Parameters<NonNullable<AdviceObserver["fusion"]>>[0] | undefined;
let selection: Parameters<NonNullable<AdviceObserver["selection"]>>[0] | undefined;
let timeline: { event: AdviceTimingEvent; elapsedMs: number }[] = [];
const diagnosticSummary: Record<string, unknown>[] = [];
const boundarySummary: { id: string; checks: ReturnType<typeof checkBoundary> | null }[] = [];
const summary = await runGenerationCases(suite.cases, async (fixture) => {
  const started = performance.now();
  const service = createAdviceService(workspace, undefined, {
    evidence: (value) => { capture.evidence = value; evidence = value; },
    prompt: (messages) => { capture.messages = messages; },
    response: (response) => { capture.rawFinalResponse = response; },
    ...(diagnostics ? {
      vector: (value) => { vector = value; },
      fusion: (value) => { fusion = value; },
      selection: (value) => { selection = value; },
      timing: (event) => { timeline.push({ event, elapsedMs: performance.now() - started }); },
    } : {}),
  });
  return service({ query: fixture.query });
}, async (fixture, record) => {
  const boundaryFixture = boundary?.cases.find((entry) => entry.id === fixture.id);
  const boundaryChecks = boundaryFixture && record.result ? checkBoundary(boundaryFixture, record.result) : null;
  if (boundary) boundarySummary.push({ id: fixture.id, checks: boundaryChecks });
  if (diagnostics) {
    const entries = timeline.map(({ event }) => event);
    const timeoutStage = record.failureCode !== "timeout" ? null
      : entries.includes("generation:decoded") ? "after_decode"
      : entries.includes("generation:body") ? "decode"
      : entries.includes("generation:headers") ? "reading_body"
      : entries.includes("generation:request") ? "waiting_for_headers" : "before_generation";
    const trace = { timeline, timeoutStage, selection, fused: fusion && rankSnapshot(fusion.results) };
    let candidateTrace: Record<string, unknown> = { status: "unavailable" };
    if (frozen && vector && fusion && selection && evidence) {
      try {
        const client = await connectDatabase();
        try {
          await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
          const pools = await replayAdviceCandidates(client, workspace, frozen.books, fixture.query, vector,
            fusion.results, fusion.candidates, fusion.k);
          await client.query("COMMIT");
          candidateTrace = { status: "verified", ...pools,
            required: traceRequiredDocuments(fixture.requiredDocuments, pools, fusion.results, selection, evidence) };
        } finally { await client.end(); }
      } catch {
        candidateTrace = { status: "replay_failed" };
      }
    }
    capture.diagnostics = { ...trace, candidates: candidateTrace };
    diagnosticSummary.push({ id: fixture.id, timeoutStage, replay: candidateTrace.status, required: candidateTrace.required });
    vector = undefined; fusion = undefined; selection = undefined; evidence = undefined; timeline = [];
  }
  await save(`${fixture.id}.json`, { fixture, ...record, capture, boundaryChecks });
  capture = {};
  console.log(JSON.stringify({ case: fixture.id, checks: record.checks ?? null, failure: record.failureCode ?? record.failure ?? null }));
});
await save("summary.json", { finishedAt: new Date().toISOString(), cases: summary,
  boundaryChecks: boundarySummary, diagnostics: diagnostics ? diagnosticSummary : undefined,
  humanReview: "pending", note: "Automatic checks are not semantic correctness or retrieval accuracy." });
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
if (diagnosticSummary.some((entry) => entry.replay !== "verified")) process.exitCode = 1;
