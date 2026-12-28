import { z } from "zod";
import { adviceInputSchema } from "../../shared/advice.ts";
import { createAdviceService } from "./advice-service.ts";

if (process.argv.length !== 3) throw new Error('Usage: incident:advise "question"');
const input = adviceInputSchema.parse({ query: process.argv[2] });
const workspace = z.string().uuid().parse(process.env.INCIDENT_COPILOT_DEMO_WORKSPACE_ID);
console.log(JSON.stringify(await createAdviceService(workspace)(input), null, 2));
