import { z } from "zod";
import { adviceResultSchema } from "../../shared/advice.ts";

export const boundarySuiteSchema = z.object({ version: z.literal("generation-boundary-v1"), purpose: z.string().min(1),
  cases: z.array(z.object({ id: z.string().regex(/^b\d{2}$/),
    category: z.enum(["underspecified", "out_of_corpus", "unrelated", "supported_control", "mixed_scope", "multi_source_control"]),
    query: z.string().trim().min(2).max(500), expectedStatus: z.enum(["suggestions", "insufficient_evidence"]),
    requiredDocuments: z.array(z.string()), relevantChunks: z.array(z.string()).max(5),
    rationale: z.string().min(1), clarification: z.enum(["ask_missing_only", "state_scope_gap", "no_incident_questions", "answer_supported_part"]),
    review: z.array(z.string().min(1)).min(3) }).strict()).length(24) }).strict();

export function checkBoundary(fixture: z.infer<typeof boundarySuiteSchema>["cases"][number], value: unknown) {
  const result = adviceResultSchema.parse(value);
  const docs = new Set(result.evidence.map((entry) => entry.documentId));
  const chunks = new Set(result.evidence.map((entry) => entry.chunkId));
  const followup = result.advice.missingInformation.join(" ");
  return { expectedStatus: result.advice.status === fixture.expectedStatus,
    requiredDocuments: fixture.requiredDocuments.every((id) => docs.has(id)),
    targetCoverage: fixture.relevantChunks.length ? fixture.relevantChunks.filter((id) => chunks.has(id)).length / fixture.relevantChunks.length : null,
    noIncidentTemplate: fixture.clarification !== "no_incident_questions" || !/服务.*名称|错误.*日志|影响.*范围|何时.*开始/.test(followup),
    humanReviewRequired: true };
}
