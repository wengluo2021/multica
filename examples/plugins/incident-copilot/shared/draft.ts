import { z } from "zod";
import { adviceResultSchema } from "./advice.ts";

export const draftContentSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(10_000),
  priority: z.enum(["low", "medium", "high", "urgent"]),
  source: adviceResultSchema.nullable(),
}).strict();
export const saveDraftInputSchema = z.object({
  expectedVersion: z.number().int().min(0).max(2_147_483_646),
  content: draftContentSchema,
}).strict();
export const readDraftInputSchema = z.object({
  version: z.number().int().positive().max(2_147_483_647).optional(),
}).strict();
export const draftSchema = z.object({
  version: z.number().int().positive().max(2_147_483_647),
  content: draftContentSchema,
  updatedBy: z.string().uuid(),
  updatedAt: z.string().datetime(),
});
export const draftScopeSchema = z.object({ workspaceId: z.string().uuid(), issueId: z.string().uuid() });
export const draftResponseSchema = draftScopeSchema.extend({
  result: z.discriminatedUnion("status", [
    z.object({ status: z.literal("saved"), draft: draftSchema }),
    z.object({ status: z.literal("conflict"), current: draftSchema.nullable() }),
    z.object({ status: z.literal("unavailable") }),
  ]),
});
export type DraftContent = z.infer<typeof draftContentSchema>;
export type Draft = z.infer<typeof draftSchema>;
export type DraftScope = z.infer<typeof draftScopeSchema>;
export type SaveDraftInput = z.infer<typeof saveDraftInputSchema>;
