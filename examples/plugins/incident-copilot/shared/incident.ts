import { z } from "zod";
import { draftSchema } from "./draft.ts";

export const incidentSchema = z.object({
  stage: z.enum(["scaffold", "drafts"]),
  workspaceId: z.string().min(1),
  issueId: z.string().min(1),
  capabilities: z.object({
    retrieval: z.boolean(),
    generation: z.boolean(),
    drafts: z.boolean(),
    tickets: z.boolean(),
  }),
  draft: draftSchema.nullable().optional(),
  failure: z.literal("drafts_unavailable").optional(),
});

export type Incident = z.infer<typeof incidentSchema>;

export function getIncident(workspaceId: string, issueId: string): Incident {
  return {
    stage: "scaffold",
    workspaceId,
    issueId,
    capabilities: { retrieval: false, generation: false, drafts: false, tickets: false },
  };
}
