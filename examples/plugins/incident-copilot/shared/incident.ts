import { z } from "zod";

export const incidentSchema = z.object({
  stage: z.literal("scaffold"),
  workspaceId: z.string().min(1),
  issueId: z.string().min(1),
  capabilities: z.object({
    retrieval: z.literal(false),
    generation: z.literal(false),
    drafts: z.literal(false),
    tickets: z.literal(false),
  }),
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
