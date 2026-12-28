import { createHash } from "node:crypto";
import { searchInputSchema } from "../../shared/search.ts";
import { chunkRunbook, type Runbook } from "./runbooks.ts";
import { createKeywordSearch, queryTerms } from "./search-runbooks.ts";
import { rankedParameters } from "./search-ranked.ts";

export const ablationPlan = {
  version: "retrieval-ablation-v1", suiteVersion: "v2", baseVersion: "v3",
  variants: ["weighted", "bm25", "bm25_filter", "bm25_intent", "bm25_full"] as const,
  fusions: ["interpolation", "rrf_union"] as const,
  limit: 5, poolLimit: 10, rrfK: 60, benchmarkRepetitions: 3,
  note: "Source-only variants; paired fixed-pool fusion replay. Same public development labels; no held-out claim.",
};
export type AblationVariant = typeof ablationPlan.variants[number];
const generic = new Set(["应该", "怎样", "哪些", "什么", "还是", "无法", "可以", "直接", "需要", "时候",
  "进行", "问题", "情况", "是否", "怎么", "如何", "已经", "一直", "还有", "一个"]);
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
function tokens(text: string) {
  const allowed = new Set(queryTerms(text));
  return [...segmenter.segment(text.normalize("NFKC").toLowerCase())]
    .filter((entry) => entry.isWordLike && allowed.has(entry.segment)).map((entry) => entry.segment);
}
function targetSection(query: string) {
  if (/恢复后|修好后|修复后|验收|验证.*恢复|调整.*后/.test(query)) return "恢复验证";
  if (/收集|记录哪些|准备复盘/.test(query)) return "需要收集的信息";
  if (/批准|操作边界|谁应确认|前需要.*评估/.test(query)) return "处理建议与操作条件";
  return undefined;
}

/** Build once from a verified corpus; query paths never inspect labels or fixture IDs. */
export function createAblationIndex(books: Runbook[]) {
  const chunks = books.flatMap((book) => chunkRunbook(book))
    .filter((chunk) => chunk.headingPath.length > 1 && chunk.headingPath[1] !== "关联资料");
  const indexed = chunks.map((chunk) => {
    const words = tokens(`${chunk.content} ${chunk.headingPath.slice(1).join(" ")} ${chunk.title}`);
    const frequencies = new Map<string, number>();
    for (const word of words) frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
    return { chunk, frequencies, length: Math.max(1, words.length),
      filteredLength: Math.max(1, words.filter((word) => !generic.has(word)).length) };
  });
  const df = new Map<string, number>();
  for (const item of indexed) for (const term of item.frequencies.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  const average = indexed.reduce((sum, item) => sum + item.length, 0) / Math.max(1, indexed.length);
  const filteredAverage = indexed.reduce((sum, item) => sum + item.filteredLength, 0) / Math.max(1, indexed.length);
  const weighted = createKeywordSearch(books);
  return (input: unknown, variant: AblationVariant = "bm25_full") => {
    const { query, limit } = searchInputSchema.parse(input);
    if (variant === "weighted") return weighted({ query, limit });
    const filter = variant === "bm25_filter" || variant === "bm25_full";
    const intent = variant === "bm25_intent" || variant === "bm25_full";
    const terms = [...new Set(tokens(query).filter((term) => !filter || !generic.has(term)))];
    const target = intent ? targetSection(query) : undefined;
    const results = indexed.map((item) => {
      let score = 0;
      const matchedTerms: string[] = [];
      for (const term of terms) {
        const tf = item.frequencies.get(term) ?? 0;
        if (!tf) continue;
        matchedTerms.push(term);
        const idf = Math.log(1 + (indexed.length - df.get(term)! + 0.5) / (df.get(term)! + 0.5));
        const length = filter ? item.filteredLength : item.length;
        const avg = filter ? filteredAverage : average;
        score += idf * tf * (rankedParameters.k1 + 1)
          / (tf + rankedParameters.k1 * (1 - rankedParameters.b + rankedParameters.b * length / avg));
      }
      if (target === item.chunk.headingPath[1]) score *= rankedParameters.sectionMultiplier;
      return { ...item.chunk, score, matchedTerms };
    }).filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId, "en")).slice(0, limit);
    return { mode: "keyword" as const, query, terms, status: results.length ? "matched" as const : "no_results" as const,
      message: "Experimental ablation candidates; not semantic support.", results };
  };
}

/** One-entry per-instance cache; scope/source/raw bytes all participate in invalidation. */
export function createAblationCache() {
  let key: string | undefined;
  let index: ReturnType<typeof createAblationIndex> | undefined;
  return (scope: string, books: Runbook[]) => {
    const next = createHash("sha256").update(JSON.stringify({ scope,
      documents: [...books].sort((a, b) => a.documentId.localeCompare(b.documentId, "en"))
        .map((book) => ({ source: book.source, raw: book.raw })) })).digest("hex");
    const started = performance.now();
    const hit = key === next && !!index;
    if (!hit) { index = createAblationIndex(books); key = next; }
    return { index: index!, cacheHit: hit, buildMs: performance.now() - started, key: next };
  };
}

export type PoolHit = { chunkId: string; documentId: string; score: number; [key: string]: unknown };
export function fuseAblationPools(lexical: PoolHit[], original: PoolHit[], strategy: "interpolation" | "rrf_union") {
  const union = new Map(original.map((hit) => [hit.chunkId, hit]));
  const lexicalScores = new Map(lexical.map((hit) => [hit.chunkId, hit.score]));
  const originalScores = new Map(original.map((hit) => [hit.chunkId, hit.score]));
  const lexicalMax = Math.max(...lexicalScores.values(), 1e-12);
  const originalMax = Math.max(...originalScores.values(), 1e-12);
  return [...new Set([...union.keys(), ...lexicalScores.keys()])].map((id) => {
    const hit = union.get(id) ?? lexical.find((entry) => entry.chunkId === id)!;
    const lexicalRank = lexical.findIndex((entry) => entry.chunkId === id) + 1;
    const originalRank = original.findIndex((entry) => entry.chunkId === id) + 1;
    const score = strategy === "interpolation"
      ? rankedParameters.lexicalWeight * (lexicalScores.get(id) ?? 0) / lexicalMax
        + rankedParameters.fusionWeight * (originalScores.get(id) ?? 0) / originalMax
      : (lexicalRank ? 1 / (ablationPlan.rrfK + lexicalRank) : 0)
        + (originalRank ? 1 / (ablationPlan.rrfK + originalRank) : 0);
    return { ...hit, score, ranking: { bm25: lexicalScores.get(id) ?? null, originalRrf: originalScores.get(id) ?? null } };
  }).sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId, "en"));
}
