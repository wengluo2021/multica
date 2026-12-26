import { z } from "zod";

export const searchInputSchema = z.object({
  query: z.string().trim().min(2).max(500),
  limit: z.number().int().min(1).max(10).default(5),
}).strict();

export const searchResultSchema = z.object({
  mode: z.literal("keyword"),
  status: z.enum(["matched", "no_results"]),
  query: z.string(),
  terms: z.array(z.string()),
  message: z.string(),
  results: z.array(z.object({
    chunkId: z.string(),
    documentId: z.string(),
    title: z.string(),
    source: z.string(),
    headingPath: z.array(z.string()),
    stepId: z.string().optional(),
    startLine: z.number().int(),
    endLine: z.number().int(),
    startOffset: z.number().int(),
    endOffset: z.number().int(),
    content: z.string(),
    contentHash: z.string(),
    documentHash: z.string(),
    score: z.number(),
    matchedTerms: z.array(z.string()),
  })),
});

export type SearchResult = z.infer<typeof searchResultSchema>;
