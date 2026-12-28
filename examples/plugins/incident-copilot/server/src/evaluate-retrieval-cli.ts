import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { checkRetrievalFreeze } from "./check-retrieval-freeze.ts";
import { connectDatabase } from "./database.ts";
import { runRetrievalCases, type RetrievalMode } from "./evaluate-retrieval.ts";
import { localEmbedding } from "./local-embedding.ts";
import { verifyRetrievalSnapshot } from "./retrieval-snapshot.ts";
import { parseRunbook } from "./runbooks.ts";
import { createKeywordSearch } from "./search-runbooks.ts";
import { searchVector } from "./search-vector.ts";
import { searchHybrid } from "./search-hybrid.ts";
import { retrievalOptions } from "./retrieval-suite.ts";
import { createRankedSearch, searchRankedHybrid } from "./search-ranked.ts";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

async function main() {
  const options = retrievalOptions(process.argv.slice(2));
  const frozen = await checkRetrievalFreeze(options.version);
  const workspace = z.string().uuid().parse(process.env.INCIDENT_COPILOT_DEMO_WORKSPACE_ID);
  const python = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_PYTHON);
  const modelDir = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_MODEL_DIR);
  const output = options.output ? resolve(options.output) : fileURLToPath(new URL(
    `../../evals/results/retrieval-${options.version}-${new Date().toISOString().replace(/[:.]/g, "-")}/`, import.meta.url));
  await mkdir(output, { recursive: false, mode: 0o700 });
  const save = (name: string, value: unknown) => writeFile(resolve(output, name), JSON.stringify(value, null, 2) + "\n",
    { flag: "wx", mode: 0o600 });
  const started = performance.now();
  let client: Awaited<ReturnType<typeof connectDatabase>> | undefined;
  let worker: ReturnType<typeof localEmbedding> | undefined;
  let stage = "initialize";
  try {
    await writeFile(resolve(output, `retrieval-cases.v${frozen.suite.version}.json`), frozen.raw, { flag: "wx", mode: 0o600 });
    await writeFile(resolve(output, `retrieval-config.${options.version}.json`), frozen.configRaw, { flag: "wx", mode: 0o600 });
    if (options.version === "v3") {
      await writeFile(resolve(output, "retrieval-config.v2.json"),
        await readFile(new URL("../../evals/retrieval-config.v2.json", import.meta.url)), { flag: "wx", mode: 0o600 });
      await save("resolved-config.json", frozen.config);
    }
    stage = "model_artifacts";
    const artifacts = {
      modelSha256: sha(await readFile(resolve(modelDir, "model.onnx"))),
      tokenizerSha256: sha(await readFile(resolve(modelDir, "tokenizer.json"))),
    };
    if (artifacts.modelSha256 !== frozen.config.inputs.embeddingFingerprint.artifactSha256
      || artifacts.tokenizerSha256 !== "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26") {
      throw new Error("Model artifacts differ from freeze");
    }
    stage = "embedding_runtime";
    const runtime = JSON.parse((await promisify(execFile)(python, ["-c",
      "import sys,json,onnxruntime,numpy,tokenizers; print(json.dumps(dict(python=sys.version.split()[0],ort=onnxruntime.__version__,numpy=numpy.__version__,tokenizers=tokenizers.__version__)))"],
    { timeout: 60_000 })).stdout);
    if (runtime.ort !== "1.32.0" || runtime.numpy !== "2.5.5" || runtime.tokenizers !== "0.21.4") {
      throw new Error("Embedding runtime differs from freeze");
    }
    stage = "database_connection";
    client = await connectDatabase();
    // Hold both existing writer locks until all modes finish; searches themselves are read-only.
    stage = "corpus_locks";
    for (const key of [1, 2]) {
      const lock = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(71251, $1) AS acquired", [key]);
      if (!lock.rows[0].acquired) throw new Error("Corpus import or embedding job is running");
    }
    const versions = await client.query("SELECT current_setting('server_version') AS postgres, extversion AS pgvector FROM pg_extension WHERE extname='vector'");
    const implementation = [];
    for (const path of ["server/src/evaluate-retrieval.ts", "server/src/evaluate-retrieval-cli.ts",
      "server/src/retrieval-snapshot.ts", "server/src/check-retrieval-freeze.ts", "server/src/local-embedding.ts",
      "server/src/retrieval-suite.ts"]) {
      implementation.push({ path, sha256: sha(await readFile(new URL(`../../${path}`, import.meta.url))) });
    }
    await save("manifest.json", { startedAt: new Date().toISOString(), workspace, serial: true, generation: false,
      version: options.version, suite: frozen.suite.suite, execution: frozen.config.execution,
      suiteSha256: sha(frozen.raw), configSha256: sha(frozen.configRaw), artifacts, implementation,
      runtime: { ...runtime, node: process.version, platform: process.platform, arch: process.arch, database: versions.rows },
      cache: "Existing OS/database caches are not cleared; one new worker per vector/hybrid mode, no warmup query." });
    let baseline: string | undefined;
    const modeTimings: Partial<Record<RetrievalMode, unknown>> = {};
    const activeClient = client;
    const summary = await runRetrievalCases(frozen.suite.cases, {
      async verify(mode, phase) {
        stage = `${mode}_${phase}_verification`;
        const current = await checkRetrievalFreeze(options.version);
        if (!current.raw.equals(frozen.raw) || !current.configRaw.equals(frozen.configRaw)) {
          throw new Error("Frozen suite or config changed during evaluation");
        }
        await activeClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        try {
          const snapshot = await verifyRetrievalSnapshot(activeClient, workspace, frozen.books);
          await save(`${mode}-${phase}-snapshot.json`, snapshot);
          if (baseline && baseline !== snapshot.sha256) throw new Error("Database snapshot changed during evaluation");
          baseline = snapshot.sha256;
          await activeClient.query("COMMIT");
        } catch (error) {
          await activeClient.query("ROLLBACK");
          throw error;
        }
      },
      async start(mode) {
        stage = `${mode}_startup`;
        const start = performance.now();
        if (mode !== "keyword") {
          worker = localEmbedding(python, modelDir);
          await worker.ready();
        }
        modeTimings[mode] = { modelStartupMs: mode === "keyword" ? 0 : performance.now() - start };
        await save(`${mode}-startup.json`, modeTimings[mode]);
      },
      async stop(mode) {
        stage = `${mode}_shutdown`;
        const metrics = worker?.metrics();
        await worker?.close();
        worker = undefined;
        await save(`${mode}-worker.json`, { metrics: metrics ?? null });
      },
      async execute(mode, fixture) {
        const input = { query: fixture.query, limit: 5 };
        const encode = async (text: string) => {
          if (!worker) throw new Error("Embedding worker unavailable");
          return worker.encode(text);
        };
        if (mode === "hybrid" && options.version === "v3") return searchRankedHybrid(activeClient, workspace, "demo-runbooks", input, encode);
        if (mode === "hybrid") return searchHybrid(activeClient, workspace, "demo-runbooks",
          { ...input, candidates: 10, k: 60 }, encode);
        if (mode === "vector") return searchVector(activeClient, workspace, "demo-runbooks", input, encode);
        const documents = await activeClient.query<{ raw: string; source: string }>(
          "SELECT raw, source FROM incident_runbook WHERE workspace_id=$1 AND corpus='demo-runbooks' ORDER BY document_id", [workspace]);
        const books = documents.rows.map((row) => parseRunbook(row.raw, row.source));
        return (options.version === "v3" ? createRankedSearch(books) : createKeywordSearch(books))(input);
      },
      async save(mode, fixture, record) {
        stage = `${mode}_${fixture.id}_save`;
        const documents = new Map(frozen.chunks.map((chunk) => [chunk.chunkId, chunk.documentId]));
        const expected = [...new Set(fixture.relevantChunks.map((id) => documents.get(id)))];
        const result = record.result as { results: { documentId: string }[] } | undefined;
        const found = expected.filter((id) => result?.results.some((hit) => hit.documentId === id));
        await save(`${mode}-${fixture.id}.json`, { ...record, documentCoverage: fixture.kind === "answerable"
          ? { expected, found, coverage: found.length / expected.length } : null });
        console.log(JSON.stringify({ mode, case: fixture.id, completed: record.completed }));
      },
    });
    stage = "summary_save";
    await save("summary.json", { summary, elapsedToSummaryMs: performance.now() - started, humanReview: "pending",
      note: "Small public development comparison; ranking metrics do not establish semantic support or refusal." });
    const specialIds = frozen.suite.cases.filter((entry) => entry.kind !== "answerable").map((entry) => entry.id);
    await writeFile(resolve(output, "review.md"), `# Manual review\n\nStatus: pending.\n\nSuite: ${frozen.suite.suite}.\n\nCheck source relevance, regression/expanded cohort tradeoffs, multi-source coverage, and special candidates (${specialIds.join(", ")}) against the authored runbooks. Preserve raw JSON and frozen labels.\n`,
      { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify({ output, completed: summary.every((entry) => entry.failures === 0) }));
    if (summary.some((entry) => entry.failures)) process.exitCode = 1;
  } catch {
    await save("failure.json", { failure: "evaluation_aborted", stage, elapsedMs: performance.now() - started,
      note: "Inspect configuration, frozen inputs, runtime and database; exception details are omitted to protect credentials." });
    process.exitCode = 1;
    console.error(JSON.stringify({ output, failure: "evaluation_aborted" }));
  } finally {
    try { await worker?.close(); } finally { await client?.end(); }
  }
  await save("completion.json", { processWallMs: performance.now() - started,
    includes: "Artifact initialization, verification, all queries, worker shutdown and database cleanup; excludes this final file write." });
}

await main().catch(() => { console.error("Retrieval evaluation failed before initialization; check frozen inputs and configuration."); process.exitCode = 1; });
