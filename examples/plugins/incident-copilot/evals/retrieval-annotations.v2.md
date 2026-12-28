# Retrieval annotations v2

`retrieval-cases.v2.json` contains 100 source-annotated Chinese questions for the
50-document authored corpus. Annotation used only source text and deterministic
chunk inspection, not keyword/vector/hybrid rankings. No v2 search or model
inference was run while preparing the labels. This is an initial public
development suite; independent human annotation review remains pending. The same
assistant authored much of the new corpus and these questions, so this is not
independent evidence of generalization or a held-out accuracy benchmark.

## Composition and provenance

| Cases | Count | Scope |
| --- | ---: | --- |
| r001–r012 | 12 | Exact v1 answerable questions and fragment labels, already exposed to earlier rankings; cohort `regression` |
| r013–r056 | 44 | One source-specific question for each newly added document |
| r057–r070 | 14 | Further distinctions, collection, conditions and recovery for added subjects |
| r071–r080 | 10 | Additional multi-document questions; with r011–r012 there are 12 multi-source cases |
| r081–r088 | 8 | Collection items, operation boundaries and recovery checks |
| r089–r094 | 6 | Underspecified; no specific fault fragment can be selected responsibly |
| r095–r098 | 4 | Specialized subjects absent from the corpus |
| r099–r100 | 2 | Unrelated everyday questions |

There are 88 answerable cases, 6 underspecified cases and 6 no-evidence cases.
All 50 document IDs occur in answerable labels. The `expanded` cohort has 76
cases and `special` has 12. Old-scene versus new-scene cohort metrics must be
reported separately as well as overall. `expanded` is a scope label, not an
unseen-data claim: r032 reuses the previously observed Kafka question (v1 r14),
now answerable from RB-MQ-002; it must never inherit its former no-evidence label.
r089 and r099 retain previously observed v1 special questions. The remaining
wording is newly authored for this suite, but not a private or independent holdout.

## Label interpretation

Labels are binary, task-specific fragment IDs plus a source-derived rationale.
They identify a small set of direct evidence targets, not an exhaustive list of
all useful or semantically equivalent context. Top1 relevance therefore means
first-result membership in this target set, not an independent semantic judgment.
The first twelve labels are intentionally preserved for longitudinal target-hit
comparison; added documents can provide other valid evidence (for example volume
permissions in r006). Report this limitation rather than adding labels after
seeing a ranking to increase a score.

For multi-source cases, all labeled documents contribute separate parts of the
question. Document presence alone is insufficient: evaluate exact chunk recall
and source coverage together. Collection and operation-condition fragments are
valid retrieval targets; they are not automatically root-cause evidence for a
generation evaluation. Recovery questions target checks, not proof that a real
service has recovered.

Underspecified cases ask for diagnosis without enough service or stage context.
Generic clarification advice may be useful, but no particular fault label is
assigned. No-evidence technical questions require Elasticsearch allocation,
ClickHouse merges, CUDA allocator behavior or Ceph recovery details that these
runbooks do not contain. Generic disk/memory advice is not sufficient support for
those specialized questions. Do not interpret any returned candidate as evidence
or a refusal. Special cases stay out of Recall@5/Hit@5/top1 denominators.

## Verification and next steps

`server/src/retrieval-suite-v2.test.ts` validates the strict file structure, exact
100 sequential unique questions, cohort counts, all fragment references, eligible
body sections, all-document coverage, multi-source labels and preserved v1
regression targets. It does not search, connect to a database or run a model.
Structural validation cannot prove semantic annotation correctness.

`retrieval-config.v2.json` now freezes file inputs, and the evaluator supports
`--version v2` (v1 remains the default). Before executing v2, review these
annotations, import/embed serially, and verify actual database/model readiness
against the frozen fingerprints and execution parameters. Preserve
the v1 files and results. After the first v2 run, corrections or tuning require a
reviewed new version rather than relabeling v2 to fit rankings.
