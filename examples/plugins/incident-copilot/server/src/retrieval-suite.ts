import { parseArgs } from "node:util";
import { z } from "zod";

const caseFields = {
  category: z.string().min(1), query: z.string().trim().min(2).max(500),
  kind: z.enum(["answerable", "underspecified", "no_evidence"]),
  relevantChunks: z.array(z.string()).max(5), rationale: z.string().min(1),
};
export const v1SuiteSchema = z.object({ version: z.literal(1), suite: z.literal("demo-retrieval-v1"),
  purpose: z.string().min(1), cases: z.array(z.object({ ...caseFields,
    id: z.string().regex(/^r\d{2}$/) }).strict()).length(15) }).strict();
export const v2SuiteSchema = z.object({ version: z.literal(2), suite: z.literal("demo-retrieval-v2"),
  purpose: z.string().min(1), cases: z.array(z.object({ ...caseFields,
    id: z.string().regex(/^r\d{3}$/), cohort: z.enum(["regression", "expanded", "special"]),
    category: z.enum(["exact_error", "paraphrase", "differentiation", "collection", "conditions", "recovery",
      "multi_source", "underspecified", "out_of_corpus", "unrelated"]) }).strict()).length(100) }).strict();
export const retrievalSuiteSchema = z.discriminatedUnion("version", [v1SuiteSchema, v2SuiteSchema]);
export type RetrievalCase = (z.infer<typeof v1SuiteSchema>["cases"][number]
  | z.infer<typeof v2SuiteSchema>["cases"][number]) & { cohort?: "regression" | "expanded" | "special" };
export type RetrievalVersion = "v1" | "v2" | "v3";

export function retrievalOptions(args: string[], allowOutput = true) {
  const parsed = parseArgs({ args, allowPositionals: true, options: { version: { type: "string", default: "v1" } } });
  if (parsed.positionals.length > (allowOutput ? 1 : 0)) throw new Error("Unexpected positional arguments");
  return { version: z.enum(["v1", "v2", "v3"]).parse(parsed.values.version), output: parsed.positionals[0] };
}
