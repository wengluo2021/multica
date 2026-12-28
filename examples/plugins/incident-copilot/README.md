# Incident Copilot

## Generation deadlines and failures

Generation now has a seven-second provider deadline combined with a ten-second
workflow deadline, including response-body reading. The workflow checks the
deadline between stages, cancels local embedding on expiry, and limits database
statements to 1500ms. Connection establishment retains its existing ten-second
limit; connection/cleanup scheduling can extend wall time, so this is not a hard
real-time guarantee. The generation Hook declares 12000ms, below the SDK's 15000ms
wait. Publish/install the new manifest for that Hook budget to take effect.

After authorization, expected advice failures return HTTP 200 with a scoped
`failure` object instead of a success `result`. This is intentional: Multica
discards non-2xx Hook bodies. Codes are `timeout`, `busy`, `not_configured`,
`rate_limited`, `provider_failed`, and `invalid_response`; no provider response
body or credentials are exposed. Invalid inputs, signatures and foreign scopes
retain their HTTP rejection behavior. Callers must check for `failure` even when
the Hook transport succeeds. The panel checks scope, clears results and restores
controls, offering manual retry without automatically making another API call.

Successful results optionally include `timings` in milliseconds: `retrievalMs`,
`generationMs`, `totalMs` (through validation, excluding final cleanup). CLI errors
remain nonzero failures. Older timing/error descriptions below are historical.

## Versioned incident drafts

Run `db:migrate` against the dedicated `incident_copilot` database before starting
the updated server. Migration 003 creates `incident_draft_revision`, keyed by
workspace, issue and version, with no foreign keys. Each save appends an immutable
snapshot containing title, description, priority, optional generated advice and
exact evidence, member ID from the signed invocation and server timestamp.

`save_draft` accepts `{ expectedVersion, content }`; use version 0 for the first
save. `content` has `title`, `description`, `priority` (`low`, `medium`, `high`,
`urgent`) and `source` (a complete advice result or null). The server validates
structure, citation references and operation conditions; it does not certify
semantic correctness or provenance of client-supplied source snapshots. Snapshots
are limited to 48 KiB UTF-8 within the Hook's existing 64 KiB request limit.

A transaction and per-workspace/issue advisory lock serialize first saves and
updates. A stale expected version returns HTTP 200 with
`result: { status: "conflict", current }`, preserving the host bridge's response
body and writing nothing. Success returns `status: "saved"` with the new draft.
Storage errors return `status: "unavailable"`; the save may be uncertain after a
connection failure, so read and compare before retrying. No automatic retry occurs.

`get_incident {}` reads the latest draft; `{ version: 1 }` reads a specific revision.
Missing revisions return null. Both hooks use only host-signed workspace/issue
scope and reject scope overrides in input. The configured demonstration workspace
is required for access. Current supported triggers are member `ui` and `manual`.

The panel reads on mount, edits ticket fields, optionally copies generated advice
into the local description and saves the source snapshot alongside it. Generation
alone does not save. Conflicts preserve local fields, display the remote draft and
block saving until the user explicitly adopts a read version and edits again.
Read-only previews also expose the saved advice/evidence snapshot. Old versions
remain available through `get_incident`; no history picker is implemented yet.

Database tests cover reconnect persistence, immutable history, source retention,
scope separation, rollback and two competing first writers. A built-panel browser
check with a simulated host bridge covers read/save/conflict/adoption. Actual host
installation, screenshots/GIF and motion capture remain pending deployment after
ICP preparation. Drafts do not yet write issue comments or submit tickets; deletion
and retention lifecycle integration remains pending before broader deployment.

## Cited advice generation (provider configuration required)

Evidence selection now uses `incident-advice-v3`. Generation requests ten fused
candidates before selecting up to three. If the question explicitly mentions a
runbook service or full title, only candidates from those matching documents are
eligible. ASCII service names use token boundaries (`myRedisClient` does not count
as `Redis`); multiple mentioned services keep their matching document union.
Within that union, reserve one slot per represented document in ranked order
before filling remaining slots by rank, up to three total. Missing candidate
documents are not fabricated; more than three matching documents can still omit sources.
Matched documents also supply exact applicability and information-collection
sections, in addition to mandatory operation conditions. These extra entries use
the `context` evidence purpose. They are copied without rewriting source text.

If a recognized service has no matching candidate, evidence is empty and generation
returns insufficient evidence without calling the provider. With no explicit
service/title match, selection still uses the first three fused candidates. This
is a narrow lexical routing rule, not general semantic filtering, authorization,
or a tuned relevance threshold. Generic/shared services can match several books;
cross-service dependencies not named in the question may be omitted. Standalone
retrieval rankings are unchanged. More representative quality evaluation remains
necessary. The v3 prompt disallows transferring scenario-specific actions and
asks for evidence-backed collection fields and conditional operation advice.
Collection metrics are observations, not causal evidence. Candidate causes citing
anything other than troubleshooting-step sections are omitted before validation;
unknown references still fail. This conservative section rule is not semantic
entailment checking and may omit explanations from applicability text. Insufficient
evidence always returns neutral service, error, time and impact questions. Raw
provider content is retained separately during evaluation, including omitted causes.

Set `INCIDENT_COPILOT_GENERATION_URL` to a full HTTPS OpenAI-compatible
chat-completions endpoint, `INCIDENT_COPILOT_GENERATION_API_KEY`, and
`INCIDENT_COPILOT_GENERATION_MODEL` in the server environment, alongside retrieval
configuration. The endpoint must support JSON-object responses. No provider or
credentials are supplied by this example. Run:

```bash
pnpm --filter @multica/incident-copilot incident:advise "支付服务拿不到数据库连接，怎么办？"
```

The `generate_advice` Hook and panel button use the same pipeline: hybrid top-three
retrieval, exact source snapshots and each source document's operation conditions,
then a structured generation request. Evidence has request-local E1/E2 identifiers,
source hashes and locations. At most 12 evidence entries and 20,000 serialized
JavaScript characters are accepted; excess fails without truncating prerequisites.
This character budget is not a provider-specific token count.

Local inference finishes and its worker exits before the remote generation call.
One generation job holds the shared model lock; overlapping jobs are rejected.
The provider has a five-second request deadline, no retries, a 128 KiB response
limit and an 1800 output-token request cap. The current Hook timeout is eight
seconds; real provider latency and context compatibility still need validation.
Requests never follow redirects, and provider error bodies are not returned.

Validation checks structure, known evidence references and citations for supplied
operation conditions. It does **not** verify that a statement faithfully follows
the cited text: `citationValidation=references_only` requires human review.
Empty evidence produces an explicit insufficient-evidence result without calling
the generator; irrelevant retrieved neighbors still require model and human
relevance assessment. No drafts, remediation or ticket submission occurs.

Current validation uses a simulated generator, including a real local retrieval
smoke run. No actual generation provider has been configured or verified. Domain
deployment and real host installation remain deferred until ICP preparation is
complete. Earlier implementation-stage descriptions below are historical.

## Task-panel retrieval

The panel now accepts a question, selects `keyword`, `vector` or `hybrid`, and
invokes `search_runbook`. Each result shows original text, source path, heading,
step, line range and the mode-specific score; hybrid results also show branch
ranks. Source text is rendered as text, never executable Markdown/HTML.
Changing the question or mode clears previous citations. Controls are disabled
during a request; malformed, wrong-scope or mismatched-mode responses are rejected.

Hook input is `{ query, limit?, mode? }`; omitted mode remains `keyword` for
existing callers. Responses retain previous top-level result fields and add
`workspaceId`, `issueId`, and `result` for scoped panel validation. Workspace and
issue are taken from the signed host invocation, not client input. Model modes
require the same database/Python/model configuration as the CLI; missing settings
return 503, an overlapping model job returns 409, and other errors return a
generic 500 without exposing configuration. There is no silent mode fallback.

Deploy `dist/server/`, `dist/scripts/` and `dist/runbooks/` together; the Python
worker is copied during build. Model files and Python dependencies are supplied
separately. Configure the actual HTTPS Hook URL and matching scope in the manifest,
rebuild, publish/install the updated ZIP and restart the Hook service. The ZIP
contains the manifest and panel only. The placeholder URL is not deployable.

Verification includes a simulated host bridge driving the bundled panel against
a signed built Hook with the actual local model/database. Actual Multica
installation and public-browser acceptance remain pending; the older stage
descriptions below describe the preceding CLI-only implementation.

A Multica incident-assistant plugin with a keyword-search baseline. The panel reads the current issue through
`@multica/plugin-sdk` and invokes the read-only `get_incident` Hook. The service
verifies the signed request and returns the scoped issue ID and scaffold status.
The `search_runbook` Hook searches bundled demonstration runbooks. Exact vector
retrieval is available through a developer CLI; model generation, persistent drafts
and ticket submission are not implemented.

## Offline document embedding

`runbooks:embed` encodes all stored chunks in the configured demonstration workspace
and `demo-runbooks` corpus, including declaration/link chunks. Retrieval must continue
to exclude non-body sections when selecting candidates. This command does not add
vector search to the Hook or panel.

Configure `INCIDENT_COPILOT_DATABASE_URL`, `INCIDENT_COPILOT_DEMO_WORKSPACE_ID`,
`INCIDENT_COPILOT_EMBEDDING_PYTHON` (the Python venv executable), and
`INCIDENT_COPILOT_EMBEDDING_MODEL_DIR` in the plugin's ignored `.env`, then run from
the repository root:

```bash
pnpm --filter @multica/incident-copilot runbooks:embed
```

Use the existing cached Xenova/bge-small-zh-v1.5 INT8 artifacts (`model.onnx` and
`tokenizer.json`) and install `scripts/embedding-smoke-requirements.txt` in the
Python environment. The worker validates fixed model/tokenizer SHA-256 checksums
and dependency versions before inference. It loads one CPU session, uses one
thread and one document per request, performs CLS pooling and L2 normalization,
and rejects inputs exceeding 512 tokens without truncation. Document inputs have
no query instruction prefix. There is no download or persistent inference service.

Each vector records the model revision, quantization, processing/tokenizer/runtime
fingerprint and SHA-256 of the exact UTF-8 `embedding_text`. Valid matching rows
are skipped, without loading Python if all rows match. Writes compare the current
text and chunking version with the inference snapshot; changed/deleted chunks are
counted as `changed` and cause a nonzero CLI exit so the operator can rerun.
Successful rows commit individually; failures preserve completed rows for resume.
A session advisory lock rejects competing embedding jobs, while corpus imports
can proceed and invalidate vectors as usual. Output summarizes counts, elapsed
time and Python peak RSS when inference ran. Connection credentials are never printed.

## Exact vector-search CLI

With the same four environment variables as offline embedding configured, run:

```bash
pnpm --filter @multica/incident-copilot runbooks:search-vector "支付服务一直拿不到数据库连接，怎么办？" --limit 5
```

The query is trimmed and limited to 2–500 JavaScript characters; `--limit` is an
integer from 1 to 10 (default 5). The BGE query instruction is prepended before
tokenization, and the complete input must fit 512 tokens. The existing pinned
local model encodes one query on one CPU thread and exits when the command ends.
The CLI shares the ingestion advisory lock, rejecting overlapping local model
jobs against this database. A worker also rejects overlapping encode calls.

`search-vector.ts` performs exact cosine-distance ranking over a materialized
candidate set. It filters by the configured workspace and `demo-runbooks` corpus,
all document-model fingerprint fields, current UTF-8 input hash, normalized
vectors and supported chunking version. The same body-selection rule as keyword
search excludes declaration and related-link sections (42 current candidates).
Stable ties use document ID and chunk ID. No migration or ANN index is needed.

Output is JSON with source text, title, step, line/offset locations, hashes,
`distance` (lower is closer), and `score=1-distance` (cosine similarity, not a
probability), plus model information and process metrics. `matched` means
candidates were returned, not that relevance was established. There is no tuned
relevance threshold: unrelated questions can still return neighbors. `no_results`
means the scope contains no eligible vectors, not a semantic out-of-scope judgment.

This CLI is a developer tool using server-side configuration, not end-user
authentication. The Hook and panel still use the existing keyword flow. RRF is
available through the hybrid CLI below;
automatic semantic rejection, generation and hosted model service remain pending.

## RRF hybrid-search CLI

Using the same environment configuration as vector search, run:

```bash
pnpm --filter @multica/incident-copilot runbooks:search-hybrid "Redis ETIMEDOUT" --limit 5 --candidates 10 --k 60
```

The query is encoded once using the pinned local model. After inference, a
read-only repeatable-read transaction reads both branches from one database
snapshot. Keyword search reconstructs the existing weighted index from scoped
stored Markdown and verifies candidate hashes against persisted chunks. Vector
search then runs sequentially. The CLI shares the local-model advisory lock
with ingestion and vector search. It starts no persistent worker.

Each branch returns up to `--candidates` entries (1–10, default 10, at least
`--limit`). RRF adds `1 / (k + rank)` for each branch where a document/chunk identity
appears, counting each identity once per branch; absent branches contribute zero.
`--k` is an integer from 1 to 1000 (default 60), distinct from the result limit.
Stable ties use document ID then chunk ID. Defaults are not quality-tuned.
Keyword scoring remains the existing baseline, not BM25.

Output includes RRF `score`, per-branch `ranks`, `keywordScore`, `vectorScore`,
matched terms, branch counts and original source locations. An empty branch is
supported; a branch error fails the command instead of silently returning an
empty list. There is no relevance threshold: unrelated questions can still return
vector-only results. The Hook and panel remain keyword-only; comparative
evaluation is pending.

## Build commands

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
# Persistent local ticket adapter and panel submission (2026-12-27)

The `local_demo` adapter now creates persistent simulation tickets in
`incident_local_ticket` (migration `005_local_ticket`) and reads their open/closed
status. IDs start with `LOCAL-`; this is a local simulation, not Jira or another
external integration. No external ticket credentials are configured. Apply
`pnpm --filter @multica/incident-copilot db:migrate` with the dedicated plugin
database configuration before running the rebuilt service.

`submit_ticket` approves the current revision, atomically claims its operation,
then calls the adapter outside the approval transaction. Repeated requests return
the existing record without another create call. Provider operations receive a
three-second cancellation signal; the local adapter checks it around queries and
uses a 1500ms statement timeout. Connection establishment and cleanup may extend
wall-clock time, so this is not a strict three-second total deadline.

Ambiguous creation failures become `needs_reconcile`; only definitive rejection
becomes `failed`. `get_ticket_status` reads the provider's bound ID or finds an
uncertain result by the scoped operation correlation key. A found result is
persisted as `submitted`; a missing result stays uncertain and does not trigger
another create. Provider query failure preserves the ledger and reports
`providerStatus: unavailable`. A successful query reports `open` or `closed`;
`not_found` never proves that creation did not occur. The simulated provider also
enforces its correlation key locally; this does not promise idempotency for
future external providers. An orphaned `approved` record is not automatically
dispatched later; it requires operator review. Terminal failure retry and manual
reconciliation controls remain unimplemented.

The panel explicitly labels the provider as a local simulation. Save the draft,
review its content and citations, check the confirmation, then create the ticket.
Editing or adopting another revision clears confirmation; unsaved or conflicting
drafts cannot submit. Failed/uncertain responses require a status read before
further action. Opening the panel queries the existing ledger and ticket. The
approved snapshot and local ID remain visible independently of subsequent edits.
`capabilities.tickets` now indicates local ticket availability, not external
integration. Status and snapshot areas reserve their height as content changes.

Validation: 54 serial tests passed with database tests enabled and no skips,
including concurrent creation count, reconnect reads, lost-response reconciliation,
definitive rejection and uncertain timeout. Plugin typecheck, lint and build
passed. A browser test of the built panel with a simulated host bridge verified
confirmation reset, uncertain submission, status recovery and duplicate prevention;
with a local screenshot retained during validation. This is not
actual host installation acceptance. Public deployment, installed-host screenshots,
GIF/motion capture, retention cleanup and current issue-state callback validation
remain pending. The complete local demonstration path is ready for formal
keyword/vector/hybrid comparison before final presentation materials.

## Earlier approval-only stage

`submit_ticket` now accepts only `{ "approvedVersion": 1, "confirmed": true }`.
`get_ticket_status` accepts `{}`. Both hooks accept signed member `ui`/`manual`
invocations and use the host workspace/issue scope plus the configured demonstration
workspace. Scope overrides, provider IDs and client-supplied submission outcomes
are rejected. Authorization relies on the host's permission-checked signed
invocation; no fresh issue callback or `in_review` status check is implemented.

Migration `004_ticket_operation` adds a dedicated ledger without foreign keys or
cascades. The business key is `(workspace_id, issue_id, provider)`; the current
provider is explicitly `local_demo`. The operation UUID is the stable correlation
key for a future adapter. Approval locks the same scope as draft saves, verifies
the latest revision, and freezes the entire draft snapshot with approver and
server timestamps. Later draft edits cannot change that snapshot. Repeated
approvals return the existing operation, even if another revision was saved.

The scoped response contains `result.status`: `recorded`, `existing`, `current`,
`conflict` (with `currentVersion`), or `unavailable`. `recorded` means approval
was persisted, not that a ticket was created. Read returns `operation: null`
when there is no ledger entry. Business failures use HTTP 200 so the host bridge
preserves them; identity/input/scope errors retain HTTP rejection statuses.
An `unavailable` write may have committed: read the ledger before another action.

States are `approved -> submitting -> submitted | needs_reconcile | failed`.
The internal adapter boundary uses a conditional UPDATE to claim an approved
operation; only its winner may create a ticket. Completion requires the same
scope, operation ID and `submitting` state. Only `submitted` may contain an
external ID. A scoped read converts submissions older than two minutes to
`needs_reconcile`, never to a new creation attempt. Two minutes exceeds the
platform's maximum 30-second hook budget. No transition from failed or uncertain
work back to submitting is exposed; reconciliation and explicit retry remain
future adapter work.

This stage implements approval and the ledger only. There is no provider call,
ticket creation, external status query or panel submit button yet. The existing
`capabilities.tickets: false` continues to describe external ticket capability.
The hooks require rebuilding and publishing/installing the new manifest; actual
host acceptance is pending deployment. Retention/deletion integration is also
pending. Plugin features remain default-off, so these development details are
kept here rather than in product documentation.
## Serial retrieval evaluation

Run `pnpm --filter @multica/incident-copilot retrieval:eval` to compare keyword,
vector and hybrid using the frozen v1 suite. The runner verifies database corpus,
model artifacts and runtime versions, writes every ranking before advancing and
reports labeled-fragment metrics separately from unsupported queries. See
[evaluation instructions](evals/README.md) for configuration, artifacts and timing
boundaries. Generation is disabled for this comparison.
## Expanded demonstration runbooks

The active corpus now contains 50 authored runbooks (44 additions plus the original
six), producing 450 chunks and 350 eligible body candidates. See the
[catalog and evaluation boundary](evals/corpus-50.md). Database import, expanded
embedding and the new evaluation suite remain pending; v1 still evaluates its
original six documents. File-backed keyword search loads all active files.
## Versioned evaluation entry point

Use `pnpm --filter @multica/incident-copilot retrieval:check-freeze --version v2`
to check the frozen 100-question/50-document file inputs, and
`pnpm --filter @multica/incident-copilot retrieval:eval --version v2` to execute
when database import and embedding are complete. The default remains v1.
V2 reports overall metrics, regression/expanded cohorts and special candidates
separately. See [evaluation instructions](evals/README.md). File verification and
synthetic tests do not imply that actual v2 retrieval has run.
