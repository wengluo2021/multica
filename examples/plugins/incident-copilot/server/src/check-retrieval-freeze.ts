import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { parseRunbook, chunkRunbook } from "./runbooks.ts";
import { embeddingFingerprint } from "./embed-runbooks.ts";
import { queryInstruction, queryProcessing } from "./search-vector.ts";
import { retrievalSuiteSchema, retrievalOptions, v1SuiteSchema, type RetrievalVersion } from "./retrieval-suite.ts";
import { rankedParameters } from "./search-ranked.ts";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const suiteSchema = v1SuiteSchema;

// This command checks frozen inputs only. It never searches, connects to a database or calls a model.
export async function checkRetrievalFreeze(version: RetrievalVersion = "v1") {
const base = new URL("../../", import.meta.url);
const suiteVersion = version === "v3" ? "v2" : version;
const raw = await readFile(new URL(`evals/retrieval-cases.${suiteVersion}.json`, base));
const suite = retrievalSuiteSchema.parse(JSON.parse(raw.toString("utf8")));
if (`v${suite.version}` !== suiteVersion) throw new Error("Suite version mismatch");
const configRaw = await readFile(new URL(`evals/retrieval-config.${version}.json`, base));
let config = JSON.parse(configRaw.toString("utf8"));
if (version === "v3") {
  const baseRaw = await readFile(new URL("evals/retrieval-config.v2.json", base));
  if (config.baseConfig !== "retrieval-config.v2.json" || sha(baseRaw) !== config.baseSha256) throw new Error("Base config changed");
  const original = JSON.parse(baseRaw.toString("utf8"));
  config = { ...original, ...config, inputs: { ...original.inputs,
    implementation: [...original.inputs.implementation, config.implementation] } };
}
if (`v${config.version}` !== version || config.suite !== suite.suite) throw new Error("Config version mismatch");
if (version === "v3" && JSON.stringify(config.ranking) !== JSON.stringify(rankedParameters)) throw new Error("Ranking parameters changed");
const books = [];
for (const document of config.inputs.documents) {
  const source = z.string().regex(/^runbooks\/[a-z0-9-]+\.md$/).parse(document.source);
  books.push(parseRunbook(await readFile(new URL(source, base), "utf8"), source));
}
const chunks = books.flatMap((book) => chunkRunbook(book));
const eligible = chunks.filter((chunk) => chunk.headingPath.length > 1 && chunk.headingPath[1] !== "关联资料");
const ids = new Set(eligible.map((chunk) => chunk.chunkId));
if (new Set(suite.cases.map((entry) => entry.id)).size !== suite.cases.length
   || new Set(suite.cases.map((entry) => entry.query)).size !== suite.cases.length) throw new Error("Duplicate cases");
for (const entry of suite.cases) {
  if ((entry.kind === "answerable") !== (entry.relevantChunks.length > 0)) throw new Error(`Invalid labels: ${entry.id}`);
  if (new Set(entry.relevantChunks).size !== entry.relevantChunks.length
    || entry.relevantChunks.some((id) => !ids.has(id))) throw new Error(`Invalid source reference: ${entry.id}`);
}
if (new Set(books.map((book) => book.documentId)).size !== books.length) throw new Error("Duplicate documents");
if (suite.version === 2) {
  const coverage = new Set<string>();
  const byId = new Map(eligible.map((chunk) => [chunk.chunkId, chunk.documentId]));
  for (const [index, entry] of suite.cases.entries()) {
    if (entry.id !== `r${String(index + 1).padStart(3, "0")}`
      || (entry.cohort === "special") !== (entry.kind !== "answerable")) throw new Error("Invalid v2 cohort or order");
    const documents = new Set(entry.relevantChunks.map((id) => byId.get(id)!));
    for (const id of documents) coverage.add(id);
    if (entry.category === "multi_source" && documents.size < 2) throw new Error("Invalid multi-source labels");
  }
  if (coverage.size !== 50 || books.length !== 50
    || suite.cases.filter((entry) => entry.cohort === "regression").length !== 12
    || suite.cases.filter((entry) => entry.cohort === "expanded").length !== 76
    || suite.cases.filter((entry) => entry.kind === "underspecified").length !== 6
    || suite.cases.filter((entry) => entry.kind === "no_evidence").length !== 6) throw new Error("Invalid v2 coverage");
}
const documents = books.map((book) => ({ documentId: book.documentId, source: book.source, sha256: sha(book.raw) }));
const implementationFiles = ["server/src/runbooks.ts", "server/src/search-runbooks.ts", "server/src/search-vector.ts",
   "server/src/search-hybrid.ts", "server/src/rrf.ts", "server/src/embed-runbooks.ts", "scripts/embedding-worker.py"];
if (version === "v3") implementationFiles.push("server/src/search-ranked.ts");
const implementation = [];
for (const path of implementationFiles) implementation.push({ path, sha256: sha(await readFile(new URL(path, base))) });
const expected = { suiteSha256: sha(raw), documents, implementation, embeddingFingerprint,
  queryInstruction, queryProcessing, dimensions: 512, documentCount: books.length,
  chunkCount: chunks.length, eligibleChunkCount: eligible.length };
if (JSON.stringify(config.inputs) !== JSON.stringify(expected)) throw new Error("Frozen inputs changed; create a reviewed new suite/config version");
if (JSON.stringify(config.execution) !== JSON.stringify({ serial: true, modes: ["keyword", "vector", "hybrid"],
  limit: 5, candidates: 10, rrfK: 60, corpus: "demo-runbooks", repetitions: 1, generation: false })) {
  throw new Error("Frozen execution settings changed");
}
const report = { suite: suite.suite, cases: suite.cases.length,
  answerable: suite.cases.filter((entry) => entry.kind === "answerable").length,
  documents: books.length, chunks: chunks.length, eligibleChunks: eligible.length,
   suiteSha256: sha(raw), configSha256: sha(configRaw),
  status: "frozen_inputs_validated", retrievalExecuted: false };
return { suite, config, books, chunks, raw, configRaw, report };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify((await checkRetrievalFreeze(retrievalOptions(process.argv.slice(2), false).version)).report, null, 2));
}
