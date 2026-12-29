# Evaluation inputs

## Vector engine comparison

`retrieval:benchmark-milvus` compares the existing pgvector path with a temporary
Milvus Standalone service using the same corpus and query vectors. See the
[benchmark and reproduction steps](milvus-exact-benchmark.md).

## Advice v7 holdout

The same scenarios are now a [v8 routing regression suite](generation-v8-routing.md).
Use the recorded v7 runs for the pre-change holdout results.

`pnpm --filter @multica/incident-copilot generation:eval --holdout` runs the
[12 pre-labeled new scenarios](generation-holdout.v1.json) on advice v7 with
the frozen 50-document corpus. See the [case-by-case review](generation-holdout.v1-review.md):
the first run delivered 3/12; the second delivered 11/12, passed automatic
checks on 7/12, and met the review criteria on 6/12. The two runs remain
separate. These observations do not establish general accuracy.

Add `--diagnostics` to record candidate replay, evidence selection, and timing
milestones. The [diagnostic report](generation-v7-diagnostics.md) traces all four
missing sources to pre-prompt routing and three observed timeouts to the wait
for HTTP response headers.

Advice v7 adds explicit required-condition IDs to generation requests (including
conceptual questions), with unchanged strict output validation, and excludes
subsystem/causal examples from first-stage clarification. Boundary run
`boundary-incident-advice-v7-2026-12-28T15-14-45-712Z/` delivered/passed 24/24;
regression `generation-incident-advice-v7-2026-12-28T15-17-00-683Z/` passed 12/12.
Assistant review finds b02/b06 leading examples removed and b19 conditions retained;
b06 still repeats error-observation questions. One observed development-set pass
does not establish stable delivery, semantic accuracy or held-out generalization.

Advice v6 boundary run: `boundary-incident-advice-v6-2026-12-28T14-55-33-079Z/`.
Mode-first generation instructions and a pre-filter rejection of inconsistent
insufficient responses retain all structure/condition safeguards. Clarification
is staged and limited to three neutral questions when subtype is unknown.
23/24 delivered; b05 repaired in this observation, but b19 omitted conditions and
was rejected. b02/b06 remain partly leading. Twelve-case automatic regression
`generation-incident-advice-v6-2026-12-28T15-00-02-990Z/` passed 12/12. Separate
reviews preserve partial outcomes; no full boundary acceptance or holdout claim.

## Boundary execution and v5 repair

`pnpm --filter @multica/incident-copilot generation:boundary` runs the fixed
24-case boundary suite with complete source/response capture and existing corpus
and model checks. Per-case `boundaryChecks` retain status, document presence,
target-fragment coverage and a narrow regex incident-template check; summaries
now aggregate these checks and a failed template check causes nonzero exit.
This is not a semantic judge: missing-only followups and scope correctness still
require source review. A null target coverage is not a failure for unsupported
questions. The ordinary twelve-case suite remains `generation:eval --version v2`.

v4 baseline `boundary-incident-advice-v4-2026-12-28T14-05-11-314Z/`: 24 delivered,
21 old automatic passes, plus four template failures; b02/b06 wrong status and
b23 missing DB evidence. v5 `boundary-incident-advice-v5-2026-12-28T14-18-26-905Z/`:
23 delivered/23 automatic passes; b05 rejected inconsistent insufficient status
with actions. Everyday templates removed and required-source controls pass,
but over-specific followup/routing remains. Original twelve-case regression
`generation-incident-advice-v5-2026-12-28T14-27-45-020Z/` passes 12 automatic checks.
All baselines and raw captures retained, labels unchanged, no held-out claim.

## New boundary acceptance set

[`generation-boundary.v1.json`](generation-boundary.v1.json) fixes 24 new boundary
questions: 6 underspecified, 4 unsupported technical, 4 unrelated, 6 supported
controls, 2 mixed-scope and 2 multi-source controls. It specifies expected status,
source targets, rationale and context-sensitive clarification review. See
[provenance and input hash](generation-boundary.v1.md). Source validation passed;
no routing/search/model execution has been performed for this set. The current
generation CLI needs an explicit adapter for its richer schema before execution.

Evidence-selection repair rerun: `results/generation-v2-2026-12-28T13-36-00-576Z/`
uses unchanged 12-case v2 inputs with implementation `incident-advice-v4`.
12 delivered/12 automatic passes; the separate review records actual semantic
improvements and remaining wrong-topic/clarification cases. Source selection now
uses lexical topic routing within mentioned services and same-snapshot expansion
of diagnostic steps; operation-condition validation remains strict. This changes
generation evidence only, not frozen standalone retrieval algorithms. Automatic
passes are not semantic accuracy. The original rejected baseline remains intact.

## Fifty-document generation acceptance v2

`pnpm --filter @multica/incident-copilot generation:eval --version v2` selects
`generation-cases.v2.json` (12 fixed cases). Default v1 and positional output
usage remain supported. V2 verifies the complete 50-document database before and
after, verifies embedding model/tokenizer artifacts, records generation source
hashes and checks suite/code drift at completion. It uses current product
retrieval/advice, not the experimental BM25 cache. Per-case evidence, messages,
raw final model content, delivered result or sanitized failure and review criteria
are saved. No reasoning content or credentials are captured.

Baseline `results/generation-v2-2026-12-28T13-12-14-702Z/`: 12 attempts, 9 delivered,
8 automatic passes; three captured final responses rejected for missing condition
citations, and proxy-stages lacks its required source. The separate review covers
all cases, including contamination and omissions in automatically passing answers.
This is not semantic accuracy. Suite/code end-drift checks were added after that
baseline run and are not claimed as already run for it. Database before/after
checks did pass. Repair source selection under a new implementation/prompt
version; retain this baseline and never remove safeguards just to improve scores.

## Cached experimental end-to-end path

`pnpm --filter @multica/incident-copilot retrieval:benchmark` exercises the dedicated
cached experimental search path against immutable v3. It runs three paired rounds
of 100 questions for keyword and hybrid, alternating arm order, with fresh caches
per round and actual DB reads/query embedding. Full result arrays must deep-match
before a pair is retained; input/source/corpus drift or failures abort. Index
build, first-query and warm-hit timing are retained separately. Model startup and
connection creation, comparison and artifact writes are outside query timing.
Scope/corpus/raw source bytes invalidate the one-entry per-instance cache.

Completed run: `results/cache-e2e-2026-12-28T12-50-06-374Z/`, 600 identical pairs
(1200 actual calls), keyword 72.90→14.02 ms and hybrid 116.37→53.35 ms averaged
over three rounds including first builds. Warm cached means 13.18/52.59 ms.
These are local cached-workload measurements, not cold-start guarantees.
The prior `cache-e2e-2026-12-28T12-48-48-195Z/` attempt timed out and is incomplete.
Product defaults and v3 frozen algorithms remain unchanged; the benchmark is the
explicit entry point for this new cached experimental service.

## Component ablation and cached ranking

Run `pnpm --filter @multica/incident-copilot retrieval:ablate` with the same local
database/model configuration. It verifies v3/v2 frozen inputs and the actual corpus,
checks model artifacts, builds a scope/content-keyed term-statistic cache, and
compares exact v3 rankings across 100 queries in three paired timing rounds.
Index build, cached query time and actual pool acquisition time are separate.
It then retrieves each original RRF top10 once and serially evaluates 14 fixed
variants: weighted baseline, BM25 2x2 filter/intent matrix, original RRF baseline,
and interpolation/RRF-union for each BM25 variant. Every question saves actual
pools and all variant scores/results before proceeding. Errors abort and mark
the run incomplete; they are not silently omitted. The plan and source hashes
are recorded and source/input drift checked at completion. No labels are consumed
by the ranking code. This is offline paired fusion replay, not 1400 independent
model calls or comparable end-to-end latency measurements.

Executed: `results/ablation-v1-2026-12-28T12-25-05-530Z/`. The separate review
records component tradeoffs and three-round performance. Cached full BM25 exactly
matches v3 scores/ranks; query-stage average 0.84 ms versus 61.25 ms including
reference rebuild, with an 85.04 ms initial optimized build. Actual pool retrieval
still averages 54.47 ms. Filtering and intent both lower lexical recall in this
set; no tested fusion improves original RRF's top1. Product defaults remain intact.

## Experimental v3 ranking

`retrieval:check-freeze --version v3` and `retrieval:eval --version v3` reuse the
exact v2 questions/labels and corpus. V3 config pins the v2 config SHA256 and a
separate ranking implementation. Keyword uses BM25, generic-word filtering and
section-intent weighting; hybrid blends normalized BM25 and original RRF scores
over their top10 union (up to 20 candidates); vector stays unchanged. Resolved
config and the base v2 file are both saved with the run. It is an explicit
development experiment, not the product search default or a held-out test.

Executed run: `results/retrieval-v3-2026-12-28T11-40-46-574Z/`, 300/300 completed.
Hybrid recall rose 88.45%→89.02%, top1 fell 66/88→63/88 and mean time rose
52.78→116.32 ms. Keyword recall fell 87.88%→85.42%. Review documents improvements
and regressions; this candidate is not promoted to product search. Semantic
refusal remains unresolved. See the separate run review for scope and limitations.

Latest executed run (2026-12-28): `results/retrieval-v2-2026-12-28T11-07-08-140Z/`
contains 300 completed real retrievals over 50 imported documents and 450 verified
vectors. Six before/after snapshots match. See its separate `review.md` for
cohort results, selected failure analysis and limitations; independent human
review remains pending. The original six-document database snapshot including
vectors is saved locally in `results/corpus-before-v2-2026-12-28T11-04-04-471Z/`.
Both directories are Git-ignored and need independent backup. V1 file validation
still succeeds; v1 execution against the now-expanded demo corpus rejects the
corpus mismatch by design. Earlier readiness notes below describe prerequisites
and historical preparation, not the current completed import/embedding state.

## Source-annotated v2 questions

[`retrieval-cases.v2.json`](retrieval-cases.v2.json) contains 100 questions for all
50 documents: 88 answerable, 6 underspecified and 6 no-evidence. Twelve original
answerable cases retain their v1 targets for regression; 76 expanded-scope cases
cover new subjects and additional tasks. There are 12 multi-source questions.
See [annotation provenance and limitations](retrieval-annotations.v2.md). A
structural test checks source references and coverage without executing rankings.
Independent review and actual database/model readiness verification remain pending.
The versioned evaluator supports v2; default invocation continues to select v1.

```bash
pnpm --filter @multica/incident-copilot retrieval:check-freeze --version v2
pnpm --filter @multica/incident-copilot retrieval:eval --version v2
```

`retrieval-config.v2.json` freezes 100 questions, 50 source files, 450 chunks/350
body candidates, algorithm fingerprints and model identity. Parameters remain
top5, 10 branch candidates, RRF k=60, one repetition, serial, generation disabled.
File validation does not establish actual database/model readiness. The evaluator
rejects incomplete/stale database corpora before rankings. Import and embed the
demo corpus separately; tests use random workspaces and synthetic vectors.

Use `--version v1` to select the original set explicitly. The optional positional
output directory works with either version; historical positional usage defaults
to v1. Default output names now include the version. Artifacts copy the chosen
version's filenames; the manifest records version, suite and execution settings.
Suite/config byte changes during execution stop the run. Historical inputs and
result directories remain unchanged.

Summaries include overall metrics and `cohorts.regression` (12),
`cohorts.expanded` (76), `cohorts.special` (12) for v2. Failed answerable queries
count as zero with denominators retained. Cohorts without answerable cases have
denominator zero and null relevance metrics. `specialCases` records kind/category,
completion, status, candidate count and null metrics; failed queries have null
status/count. Full rankings and document coverage remain in per-case artifacts.
The review template lists the chosen suite's actual special IDs.

The active authored corpus has expanded to 50 documents; see [the catalog](corpus-50.md).
The v1 comparison below remains scoped to its original six documents via the
explicit frozen document list. Its files and labels are unchanged. Expanded
database import, embedding and a newly labeled evaluation version are pending.

## Frozen retrieval comparison v1

`retrieval-cases.v1.json` fixes 15 questions before observing comparison rankings:
12 answerable questions with exact fragment labels and source-based rationales,
one underspecified question, one unsupported technical question and one unrelated
question. All six authored runbooks are covered. This public, small authored set
is a development comparison, not a held-out benchmark; some topics overlap earlier
development examples. Labels describe direct task relevance rather than every
potentially useful contextual fragment.

`retrieval-config.v1.json` fixes corpus and implementation SHA256 hashes, model
fingerprint, chunk counts, top 5, per-branch 10 candidates and RRF k=60. Its protocol
defines database snapshot verification, serial mode/case order, metrics, timing
boundaries, negative cases and retained artifacts. All three modes must use the
same verified database corpus, including keyword. Generation is disabled.

Validate inputs from the repository root:

```bash
pnpm --filter @multica/incident-copilot retrieval:check-freeze
```

This command reads files serially, validates unique questions and eligible source
IDs, and checks frozen hashes, model identity and execution parameters. It does
not connect to a database or execute retrieval/model inference. Database contents,
installed model artifacts and runtime versions are verified by the comparison
runner below. Preserve v1; reviewed changes need new versioned
inputs and a new run directory. Do not relabel after seeing rankings to improve
scores.

Run the comparison with the plugin's ignored `.env` configured:

```bash
pnpm --filter @multica/incident-copilot retrieval:eval
```

Required variables are `INCIDENT_COPILOT_DATABASE_URL` (dedicated `incident_copilot`
database), `INCIDENT_COPILOT_DEMO_WORKSPACE_ID`, `INCIDENT_COPILOT_EMBEDDING_PYTHON`
and `INCIDENT_COPILOT_EMBEDDING_MODEL_DIR`. The command never imports or embeds
corpus documents. Supply the database URL through the process environment when it
is absent from `.env`; do not put credentials in shell history or reports.

An optional positional output directory must not exist and its parent must exist.
The default is `evals/results/retrieval-<timestamp>/`. Directories use mode 700 and
files mode 600; exclusive creation prevents overwrites. The runner acquires the
existing import and embedding advisory locks for its connection lifetime. Before
and after each mode it verifies raw documents, all chunk content and metadata,
embedding fingerprints and normalized vectors, retaining a snapshot hash that
includes the actual stored vectors. A mismatch stops the run. These advisory locks
coordinate existing tools; direct SQL writers must also stay idle during a run.

The order is keyword r01-r15, vector r01-r15, hybrid r01-r15, awaiting every query
and artifact write. Vector and hybrid each use one fresh worker, explicitly await
readiness and save startup time separately. Query wall time includes embedding,
retrieval and ranking validation, excluding startup and artifact writes. The
summary's elapsed time ends before summary writing and connection cleanup;
`completion.json` records total elapsed time after cleanup, excluding its own write. Caches
are not cleared. Python/package versions, model/tokenizer hashes, Node/PostgreSQL/
pgvector versions and evaluator implementation hashes are retained in the manifest.

Each `<mode>-<case>.json` saves full returned candidates with explicit ranks,
scores, source text, hashes, timing, fragment metrics and labeled document coverage.
Failures are sanitized, saved and count as zero against the fixed answerable
denominator; negative/underspecified cases retain candidates with null metrics.
`summary.json` reports macro Recall@5, first-result relevance and Hit@5 per mode.
Low relevance scores do not make execution fail; query errors produce a nonzero
exit. Write failures stop execution. Setup or snapshot errors save `failure.json`
with the failed stage when the output directory remains writable. A separate
`review.md` starts pending; manual review and result backup remain necessary.

## Generation acceptance cases

`generation-cases.json` fixes six demonstration questions, expected result states,
required/excluded evidence documents, and manual review criteria before execution.
This is a development acceptance set, not a held-out benchmark or the planned
keyword/vector/hybrid comparative experiment.

With the plugin's local retrieval and generation configuration available, run:

```bash
pnpm --filter @multica/incident-copilot generation:eval
```

Provide `INCIDENT_COPILOT_DATABASE_URL` explicitly if it is not in the plugin's
ignored `.env`. The default output is a fresh timestamped directory inside
`evals/results/`. An optional output directory must have an existing parent and
must not already exist. Execution is sequential; each case is saved before the
next begins. A failed case is retained and execution continues. A write failure
stops the run. Any automatic failure produces a nonzero exit code.

Artifacts:

- `manifest.json`: frozen cases, suite hash, requested model, embedding fingerprint,
  prompt version and generation/retrieval settings.
- `<case-id>.json`: fixture, validated result or sanitized error type, evidence,
  messages, provider's unmodified final `content` string, reported model and finish
  reason when available, automatic checks, timings and pending review checklist.
- `summary.json`: execution and automatic-check outcomes. Manual review is recorded
  in a separate report without modifying the original case records.

The capture deliberately selects final answer content only, never reasoning
content, authorization headers, API keys or raw provider error bodies. If no final
answer arrives (network error, timeout, empty evidence), that field is absent;
available evidence and prompt remain captured. Final content is captured before
JSON/advice validation so malformed or truncated answers can still be inspected.
Artifacts contain the actual questions and source text: use only approved demo
material. Timestamped result directories are Git-ignored, created with mode 700,
and JSON files with mode 600. Copy reviewed artifacts deliberately when needed;
Git-ignored results still need separate backup for long-term preservation.

Automatic checks test status, scope-independent question identity, known citation
IDs, and required/excluded sources. They do not prove that a claim follows its
source, that a question was meaningfully answered, or that missing information is
appropriate. Review every cited statement and operation condition against the
saved evidence. Preserve failures and do not adjust expectations after seeing
answers merely to obtain a passing count.

First recorded run: `2026-12-27T03-00-44-878Z`, DeepSeek `deepseek-flash`, prompt v2.
All six requests completed; five passed automatic checks. Manual review found
unsupported causal phrasing in Redis collection, payment-specific clarification
questions for the vague incident, and missing database evidence plus unsupported
dependency explanation for the multi-service case. See that run's `review.md` and
the development log. These are baseline findings, not an accepted quality score.

Follow-up: `2026-12-27T08-15-38-546Z`, prompt v3, completed all six cases and passed
their unchanged automatic checks. Review found repaired named-source coverage,
collection/cause separation and neutral vague clarification, with remaining
expanded collection questions, incomplete disk differentiation and incomplete
multi-service relation coverage. The intermediate `2026-12-27T08-13-21-041Z` retains
a disk response rejected by the initial strict section guard. Both have separate
reviews; original JSON remains intact. Six automatic passes are not answer accuracy.
