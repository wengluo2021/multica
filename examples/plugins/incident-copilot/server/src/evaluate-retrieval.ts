import { z } from "zod";
import type { RetrievalCase } from "./retrieval-suite.ts";

export type { RetrievalCase } from "./retrieval-suite.ts";
export const modes = ["keyword", "vector", "hybrid"] as const;
export type RetrievalMode = typeof modes[number];
type CaseRecord = { id: string; kind: RetrievalCase["kind"]; cohort?: RetrievalCase["cohort"];
  category: string; completed: boolean; candidateCount: number | null; status: "matched" | "no_results" | null;
  metrics: ReturnType<typeof scoreRetrieval>["metrics"] };

function aggregate(records: CaseRecord[]) {
  const labeled = records.filter((entry) => entry.kind === "answerable");
  const mean = (key: "recallAt5" | "top1Relevant" | "hitAt5") => labeled.length
    ? labeled.reduce((total, entry) => total + (entry.metrics?.[key] ?? 0), 0) / labeled.length : null;
  return { cases: records.length, denominator: labeled.length, failures: records.filter((entry) => !entry.completed).length,
    macroRecallAt5: mean("recallAt5"), top1Relevance: mean("top1Relevant"), hitAt5: mean("hitAt5") };
}
const rankingSchema = z.object({ query: z.string(), status: z.enum(["matched", "no_results"]),
  results: z.array(z.object({ documentId: z.string(), chunkId: z.string(), score: z.number().finite(),
    contentHash: z.string(), documentHash: z.string(), source: z.string() }).passthrough()).max(5) }).passthrough();

export function scoreRetrieval(fixture: RetrievalCase, value: unknown) {
  const result = rankingSchema.parse(value);
  if (result.query !== fixture.query || new Set(result.results.map((hit) => hit.chunkId)).size !== result.results.length
    || (result.status === "matched") !== (result.results.length > 0)) throw new Error("Invalid ranking");
  if (fixture.kind !== "answerable") return { result, metrics: null };
  const found = new Set(result.results.map((hit) => hit.chunkId));
  const relevant = new Set(fixture.relevantChunks);
  const hits = [...relevant].filter((id) => found.has(id));
  return { result, metrics: { recallAt5: hits.length / relevant.size,
    top1Relevant: relevant.has(result.results[0]?.chunkId) ? 1 : 0, hitAt5: hits.length ? 1 : 0,
    labeledChunksFound: hits } };
}

export async function runRetrievalCases(cases: RetrievalCase[], hooks: {
  verify: (mode: RetrievalMode, phase: "before" | "after") => Promise<void>;
  start: (mode: RetrievalMode) => Promise<void>;
  stop: (mode: RetrievalMode) => Promise<void>;
  execute: (mode: RetrievalMode, fixture: RetrievalCase) => Promise<unknown>;
  save: (mode: RetrievalMode, fixture: RetrievalCase, record: Record<string, unknown>) => Promise<void>;
}) {
  const summaries = [];
  for (const mode of modes) {
    await hooks.verify(mode, "before");
    const records: CaseRecord[] = [];
    try {
      await hooks.start(mode);
      for (const fixture of cases) {
        const started = performance.now();
        let record: Record<string, unknown>;
        let metrics: ReturnType<typeof scoreRetrieval>["metrics"] = null;
        let completed = false;
        let candidateCount: number | null = null;
        let status: "matched" | "no_results" | null = null;
        try {
          const scored = scoreRetrieval(fixture, await hooks.execute(mode, fixture));
          metrics = scored.metrics;
          candidateCount = scored.result.results.length;
          status = scored.result.status;
          record = { ...scored, result: { ...scored.result,
            results: scored.result.results.map((hit, index) => ({ ...hit, rank: index + 1 })) }, completed: true };
          completed = true;
        } catch {
          record = { completed: false, failure: "retrieval_failed", metrics: null };
        }
        await hooks.save(mode, fixture, { fixture, ...record, queryWallMs: performance.now() - started });
        records.push({ id: fixture.id, kind: fixture.kind, category: fixture.category, cohort: fixture.cohort,
          completed, candidateCount, status, metrics });
      }
    } finally {
      await hooks.stop(mode);
    }
    await hooks.verify(mode, "after");
    const cohorts = Object.fromEntries(["regression", "expanded", "special"].map((cohort) =>
      [cohort, aggregate(records.filter((entry) => entry.cohort === cohort))]));
    summaries.push({ mode, records, ...aggregate(records), cohorts,
      specialCases: records.filter((entry) => entry.kind !== "answerable") });
  }
  return summaries;
}
