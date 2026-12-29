import { z } from "zod";
import { searchInputSchema, searchResultSchema } from "./search.ts";

export const adviceInputSchema = searchInputSchema.pick({ query: true });
export const evidenceSchema = searchResultSchema.shape.results.element.omit({ score: true, matchedTerms: true }).extend({
  id: z.string().regex(/^E[1-9]\d*$/),
  purpose: z.enum(["retrieved", "conditions", "context"]),
});
const citedStatement = z.object({
  text: z.string().trim().min(1).max(2000),
  citations: z.array(z.string().regex(/^E[1-9]\d*$/)).min(1).max(12),
}).strict();
export const generatedAdviceSchema = z.object({
  status: z.enum(["suggestions", "insufficient_evidence"]),
  summary: z.string().trim().min(1).max(2000),
  candidateCauses: z.array(citedStatement).max(8),
  checks: z.array(citedStatement).max(10),
  conditions: z.array(citedStatement).max(8),
  missingInformation: z.array(z.string().trim().min(1).max(500)).max(10),
}).strict().superRefine((value, context) => {
  if (value.status === "suggestions" && !value.checks.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Suggestions require cited checks" });
  }
  if (value.status === "insufficient_evidence" && (!value.missingInformation.length
    || value.checks.length || value.candidateCauses.length || value.conditions.length)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Insufficient evidence must request information without recommendations" });
  }
});
export const adviceResultSchema = z.object({
  query: z.string(), advice: generatedAdviceSchema,
  evidence: z.array(evidenceSchema).max(12),
    model: z.string(), promptVersion: z.enum(["incident-advice-v1", "incident-advice-v2", "incident-advice-v3", "incident-advice-v4", "incident-advice-v5", "incident-advice-v6", "incident-advice-v7", "incident-advice-v8"]),
  citationValidation: z.literal("references_only"),
  timings: z.object({ retrievalMs: z.number().nonnegative(), generationMs: z.number().nonnegative(),
    totalMs: z.number().nonnegative() }).optional(),
});
export const scopedAdviceSchema = z.object({
  workspaceId: z.string().uuid(), issueId: z.string().uuid(), result: adviceResultSchema,
});
export type Evidence = z.infer<typeof evidenceSchema>;
