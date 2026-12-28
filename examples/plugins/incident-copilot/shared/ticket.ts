import { z } from "zod";
import { draftSchema, draftScopeSchema } from "./draft.ts";

export const submitTicketInputSchema = z.object({
  approvedVersion: z.number().int().positive().max(2_147_483_647),
  confirmed: z.literal(true),
}).strict();
export const getTicketStatusInputSchema = z.object({}).strict();
export const ticketOperationSchema = z.object({
  id: z.string().uuid(),
  provider: z.literal("local_demo"),
  state: z.enum(["approved", "submitting", "submitted", "needs_reconcile", "failed"]),
  snapshot: draftSchema,
  approvedBy: z.string().uuid(),
  externalId: z.string().min(1).max(200).nullable(),
  providerStatus: z.enum(["open", "closed", "not_found", "unavailable"]).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).superRefine((value, context) => {
  if ((value.state === "submitted") !== (value.externalId !== null)) {
    context.addIssue({ code: "custom", message: "Only submitted operations have an external ID" });
  }
});
export const ticketResponseSchema = draftScopeSchema.extend({
  result: z.discriminatedUnion("status", [
    z.object({ status: z.literal("recorded"), operation: ticketOperationSchema }),
    z.object({ status: z.literal("existing"), operation: ticketOperationSchema }),
    z.object({ status: z.literal("current"), operation: ticketOperationSchema.nullable() }),
    z.object({ status: z.literal("conflict"), currentVersion: z.number().int().positive().nullable() }),
    z.object({ status: z.literal("unavailable") }),
  ]),
});
export type SubmitTicketInput = z.infer<typeof submitTicketInputSchema>;
export type TicketOperation = z.infer<typeof ticketOperationSchema>;
