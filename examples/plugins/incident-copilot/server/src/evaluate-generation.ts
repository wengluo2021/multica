import { z } from "zod";
import { adviceResultSchema } from "../../shared/advice.ts";
import { GenerationFailure } from "./generation-error.ts";

export const generationSuiteSchema = z.object({
  version: z.enum(["generation-acceptance-v1", "generation-acceptance-v2", "generation-holdout-v1"]),
  cases: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9-]+$/), category: z.string(),
    query: z.string().min(2).max(500), expectedStatus: z.enum(["suggestions", "insufficient_evidence", "either"]),
    requiredDocuments: z.array(z.string()), excludedDocuments: z.array(z.string()),
    review: z.array(z.string()).min(1) }).strict()).min(1),
}).superRefine((suite, context) => {
  if (new Set(suite.cases.map((entry) => entry.id)).size !== suite.cases.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Duplicate case IDs" });
  }
});

export type GenerationCase = z.infer<typeof generationSuiteSchema>["cases"][number];

export function checkGenerationCase(fixture: GenerationCase, value: unknown) {
  const result = adviceResultSchema.parse(value);
  const ids = new Set(result.evidence.map((entry) => entry.id));
  const docs = new Set(result.evidence.map((entry) => entry.documentId));
  const statements = [...result.advice.candidateCauses, ...result.advice.checks, ...result.advice.conditions];
  return {
    queryMatches: result.query === fixture.query,
    expectedStatus: fixture.expectedStatus === "either" || fixture.expectedStatus === result.advice.status,
    knownReferences: statements.every((entry) => entry.citations.every((id) => ids.has(id))),
    requiredSources: fixture.requiredDocuments.every((id) => docs.has(id)),
    excludedSources: fixture.excludedDocuments.every((id) => !docs.has(id)),
    humanReviewRequired: true as const,
  };
}

export async function runGenerationCases(cases: GenerationCase[], execute: (fixture: GenerationCase) => Promise<unknown>,
  save: (fixture: GenerationCase, record: Record<string, unknown>) => Promise<void>) {
  const summary: { id: string; completed: boolean; automaticPassed: boolean }[] = [];
  for (const fixture of cases) {
    const start = performance.now();
    let record: Record<string, unknown>;
    let passed = false;
    let completed = false;
    try {
      const result = await execute(fixture);
      const checks = checkGenerationCase(fixture, result);
      passed = Object.entries(checks).filter(([key]) => key !== "humanReviewRequired").every(([, value]) => value);
      completed = true;
      record = { result, checks };
    } catch (error) {
      // Deliberately exclude raw exception text, which may contain provider/configuration details.
      record = { failure: error instanceof Error ? error.name : "UnknownError" };
      if (error instanceof GenerationFailure) record.failureCode = error.code;
    }
    await save(fixture, { ...record, wallMs: performance.now() - start,
      humanReview: { status: "pending", checklist: fixture.review } });
    summary.push({ id: fixture.id, completed, automaticPassed: passed });
  }
  return summary;
}
