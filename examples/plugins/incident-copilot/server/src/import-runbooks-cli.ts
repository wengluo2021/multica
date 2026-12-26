import { fileURLToPath } from "node:url";
import { z } from "zod";
import { connectDatabase } from "./database.ts";
import { loadRunbooks } from "./runbooks.ts";
import { importRunbooks } from "./import-runbooks.ts";

const workspaceId = z.string().uuid().parse(process.env.INCIDENT_COPILOT_DEMO_WORKSPACE_ID);
const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
const client = await connectDatabase();
try {
  console.log(JSON.stringify(await importRunbooks(client, workspaceId, "demo-runbooks", books)));
} finally {
  await client.end();
}
