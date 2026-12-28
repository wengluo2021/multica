import type { Client } from "pg";
import { searchInputSchema } from "../../shared/search.ts";
import { chunkRunbook, type Runbook } from "./runbooks.ts";
import { queryTerms } from "./search-runbooks.ts";
import { searchHybrid } from "./search-hybrid.ts";

export const rankedParameters = { k1: 1.2, b: 0.75, lexicalWeight: 0.65,
  fusionWeight: 0.35, sectionMultiplier: 1.6, poolLimit: 10 };
const generic = new Set(["应该", "怎样", "哪些", "什么", "还是", "无法", "可以", "直接", "需要", "时候",
  "进行", "问题", "情况", "是否", "怎么", "如何", "已经", "一直", "还有", "一个"]);
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
function tokens(text: string) {
  const allowed = new Set(queryTerms(text).filter((term) => !generic.has(term)));
  return [...segmenter.segment(text.normalize("NFKC").toLowerCase())]
    .filter((entry) => entry.isWordLike && allowed.has(entry.segment)).map((entry) => entry.segment);
}

function section(query: string) {
  if (/恢复后|修好后|修复后|验收|验证.*恢复|调整.*后/.test(query)) return "恢复验证";
  if (/收集|记录哪些|准备复盘/.test(query)) return "需要收集的信息";
  if (/批准|操作边界|谁应确认|前需要.*评估/.test(query)) return "处理建议与操作条件";
  return undefined;
}

/** Experimental ranking only; no labels, query IDs, provider requests or refusal threshold. */
export function createRankedSearch(books: Runbook[]) {
  const chunks = books.flatMap((book) => chunkRunbook(book))
    .filter((chunk) => chunk.headingPath.length > 1 && chunk.headingPath[1] !== "关联资料");
  const indexed = chunks.map((chunk) => {
    const words = tokens(`${chunk.content} ${chunk.headingPath.slice(1).join(" ")} ${chunk.title}`);
    const frequencies = new Map<string, number>();
    for (const word of words) frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
    return { chunk, frequencies, length: Math.max(1, words.length) };
  });
  const average = indexed.reduce((sum, item) => sum + item.length, 0) / Math.max(1, indexed.length);
  return (input: unknown) => {
    const { query, limit } = searchInputSchema.parse(input);
    const terms = [...new Set(tokens(query))];
    const target = section(query);
    const ranked = indexed.map(({ chunk, frequencies, length }) => {
      let score = 0;
      const matchedTerms = [];
      for (const term of terms) {
        const tf = frequencies.get(term) ?? 0;
        if (!tf) continue;
        matchedTerms.push(term);
        const df = indexed.filter((item) => item.frequencies.has(term)).length;
        const idf = Math.log(1 + (indexed.length - df + 0.5) / (df + 0.5));
        score += idf * tf * (rankedParameters.k1 + 1)
          / (tf + rankedParameters.k1 * (1 - rankedParameters.b + rankedParameters.b * length / average));
      }
      if (target === chunk.headingPath[1]) score *= rankedParameters.sectionMultiplier;
      return { ...chunk, score, matchedTerms };
    }).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId, "en"));
    return { mode: "keyword" as const, query, terms, status: ranked.length ? "matched" as const : "no_results" as const,
      message: "实验性BM25候选，词面匹配不保证语义支持。", results: ranked.slice(0, limit) };
  };
}

export async function searchRankedHybrid(client: Client, workspace: string, corpus: string,
  input: unknown, encode: (text: string) => Promise<unknown>) {
  const { query, limit } = searchInputSchema.parse(input);
  let lexical: ReturnType<ReturnType<typeof createRankedSearch>> | undefined;
  const fusion = await searchHybrid(client, workspace, corpus, { query, limit: 10, candidates: 10, k: 60 }, encode,
    (_result, books) => { lexical = createRankedSearch(books)({ query, limit: 10 }); });
  if (!lexical) throw new Error("Missing ranked snapshot");
  const union = new Map(fusion.results.map((hit) => [hit.chunkId, hit]));
  const lexicalScores = new Map(lexical.results.map((hit) => [hit.chunkId, hit.score]));
  const fusionScores = new Map(fusion.results.map((hit) => [hit.chunkId, hit.score]));
  const lexicalMax = Math.max(...lexicalScores.values(), 1e-12);
  const fusionMax = Math.max(...fusionScores.values(), 1e-12);
  const results = [...new Set([...union.keys(), ...lexicalScores.keys()])].map((id) => {
    const hit = union.get(id) ?? lexical!.results.find((entry) => entry.chunkId === id)!;
    return { ...hit, score: rankedParameters.lexicalWeight * (lexicalScores.get(id) ?? 0) / lexicalMax
      + rankedParameters.fusionWeight * (fusionScores.get(id) ?? 0) / fusionMax,
    ranking: { bm25: lexicalScores.get(id) ?? null, originalRrf: fusionScores.get(id) ?? null } };
  }).sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId, "en")).slice(0, limit);
  return { ...fusion, results, message: "实验性BM25与RRF候选重排，分数不代表语义支持或概率。" };
}
