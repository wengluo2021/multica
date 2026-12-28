import { z } from "zod";
import { searchInputSchema, searchResultSchema } from "./search.ts";
import { vectorSearchResultSchema } from "./vector-search.ts";
import { hybridSearchResultSchema } from "./hybrid-search.ts";

export const retrievalInputSchema = searchInputSchema.extend({
  mode: z.enum(["keyword", "vector", "hybrid"]).default("keyword"),
});
export const retrievalResultSchema = z.discriminatedUnion("mode", [
  searchResultSchema, vectorSearchResultSchema, hybridSearchResultSchema,
]);
export const scopedRetrievalSchema = z.object({
  workspaceId: z.string().uuid(), issueId: z.string().uuid(), result: retrievalResultSchema,
});
export type RetrievalInput = z.infer<typeof retrievalInputSchema>;
