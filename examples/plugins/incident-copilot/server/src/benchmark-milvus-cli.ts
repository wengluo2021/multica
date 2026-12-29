import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { checkRetrievalFreeze } from "./check-retrieval-freeze.ts";
import { connectDatabase } from "./database.ts";
import { validateVector } from "./embed-runbooks.ts";
import { scoreRetrieval } from "./evaluate-retrieval.ts";
import { localEmbedding } from "./local-embedding.ts";
import { verifyRetrievalSnapshot } from "./retrieval-snapshot.ts";
import { queryEmbeddingText, searchVector } from "./search-vector.ts";

const url = new URL(z.string().parse(process.env.INCIDENT_COPILOT_MILVUS_URL));
if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/" || url.username || url.password
  || url.search || url.hash) throw new Error("Use a dedicated loopback Milvus instance");
const workspace = z.string().uuid().parse(process.env.INCIDENT_COPILOT_DEMO_WORKSPACE_ID);
const python = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_PYTHON);
const modelDir = z.string().min(1).parse(process.env.INCIDENT_COPILOT_EMBEDDING_MODEL_DIR);
const frozen = await checkRetrievalFreeze("v2");
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const artifacts = { model: sha(await readFile(resolve(modelDir, "model.onnx"))), tokenizer: sha(await readFile(resolve(modelDir, "tokenizer.json"))) };
if (artifacts.model !== frozen.config.inputs.embeddingFingerprint.artifactSha256
  || artifacts.tokenizer !== "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26") throw new Error("Model artifacts differ from freeze");
const output = fileURLToPath(new URL(`../../evals/results/milvus-exact-${new Date().toISOString().replace(/[:.]/g, "-")}/`, import.meta.url));
await mkdir(output, { mode: 0o700 });
const save = (name: string, value: unknown) => writeFile(resolve(output, name), JSON.stringify(value, null, 2) + "\n",
  { flag: "wx", mode: 0o600 });
const collectionName = `incident_bench_${randomUUID().replaceAll("-", "")}`;
const envelope = z.object({ code: z.number(), data: z.unknown() });
async function milvus(endpoint: string, input: object) {
  const response = await fetch(new URL(`/v2/vectordb/${endpoint}`, url), { method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ collectionName, ...input }), signal: AbortSignal.timeout(60_000) });
  const parsed = envelope.parse(await response.json());
  if (!response.ok || parsed.code !== 0) throw new Error(`Milvus ${endpoint} failed (HTTP ${response.status}, code ${parsed.code})`);
  return parsed.data;
}
const limit = 5;
const repetitions = 3;
const consistency = z.enum(["Strong", "Bounded"]).parse(process.env.INCIDENT_COPILOT_MILVUS_CONSISTENCY ?? "Strong");
const rounds = Array.from({ length: repetitions }, () => ({ pgvector: [] as number[], milvus: [] as number[] }));
const schema = { autoId: false, enableDynamicField: false, fields: [
  { fieldName: "id", dataType: "VarChar", isPrimary: true, elementTypeParams: { max_length: "128" } },
  { fieldName: "vector", dataType: "FloatVector", elementTypeParams: { dim: "512" } },
] };
const indexParams = [{ fieldName: "vector", indexName: "vector_flat", metricType: "COSINE", params: { index_type: "FLAT" } }];
let stage = "connect";
let client: Awaited<ReturnType<typeof connectDatabase>> | undefined;
let created = false;
try {
  console.log(JSON.stringify({ output, stage }));
  client = await connectDatabase();
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const before = await verifyRetrievalSnapshot(client, workspace, frozen.books);
  const versions = await client.query("SELECT current_setting('server_version') AS postgres, extversion AS pgvector FROM pg_extension WHERE extname='vector'");
  const eligible = frozen.chunks.filter((chunk) => chunk.headingPath.length > 1 && chunk.headingPath[1] !== "关联资料");
  const byId = new Map(eligible.map((chunk) => [chunk.chunkId, chunk]));
  const stored = await client.query<{ chunk_id: string; vector: string }>(`SELECT chunk_id, embedding::text AS vector
    FROM incident_runbook_chunk WHERE workspace_id=$1 AND corpus='demo-runbooks' AND chunk_id=ANY($2::text[])
    ORDER BY chunk_id COLLATE "C"`, [workspace, [...byId.keys()]]);
  if (stored.rows.length !== byId.size) throw new Error("Corpus export is incomplete");
  const points = stored.rows.map((row) => ({ id: row.chunk_id, vector: validateVector(JSON.parse(row.vector)) }));
  await save("manifest.json", { suite: frozen.suite.suite, suiteSha256: sha(frozen.raw), configSha256: sha(frozen.configRaw),
    codeSha256: sha(await readFile(new URL(import.meta.url))), artifacts, database: versions.rows, baseline: before, points: points.length,
    vectorsSha256: sha(JSON.stringify(points)), schema, indexParams, limit, repetitions, generation: false, serial: true,
    consistency, sample: "Scoped dedicated collection; original pgvector SQL with scope and fingerprint filters" });
  stage = "milvus_setup";
  const setupStart = performance.now();
  await milvus("collections/create", { schema });
  created = true;
  const createMs = performance.now() - setupStart;
  const importStart = performance.now();
  for (let start = 0; start < points.length; start += 100) {
    const data = points.slice(start, start + 100);
    const inserted = z.object({ insertCount: z.number() }).parse(await milvus("entities/insert", { data }));
    if (inserted.insertCount !== data.length) throw new Error("Milvus insert is incomplete");
  }
  const insertMs = performance.now() - importStart;
  const flushStart = performance.now();
  await milvus("collections/flush", {});
  const flushMs = performance.now() - flushStart;
  const indexStart = performance.now();
  await milvus("indexes/create", { indexParams });
  const loadStart = performance.now();
  await milvus("collections/load", {});
  const index = z.array(z.object({ indexType: z.literal("FLAT"), metricType: z.literal("COSINE"),
    indexState: z.literal("Finished"), indexedRows: z.number() })).length(1)
    .parse(await milvus("indexes/describe", { indexName: "vector_flat" }));
  const indexedCount = z.array(z.object({ "count(*)": z.number() })).length(1).parse(await milvus("entities/query", {
    outputFields: ["count(*)"], consistencyLevel: "Strong",
  }));
  if (indexedCount[0]["count(*)"] !== points.length) throw new Error("Milvus collection is incomplete");
  const readyMs = performance.now() - loadStart;
  await save("setup.json", { createMs, insertMs, flushMs, indexRequestMs: loadStart - indexStart, loadAndVerifyMs: readyMs, index,
    rowCount: indexedCount[0]["count(*)"] });
  stage = "embed_queries";
  const worker = localEmbedding(python, modelDir, undefined, AbortSignal.timeout(120_000));
  const queries = [];
  try {
    const start = performance.now();
    await worker.ready();
    const startupMs = performance.now() - start;
    for (const fixture of frozen.suite.cases) {
      const tick = performance.now();
      const vector = validateVector(await worker.encode(queryEmbeddingText(fixture.query)));
      queries.push({ fixture, vector, embeddingMs: performance.now() - tick });
    }
    await save("queries.json", { startupMs, metrics: worker.metrics(), rows: queries.map(({ fixture, vector, embeddingMs }) =>
      ({ id: fixture.id, embeddingMs, vectorSha256: sha(JSON.stringify(vector)) })) });
  } finally { await worker.close(); }
  stage = "compare";
  type Metrics = ReturnType<typeof scoreRetrieval>["metrics"];
  const pairs: { id: string; round: number; sameRank: boolean; sameSet: boolean; sameFirst: boolean; maxScoreDelta: number;
    pgvector: Metrics; milvus: Metrics }[] = [];
  for (const [round, timing] of rounds.entries()) for (const [i, { fixture, vector }] of queries.entries()) {
    const runPg = async () => {
      const start = performance.now();
      const result = await searchVector(client!, workspace, "demo-runbooks", { query: fixture.query, limit }, async () => vector);
      const ms = performance.now() - start;
      return { ...scoreRetrieval(fixture, result), ms };
    };
    const runMilvus = async () => {
      const start = performance.now();
      const hits = z.array(z.object({ id: z.string(), distance: z.number().finite() })).length(limit)
        .parse(await milvus("entities/search", { data: [vector], annsField: "vector", searchParams: { metricType: "COSINE", params: {} },
          limit, consistencyLevel: consistency }));
      const results = hits.map(({ id, distance }) => {
        const source = byId.get(id);
        if (!source) throw new Error("Unexpected Milvus hit");
        return { ...source, score: distance };
      });
      const ms = performance.now() - start;
      return { ...scoreRetrieval(fixture, { query: fixture.query, status: "matched", results }), ms };
    };
    const pgFirst = (i + round) % 2 === 0;
    const first = await (pgFirst ? runPg : runMilvus)();
    const second = await (pgFirst ? runMilvus : runPg)();
    const [pg, mv] = pgFirst ? [first, second] : [second, first];
    timing.pgvector.push(pg.ms);
    timing.milvus.push(mv.ms);
    const pgIds = pg.result.results.map(({ chunkId }) => chunkId);
    const mvIds = mv.result.results.map(({ chunkId }) => chunkId);
    const scoreDeltas = pg.result.results.flatMap((hit) => mv.result.results.filter((other) => hit.chunkId === other.chunkId)
      .map((other) => Math.abs(hit.score - other.score)));
    if (pgIds.length !== limit) throw new Error("Unexpected pgvector hit count");
    const comparison = { id: fixture.id, round: round + 1, sameRank: pgIds.every((id, j) => id === mvIds[j]),
      sameSet: pgIds.every((id) => mvIds.includes(id)), sameFirst: pgIds[0] === mvIds[0], maxScoreDelta: Math.max(0, ...scoreDeltas),
      pgvector: pg.metrics, milvus: mv.metrics };
    pairs.push(comparison);
    await save(`round-${round + 1}-${fixture.id}.json`, { comparison, pgFirst, query: fixture.query,
      pgvector: { ms: pg.ms, hits: pg.result.results }, milvus: { ms: mv.ms, hits: mv.result.results } });
  }
  stage = "verify";
  await client.query("COMMIT");
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const after = await verifyRetrievalSnapshot(client, workspace, frozen.books);
  await client.query("COMMIT");
  const current = await checkRetrievalFreeze("v2");
  if (before.sha256 !== after.sha256 || !frozen.raw.equals(current.raw) || !frozen.configRaw.equals(current.configRaw)) throw new Error("Frozen inputs changed");
  const describe = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
    return { n: values.length, mean: values.reduce((a, b) => a + b, 0) / values.length, p50: percentile(0.5), p95: percentile(0.95) };
  };
  const results = (["pgvector", "milvus"] as const).map((engine) => {
    const labeled = pairs.filter((row) => row.round === 1).flatMap((row) => row[engine] ? [row[engine]] : []);
    const mean = (key: "recallAt5" | "top1Relevant" | "hitAt5") => labeled.reduce((sum, row) => sum + row[key], 0) / labeled.length;
    return { engine, labeled: labeled.length, recallAt5: mean("recallAt5"), top1: mean("top1Relevant"), hitAt5: mean("hitAt5"),
      queryMs: describe(rounds.flatMap((round) => round[engine])), rounds: rounds.map((round) => describe(round[engine])) };
  });
  const summary = { pairs: pairs.length, sameRank: pairs.filter((p) => p.sameRank).length, sameSet: pairs.filter((p) => p.sameSet).length,
    sameFirst: pairs.filter((p) => p.sameFirst).length, maxScoreDelta: Math.max(...pairs.map((p) => p.maxScoreDelta)), results, after };
  await save("summary.json", summary);
  console.log(JSON.stringify({ output, ...summary }));
} catch (error) {
  await save("failure.json", { stage });
  console.error(error instanceof Error && error.message.startsWith("Milvus ") ? error.message : `Benchmark failed during ${stage} (${error instanceof Error ? error.name : "unknown"})`);
  process.exitCode = 1;
} finally {
  try { if (created) await milvus("collections/drop", {}); }
  finally { await client?.end(); }
}
