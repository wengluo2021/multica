# Incident Copilot

A Multica incident-assistant plugin with a keyword-search baseline. The panel reads the current issue through
`@multica/plugin-sdk` and invokes the read-only `get_incident` Hook. The service
verifies the signed request and returns the scoped issue ID and scaffold status.
The `search_runbook` Hook searches bundled demonstration runbooks. Vector retrieval,
model generation, persistent drafts and ticket submission are not implemented.

## Build and check

From the repository root, using Node.js 22 and pnpm:

```bash
pnpm install
pnpm --filter @multica/incident-copilot typecheck
pnpm --filter @multica/incident-copilot lint
pnpm --filter @multica/incident-copilot test
pnpm --filter @multica/incident-copilot package
```

The build bundles the SDK into `ui/main.js`, builds the server at
`dist/server/index.mjs`, and copies the publishable files to `dist/plugin/`.
The package command creates `dist/incident-copilot.zip`. Generated files are
ignored by Git. The ZIP contains only the manifest and panel, never service credentials.

## Configure and run

`incident.example.com` is a placeholder. Before publishing, replace the Hook
URL and its matching `net:` scope in `multica.plugin.json` with your service host,
then rebuild the package. The Hook URL must use HTTPS. For server-local
development follow Multica's explicit development-origin and trusted-CA settings
in [Deploy Sentinel](../deploy-sentinel/README.md#running-it-locally).

Publish and install the ZIP in Multica's plugin settings, grant its declared
scopes, and obtain this installation's signing secret. Copy `.env.example` to
`.env` in this plugin directory and fill in the secret. Set both certificate
paths to serve HTTPS directly, or use an HTTPS reverse proxy with the default
loopback HTTP listener. Start the separately operated service:

```bash
pnpm --filter @multica/incident-copilot start
curl http://127.0.0.1:8790/health
```

The curl example assumes the loopback HTTP listener; use the configured HTTPS
URL and trusted CA when TLS is enabled. Health returns `status: ok` and
`stage: scaffold`. Enable the installation, then open an issue's Incident Copilot
panel and click the connection-check button. This requires a working independent
plugin-content origin as well as a reachable Hook service. Building the ZIP does
not install the plugin or start its service.

Both `get_incident` and `search_runbook` use `ui` and `manual` triggers. Neither makes
callbacks, database writes, model calls or external ticket requests. The current
service rejects repeated signatures using an in-memory cache; that cache resets
on restart and is not shared across processes. Add durable replay/operation
tracking before implementing side effects or multiple service instances.

## Runbook parsing and chunk inspection

```bash
pnpm --filter @multica/incident-copilot runbooks:inspect
```

The command sequentially reads the six Markdown files in `runbooks/` and prints
JSON with document IDs, chunk IDs, heading paths, step IDs, line ranges and size
flags. It does not connect to a database or model and does not write an index.

`server/src/runbooks.ts` exports `parseRunbook`, `chunkRunbook` and `loadRunbooks`.
YAML metadata is validated, including unique keys, document IDs, tags and calendar
dates. Numeric error-code tags must be quoted. The parser supports the runbooks'
ATX headings and fenced code blocks; this is a runbook-format parser, not a full
CommonMark implementation (Setext headings and HTML blocks are not interpreted).

Chunks preserve original text with zero-based UTF-16 offsets `[startOffset,
endOffset)`, one-based inclusive line numbers, section ancestry, optional step
IDs, source path, document/content hashes and `markdown-steps-v1` version.
`embeddingText` adds title, service and heading context without changing `content`.
Chunk IDs are deterministic for unchanged structure; section insertion can change
IDs, so later imports must reconcile a document as a whole rather than assume IDs
are permanent across structural edits.

Complete short sections stay intact. Long sections are grouped by paragraphs;
prose above the default 600 Unicode-character limit splits near sentence endings,
with up to the configured 60-character overlap. Lists and fenced code stay atomic;
oversized atomic blocks are explicitly flagged rather than truncated. Character
limits are not token limits: a future embedding adapter must enforce its model's
actual limit, including the added context. Permission metadata and retrieval-time
filtering remain part of the future scoped indexing layer, not this local loader.

The current six files produce 54 chunks, including 18 numbered steps. The source
notice and related-links sections are retained; retrieval can later select which
section types to index. No short-section merging or semantic-similarity splitting
is performed.

## Keyword search

From the repository root:

```bash
pnpm --filter @multica/incident-copilot runbooks:search "支付接口 500"
pnpm --filter @multica/incident-copilot runbooks:search "timeout acquiring a connection"
```

`server/src/search-runbooks.ts` indexes 42 content sections out of the 54 parsed
chunks; document notices and related-link sections are excluded. It uses Node's
`Intl.Segmenter` for Chinese/English words, NFKC/case normalization, stop words,
ASCII word boundaries, field weights, inverse chunk frequency, query coverage
and exact-phrase boosts. This is a deterministic lexical baseline, not BM25 or
semantic search; scores are ranking values, not confidence probabilities.

The Hook accepts `{ "query": "Redis ETIMEDOUT", "limit": 5 }`. Query length is
2–500 characters (JavaScript string length), and the result limit is 1–10.
Results include untouched source content, heading/step, file and line locations,
offsets, hashes, scores and matched terms. No matches return `no_results` with
an explicit message. A partial lexical match does not prove relevance or root cause;
formal retrieval evaluation remains pending.

For hosted Hook calls, set `INCIDENT_COPILOT_DEMO_WORKSPACE_ID` to the workspace
UUID allowed to search this self-authored demo corpus. When unset the search
Hook returns 503; a different signed workspace receives 403. The corpus is loaded
once at startup from `dist/runbooks/`, which the build refreshes sequentially.
Only the bundled public demonstration documents belong here; private project
knowledge requires the future document-level authorization/indexing layer.
The CLI is a local development tool and has no workspace authorization layer.

The existing panel still provides a connection check only. Search is callable
through the declared manual Hook or SDK `multica.hooks.invoke("search_runbook", input)`;
a search form has not been added. Rebuild and publish a new version before using
the updated manifest in an existing installation. ZIP content remains manifest
and panel only; the separately deployed service needs `dist/server/` and
`dist/runbooks/`. The manifest service URL remains a placeholder.

## Database migrations and import

Set `INCIDENT_COPILOT_DATABASE_URL` in the plugin's local `.env` to a PostgreSQL
connection URL targeting `incident_copilot`, and set
`INCIDENT_COPILOT_DEMO_WORKSPACE_ID` to the intended workspace UUID. Credentials
must stay local. The database and vector extension are provisioned separately;
these commands refuse a different database name.

```bash
pnpm --filter @multica/incident-copilot db:migrate
pnpm --filter @multica/incident-copilot runbooks:import
```

Migrations in `server/migrations/` run transactionally, under an advisory lock,
and record SHA-256 checksums in `incident_schema_migration`. Re-running skips
applied migrations; changed or missing applied files fail explicitly. The initial
migration creates `incident_runbook` and `incident_runbook_chunk`, with composite
primary keys scoped by workspace and corpus. No foreign keys or cascades are used.
Future concurrent-index migrations need a separate non-transactional runner;
the current runner is for transactional migrations only. Down SQL is provided
for reviewed manual recovery, not executed automatically by the CLI.

Import is a full synchronization of the bundled `demo-runbooks` corpus for the
configured workspace: it upserts documents and chunks, explicitly removes stale
chunks/documents in that same scope, and commits atomically. Empty corpora and
duplicate document IDs are rejected. Run it only with the complete intended
corpus. Other workspaces/corpora are untouched. Unchanged rows are not rewritten.
The lock currently serializes all plugin migrations/imports, fitting this small
single-server deployment. Each command uses one database connection.

Raw text, embedding input, provenance, hashes and chunk metadata are persisted;
Migration `002_chunk_embedding` adds nullable `vector(512)` storage for the locally
tested BGE ONNX model. A vector must be accompanied by model ID, revision,
quantization, processing version, artifact SHA-256, input hash and timestamp;
the check constraint requires all fields together or all NULL. Input hashes will
identify the actual embedding input, not just the raw body. The future writer
must validate that hash, finite/nonzero vectors and the selected model fingerprint;
the schema alone does not verify model identity or normalize vectors.

Imports preserve vectors for unchanged embedding text and chunking version, and
clear all embedding fields when either changes. Deleted chunks remove their
vectors with the row. The current layout stores one vector per chunk; a model
change requires regeneration and fingerprint filtering, and a dimension change
requires another migration. No approximate-search index is created. The down
migration removes only the added columns/constraint and leaves the shared vector
extension installed. No real corpus vectors have been generated yet.
Search still reads the file corpus, not these database tables. The CLI scripts
run from the source checkout; the plugin ZIP does not contain migration tools.

Database integration tests are opt-in and use random workspace fixtures that are
cleaned up afterward. With a configured database URL, run sequentially:

```bash
INCIDENT_COPILOT_TEST_DATABASE=1 pnpm --filter @multica/incident-copilot test
```

When testing, export the connection URL into the environment as well: the test
command does not automatically read the plugin `.env`. The tests may apply
pending plugin migrations to the configured dedicated database.

| Path | Purpose |
| --- | --- |
| `multica.plugin.json` | Identity, permissions, issue panel and Hook declaration |
| `ui/src/main.ts` | SDK-based issue panel and connection check |
| `shared/incident.ts` | Validated scaffold response contract |
| `server/src/handler.ts` | Health and signed Hook routes |
| `server/src/verify-hook.ts` | Existing Multica HMAC protocol verification |
| `server/src/index.ts` | HTTP/HTTPS process entry |
| `scripts/` | Build and ZIP packaging |

Next integrate scoped pgvector retrieval and the search UI, then versioned draft
storage and `save_draft`. Extend `get_incident` to read persisted data once that
storage exists. Validate the model integration separately before describing the
flow as RAG, and add human-confirmed ticket submission afterward.
