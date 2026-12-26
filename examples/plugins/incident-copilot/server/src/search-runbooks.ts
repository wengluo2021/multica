import { searchInputSchema, type SearchResult } from "../../shared/search.ts";
import { chunkRunbook, type Runbook, type RunbookChunk } from "./runbooks.ts";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const stopWords = new Set([
  "的", "了", "和", "与", "是", "在", "有", "吗", "呢", "请", "帮", "我", "一下", "这个", "那个",
  "什么", "为什么", "怎么", "如何", "是否", "出现", "发生", "现在", "一直", "我们", "需要", "检查",
  "the", "a", "an", "is", "are", "to", "of", "and", "or", "in", "on", "for", "how", "what", "please",
]);

function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase();
}

export function queryTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const segment of segmenter.segment(normalize(query))) {
    if (!segment.isWordLike || stopWords.has(segment.segment)) continue;
    const term = segment.segment;
    if (Array.from(term).length >= 2 || /^\d$/.test(term)) terms.add(term);
  }
  return [...terms];
}

function contains(text: string, term: string): boolean {
  let from = 0;
  while (from < text.length) {
    const index = text.indexOf(term, from);
    if (index < 0) return false;
    const ascii = /^[a-z0-9_]+$/i.test(term);
    if (!ascii || (!/[a-z0-9_]/i.test(text[index - 1] ?? "") &&
      !/[a-z0-9_]/i.test(text[index + term.length] ?? ""))) return true;
    from = index + term.length;
  }
  return false;
}

interface IndexedChunk {
  chunk: RunbookChunk;
  body: string;
  heading: string;
  title: string;
  metadata: string;
}

/** A local demonstration corpus, not an authorization or tenant-isolation layer. */
export function createKeywordSearch(books: Runbook[]) {
  const index: IndexedChunk[] = books.flatMap((book) => chunkRunbook(book))
    .filter((chunk) => chunk.headingPath.length > 1 && chunk.headingPath[1] !== "关联资料")
    .map((chunk) => ({
      chunk,
      body: normalize(chunk.content),
      heading: normalize(chunk.headingPath.slice(1).join(" ")),
      title: normalize(chunk.title),
      metadata: normalize([...chunk.tags, ...chunk.services].join(" ")),
    }));

  return (input: unknown): SearchResult => {
    const { query, limit } = searchInputSchema.parse(input);
    const terms = queryTerms(query);
    const phrase = normalize(query);
    const documentFrequency = new Map(terms.map((term) => [term,
      index.filter((entry) => contains(`${entry.body} ${entry.heading} ${entry.title} ${entry.metadata}`, term)).length,
    ]));
    const ranked = index.map((entry) => {
      let score = 0;
      const matchedTerms: string[] = [];
      for (const term of terms) {
        const weight = (contains(entry.body, term) ? 3 : 0) +
          (contains(entry.heading, term) ? 4 : 0) +
          (contains(entry.title, term) ? 2 : 0) + (contains(entry.metadata, term) ? 1 : 0);
        if (!weight) continue;
        matchedTerms.push(term);
        const idf = Math.log(1 + (index.length + 1) / ((documentFrequency.get(term) ?? 0) + 1));
        score += weight * idf;
      }
      if (matchedTerms.length) {
        score *= matchedTerms.length / terms.length;
        if (contains(entry.body, phrase)) score += 12;
        if (contains(entry.heading, phrase)) score += 12;
        if (contains(entry.title, phrase)) score += 8;
      }
      return { entry, score, matchedTerms };
    }).filter((candidate) => candidate.score > 0)
      .sort((a, b) => b.score - a.score || a.entry.chunk.chunkId.localeCompare(b.entry.chunk.chunkId, "en"));

    const results = ranked.slice(0, limit).map(({ entry: { chunk }, score, matchedTerms }) => ({
      chunkId: chunk.chunkId, documentId: chunk.documentId, title: chunk.title,
      source: chunk.source, headingPath: chunk.headingPath, stepId: chunk.stepId,
      startLine: chunk.startLine, endLine: chunk.endLine,
      startOffset: chunk.startOffset, endOffset: chunk.endOffset,
      content: chunk.content, contentHash: chunk.contentHash, documentHash: chunk.documentHash,
      score: Number(score.toFixed(6)), matchedTerms,
    }));
    return {
      mode: "keyword", query, terms,
      status: results.length ? "matched" : "no_results",
      message: results.length
        ? "以下是关键词匹配资料，仅供排查参考，不能据此确定根因。"
        : "未找到相关排障资料，请补充错误日志、服务名称或转人工处理。",
      results,
    };
  };
}

export type KeywordSearch = ReturnType<typeof createKeywordSearch>;
