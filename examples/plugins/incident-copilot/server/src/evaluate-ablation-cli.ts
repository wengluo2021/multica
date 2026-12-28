import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { z } from "zod";
import { checkRetrievalFreeze } from "./check-retrieval-freeze.ts";
import { connectDatabase } from "./database.ts";
import { localEmbedding } from "./local-embedding.ts";
import { verifyRetrievalSnapshot } from "./retrieval-snapshot.ts";
import { searchHybrid } from "./search-hybrid.ts";
import { createRankedSearch } from "./search-ranked.ts";
import { ablationPlan, createAblationCache, fuseAblationPools, type PoolHit } from "./search-ablation.ts";
import { scoreRetrieval } from "./evaluate-retrieval.ts";

const base = new URL("../../", import.meta.url);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function main() {
  if (process.argv.length > 3) throw new Error("Usage: retrieval:ablate [new-output-directory]");
  const frozen = await checkRetrievalFreeze("v3");
  const workspace = z.string().uuid().parse(process.env.INCIDENT_COPILOT_DEMO_WORKSPACE_ID);
  const python = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_PYTHON);
  const modelDir = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_MODEL_DIR);
  const output = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL(
    `evals/results/ablation-v1-${new Date().toISOString().replace(/[:.]/g, "-")}/`, base));
  await mkdir(output, { mode: 0o700 });
  const save = (name: string, value: unknown) => writeFile(resolve(output, name), JSON.stringify(value, null, 2) + "\n",
    { flag: "wx", mode: 0o600 });
  const sources = ["server/src/search-ablation.ts", "server/src/evaluate-ablation-cli.ts"];
  const implementation = [];
  for (const path of sources) implementation.push({ path, sha256: sha(await readFile(new URL(path, base))) });
  const modelSha256 = sha(await readFile(resolve(modelDir, "model.onnx")));
  const tokenizerSha256 = sha(await readFile(resolve(modelDir, "tokenizer.json")));
  if (modelSha256 !== frozen.config.inputs.embeddingFingerprint.artifactSha256
    || tokenizerSha256 !== "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26") throw new Error("Model mismatch");
  const started = performance.now();
  const client = await connectDatabase();
  let worker: ReturnType<typeof localEmbedding> | undefined;
  try {
    for (const key of [1, 2]) {
      const lock = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(71251,$1) AS acquired", [key]);
      if (!lock.rows[0].acquired) throw new Error("Corpus busy");
    }
    const verify = async () => {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try {
        const snapshot = await verifyRetrievalSnapshot(client, workspace, frozen.books);
        await client.query("COMMIT");
        return snapshot;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
    };
    const before = await verify();
    await save("before.json", before);
    await save("manifest.json", { plan: ablationPlan, implementation, workspace,
      suiteSha256: sha(frozen.raw), modelSha256, tokenizerSha256, node: process.version,
      cache: "OS/database caches not cleared; indexes built once per verified corpus; three paired performance rounds with alternating order.",
      limits: "Same observed development set; causal comparisons conditional on fixed pools. Pool retrieval time is separate from offline replay time." });
    await writeFile(resolve(output, "retrieval-cases.v2.json"), frozen.raw, { flag: "wx", mode: 0o600 });
    for (const version of ["v2", "v3"]) await writeFile(resolve(output, `retrieval-config.${version}.json`),
      await readFile(new URL(`evals/retrieval-config.${version}.json`, base)), { flag: "wx", mode: 0o600 });
    const cache = createAblationCache();
    const built = cache(workspace, frozen.books);
    await save("index.json", { key: built.key, buildMs: built.buildMs });
    const benchmark = [];
    // Compare the immutable v3 reference against the optimized implementation on every query.
    for (let repetition = 0; repetition < ablationPlan.benchmarkRepetitions; repetition++) {
      let uncachedMs = 0;
      let cachedMs = 0;
      for (const fixture of frozen.suite.cases) {
        let reference: ReturnType<ReturnType<typeof createRankedSearch>> | undefined;
        let optimized: ReturnType<typeof built.index> | undefined;
        const referenceRun = () => { const t = performance.now(); reference = createRankedSearch(frozen.books)({ query: fixture.query, limit: 10 }); uncachedMs += performance.now() - t; };
        const cachedRun = () => { const t = performance.now(); optimized = built.index({ query: fixture.query, limit: 10 }, "bm25_full"); cachedMs += performance.now() - t; };
        if (repetition % 2 === 0) { referenceRun(); cachedRun(); } else { cachedRun(); referenceRun(); }
        if (JSON.stringify(reference?.results.map((hit) => [hit.chunkId, hit.score]))
          !== JSON.stringify(optimized?.results.map((hit) => [hit.chunkId, hit.score]))) throw new Error("Optimized ranking changed");
      }
      benchmark.push({ repetition, queries: frozen.suite.cases.length, uncachedMs, cachedMs, rankingsIdentical: true });
      console.log(JSON.stringify({ benchmarkRound: repetition, uncachedMs, cachedMs }));
    }
    await save("benchmark.json", { indexBuildMs: built.buildMs, rounds: benchmark,
      reference: "Rebuild original v3 index and scan document frequencies each query; includes build.",
      optimized: "Query prebuilt index with cached document frequencies; build reported separately." });
    const startup = performance.now();
    worker = localEmbedding(python, modelDir);
    await worker.ready();
    await save("startup.json", { modelStartupMs: performance.now() - startup });
    const summaries: Record<string, { id: string; cohort: string; metrics: ReturnType<typeof scoreRetrieval>["metrics"]; count: number }[]> = {};
    for (const fixture of frozen.suite.cases) {
      const poolStart = performance.now();
      const original = await searchHybrid(client, workspace, "demo-runbooks",
        { query: fixture.query, limit: 10, candidates: 10, k: 60 }, (text) => worker!.encode(text), (_result, books) => {
          // Include raw content and scope in the cache key; reject snapshot drift, rather than using stale data.
          if (cache(workspace, books).key !== built.key) throw new Error("Corpus cache snapshot changed");
        });
      const poolMs = performance.now() - poolStart;
      const variants: Record<string, unknown> = {};
      const record = (name: string, result: { query: string; status: string; results: PoolHit[] }, wallMs: number) => {
        const scored = scoreRetrieval(fixture, { ...result, results: result.results.slice(0, 5) });
        variants[name] = { ...scored, replayMs: wallMs };
        (summaries[name] ??= []).push({ id: fixture.id, cohort: "cohort" in fixture ? fixture.cohort : "regression",
          metrics: scored.metrics, count: scored.result.results.length });
      };
      record("original_rrf", original, 0);
      for (const variant of ablationPlan.variants) {
        const t = performance.now();
        const lexical = built.index({ query: fixture.query, limit: 10 }, variant);
        const lexicalMs = performance.now() - t;
        record(variant, lexical, lexicalMs);
        if (variant === "weighted") continue;
        for (const fusion of ablationPlan.fusions) {
          const fusionStart = performance.now();
          const results = fuseAblationPools(lexical.results, original.results, fusion);
          record(`${variant}_${fusion}`, { query: fixture.query,
            status: results.length ? "matched" : "no_results", results }, lexicalMs + performance.now() - fusionStart);
        }
      }
      await save(`${fixture.id}.json`, { fixture, originalPool: original, poolAcquisitionMs: poolMs, variants });
    }
    const after = await verify();
    await save("after.json", after);
    if (before.sha256 !== after.sha256) throw new Error("Database changed");
    for (const entry of implementation) if (sha(await readFile(new URL(entry.path, base))) !== entry.sha256) throw new Error("Implementation changed");
    const current = await checkRetrievalFreeze("v3");
    if (!current.raw.equals(frozen.raw) || !current.configRaw.equals(frozen.configRaw)) throw new Error("Inputs changed");
    const aggregate = (rows: typeof summaries[string]) => {
      const labeled = rows.filter((row) => row.metrics);
      return { denominator: labeled.length, recall: labeled.reduce((s, r) => s + r.metrics!.recallAt5, 0) / labeled.length,
        top1: labeled.reduce((s, r) => s + r.metrics!.top1Relevant, 0), hit: labeled.reduce((s, r) => s + r.metrics!.hitAt5, 0) };
    };
    await save("summary.json", { variants: Object.fromEntries(Object.entries(summaries).map(([name, rows]) => [name, {
      overall: aggregate(rows), regression: aggregate(rows.filter((r) => r.cohort === "regression")),
      expanded: aggregate(rows.filter((r) => r.cohort === "expanded")),
      special: rows.filter((r) => r.metrics === null), cases: rows,
    }])), elapsedBeforeCleanupMs: performance.now() - started, worker: worker.metrics(), humanReview: "pending" });
    console.log(JSON.stringify({ output, queries: 100, variants: Object.keys(summaries).length, status: "completed" }));
  } catch {
    await save("failure.json", { status: "aborted", note: "Sanitized failure; incomplete runs must not be used for quality conclusions." });
    process.exitCode = 1;
    console.error(JSON.stringify({ output, status: "aborted" }));
  } finally {
    try { await worker?.close(); } finally { await client.end(); }
  }
}
await main().catch(() => { console.error("Ablation initialization failed; inspect configuration without printing credentials."); process.exitCode = 1; });
