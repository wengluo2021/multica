import { z } from "zod";
import { searchInputSchema, searchResultSchema } from "./search.ts";

export const hybridSearchInputSchema = searchInputSchema.extend({
  candidates: z.number().int().min(1).max(10).default(10),
  k: z.number().int().min(1).max(1000).default(60),
}).refine((input) => input.candidates >= input.limit, "Candidates must be at least the output limit");

export const hybridSearchResultSchema = z.object({
  mode: z.literal("hybrid"),
  query: z.string(),
  status: z.enum(["matched", "no_results"]),
  message: z.string(),
  k: z.number().int().positive(),
  candidates: z.number().int().positive(),
  branchCounts: z.object({ keyword: z.number().int().nonnegative(), vector: z.number().int().nonnegative() }),
  results: z.array(searchResultSchema.shape.results.element.omit({ matchedTerms: true }).extend({
    score: z.number().finite().positive(),
    ranks: z.object({ keyword: z.number().int().positive().optional(), vector: z.number().int().positive().optional() }),
    keywordScore: z.number().finite().optional(),
    vectorScore: z.number().finite().optional(),
    matchedTerms: z.array(z.string()),
  })),
});
