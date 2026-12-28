import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { connectDatabase } from "./database.ts";
import { checkRetrievalFreeze } from "./check-retrieval-freeze.ts";
import { verifyRetrievalSnapshot } from "./retrieval-snapshot.ts";
import { localEmbedding } from "./local-embedding.ts";
import { createRankedSearch, searchRankedHybrid } from "./search-ranked.ts";
import { createCachedExperimentalSearch } from "./search-cached.ts";
import { parseRunbook } from "./runbooks.ts";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
async function main() {
  if (process.argv.length > 3) throw new Error("Usage: retrieval:benchmark [new-output-directory]");
  const frozen = await checkRetrievalFreeze("v3");
  const workspace = z.string().uuid().parse(process.env.INCIDENT_COPILOT_DEMO_WORKSPACE_ID);
  const python = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_PYTHON);
  const modelDir = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_MODEL_DIR);
  const output = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL(
    `../../evals/results/cache-e2e-${new Date().toISOString().replace(/[:.]/g, "-")}/`, import.meta.url));
  await mkdir(output, { mode: 0o700 });
  const save = (name: string, value: unknown) => writeFile(resolve(output, name), JSON.stringify(value, null, 2) + "\n",
    { flag: "wx", mode: 0o600 });
  const implementation = [];
  for (const path of ["search-cached.ts", "search-ablation.ts", "benchmark-retrieval-cli.ts"]) {
    implementation.push({ path, sha256: sha(await readFile(new URL(path, import.meta.url))) });
  }
  const artifacts = { model: sha(await readFile(resolve(modelDir, "model.onnx"))),
    tokenizer: sha(await readFile(resolve(modelDir, "tokenizer.json"))) };
  if (artifacts.model !== frozen.config.inputs.embeddingFingerprint.artifactSha256
    || artifacts.tokenizer !== "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26") throw new Error("Model mismatch");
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
        await client.query("COMMIT"); return snapshot;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
    };
    const before = await verify();
    await save("manifest.json", { experiment: "cached-v3-e2e-v1", rounds: 3, cases: 100,
      modes: ["keyword", "hybrid"], implementation, artifacts, node: process.version,
      suiteSha256: sha(frozen.raw), configSha256: sha(frozen.configRaw), before,
      timing: "Dedicated connection setup and model startup excluded from query timers. Includes actual database reads, parsing, cache identity/build, query embedding for hybrid, fusion and transaction commit. Sequential paired arms; alternate order per query/round; caches not cleared. No generation.",
      comparison: "Same v3 full-BM25/interpolation scores; cache optimization only, not v2 algorithm comparison." });
    await writeFile(resolve(output, "retrieval-cases.v2.json"), frozen.raw, { flag: "wx", mode: 0o600 });
    await writeFile(resolve(output, "retrieval-config.v3.json"), frozen.configRaw, { flag: "wx", mode: 0o600 });
    await writeFile(resolve(output, "retrieval-config.v2.json"), await readFile(new URL("../../evals/retrieval-config.v2.json", import.meta.url)), { flag: "wx", mode: 0o600 });
    const summaries = [];
    for (const mode of ["keyword", "hybrid"] as const) {
      if (mode === "hybrid") {
        const start = performance.now(); worker = localEmbedding(python, modelDir); await worker.ready();
        await save("model-startup.json", { ms: performance.now() - start });
      }
      for (let round = 0; round < 3; round++) {
        const cachedSearch = createCachedExperimentalSearch();
        const records: { id: string; referenceMs: number; cachedMs: number; cacheHit: boolean; buildMs: number; identical: boolean }[] = [];
        for (const [index, fixture] of frozen.suite.cases.entries()) {
          const input = { query: fixture.query, limit: 5 };
          const encode = (text: string) => { if (!worker) throw new Error("Worker missing"); return worker.encode(text); };
          const reference = async () => {
            if (mode === "hybrid") return searchRankedHybrid(client, workspace, "demo-runbooks", input, encode);
            const documents = await client.query<{ raw: string; source: string }>(
              "SELECT raw, source FROM incident_runbook WHERE workspace_id=$1 AND corpus=$2 ORDER BY document_id", [workspace, "demo-runbooks"]);
            return createRankedSearch(documents.rows.map((row) => parseRunbook(row.raw, row.source)))(input);
          };
          let baseline: Awaited<ReturnType<typeof reference>> | undefined;
          let optimized: Awaited<ReturnType<typeof cachedSearch>> | undefined;
          let referenceMs = 0; let cachedMs = 0;
          const runReference = async () => { const t = performance.now(); baseline = await reference(); referenceMs = performance.now() - t; };
          const runCached = async () => { const t = performance.now(); optimized = await cachedSearch(client, workspace, "demo-runbooks", mode, input, encode); cachedMs = performance.now() - t; };
          const cachedFirst = (round + index) % 2 === 1;
          if (cachedFirst) { await runCached(); await runReference(); } else { await runReference(); await runCached(); }
          if (!baseline || !optimized || !isDeepStrictEqual(baseline.results, optimized.result.results)) throw new Error("Ranking/source/score mismatch");
          const record = { id: fixture.id, cachedFirst, referenceMs, cachedMs, cache: optimized.cache,
            identical: true, reference: baseline, optimized: optimized.result };
          await save(`${mode}-${round}-${fixture.id}.json`, record);
          records.push({ id: fixture.id, referenceMs, cachedMs, cacheHit: optimized.cache.cacheHit,
            buildMs: optimized.cache.buildMs, identical: true });
        }
        const after = await verify();
        if (after.sha256 !== before.sha256) throw new Error("Corpus changed");
        const current = await checkRetrievalFreeze("v3");
        if (!current.raw.equals(frozen.raw) || !current.configRaw.equals(frozen.configRaw)) throw new Error("Inputs changed");
        const sum = (key: "referenceMs" | "cachedMs") => records.reduce((s, r) => s + r[key], 0);
        summaries.push({ mode, round, queries: 100, referenceMeanMs: sum("referenceMs") / 100,
          cachedMeanMs: sum("cachedMs") / 100, warmCachedMeanMs: records.slice(1).reduce((s, r) => s + r.cachedMs, 0) / 99,
          firstQuery: records[0], records, after });
        console.log(JSON.stringify({ mode, round, referenceMeanMs: sum("referenceMs") / 100, cachedMeanMs: sum("cachedMs") / 100 }));
      }
    }
    for (const entry of implementation) if (sha(await readFile(new URL(entry.path, import.meta.url))) !== entry.sha256) throw new Error("Implementation changed");
    await save("summary.json", { summaries, pairedQueries: 600, actualSearchCalls: 1200, allResultsIdentical: true,
      worker: worker?.metrics(), review: "pending" });
    console.log(JSON.stringify({ output, completed: true }));
  } catch {
    await save("failure.json", { completed: false, reason: "benchmark_aborted", note: "Sanitized; do not summarize incomplete run as successful." });
    process.exitCode = 1; console.error(JSON.stringify({ output, completed: false }));
  } finally { try { await worker?.close(); } finally { await client.end(); } }
}
await main().catch(() => { console.error("Benchmark initialization failed; inspect configuration without exposing credentials."); process.exitCode = 1; });
