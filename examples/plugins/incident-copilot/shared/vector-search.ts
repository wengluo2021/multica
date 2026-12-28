import { z } from "zod";
import { searchResultSchema } from "./search.ts";

export const vectorSearchResultSchema = z.object({
  mode: z.literal("vector"),
  status: z.enum(["matched", "no_results"]),
  query: z.string(),
  message: z.string(),
  results: z.array(searchResultSchema.shape.results.element.omit({ matchedTerms: true }).extend({
    score: z.number().finite().min(-1).max(1),
    distance: z.number().finite().min(0).max(2),
  })),
});

export type VectorSearchResult = z.infer<typeof vectorSearchResultSchema>;
