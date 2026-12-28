import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createHandler } from "./handler.ts";
import { fileURLToPath } from "node:url";
import { loadRunbooks } from "./runbooks.ts";
import { createKeywordSearch } from "./search-runbooks.ts";
import { createModelSearch } from "./retrieval-service.ts";
import { createAdviceService } from "./advice-service.ts";
import { createDraftService } from "./drafts.ts";
import { createTicketService } from "./tickets.ts";

const host = process.env.INCIDENT_COPILOT_HOST || "127.0.0.1";
const port = Number(process.env.INCIDENT_COPILOT_PORT || 8790);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid INCIDENT_COPILOT_PORT");
const cert = process.env.MULTICA_HOOK_TLS_CERT;
const key = process.env.MULTICA_HOOK_TLS_KEY;
if (Boolean(cert) !== Boolean(key)) throw new Error("Set both MULTICA_HOOK_TLS_CERT and MULTICA_HOOK_TLS_KEY");
const workspaceId = process.env.INCIDENT_COPILOT_DEMO_WORKSPACE_ID;
const searchOptions = workspaceId ? {
  workspaceId,
  drafts: process.env.INCIDENT_COPILOT_DATABASE_URL ? createDraftService() : undefined,
  tickets: process.env.INCIDENT_COPILOT_DATABASE_URL ? createTicketService() : undefined,
  advise: createAdviceService(workspaceId,
    fileURLToPath(new URL("../scripts/embedding-worker.py", import.meta.url))),
  modelSearch: createModelSearch(workspaceId,
    fileURLToPath(new URL("../scripts/embedding-worker.py", import.meta.url))),
  search: createKeywordSearch(await loadRunbooks(fileURLToPath(new URL("../runbooks/", import.meta.url)))),
} : undefined;
const handler = createHandler(process.env.MULTICA_SIGNING_SECRET || "", searchOptions);
const server = cert && key
  ? createHttpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, handler)
  : createHttpServer(handler);

server.on("error", (error) => {
  console.error("Incident Copilot server failed:", error.message);
  process.exitCode = 1;
});
server.listen(port, host, () => {
  console.log(`Incident Copilot scaffold listening on ${cert ? "https" : "http"}://${host}:${port}`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => { server.close(); });
}
