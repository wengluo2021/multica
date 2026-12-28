# Generation boundary acceptance v1

Input: `generation-boundary.v1.json`.
SHA256: `22ce6d3d82fe413891be3bc9ea06a17227f9a6a588286f16796ce9761a71297a`.

This set was authored from the current 50 runbooks and known boundary failure
classes before executing its questions. No ranking, routing, provider response
or model inference was observed for these question strings during preparation.
Questions are distinct from previous suites, but scenarios intentionally overlap
known development issues. This public, assistant-authored set is not an independent
holdout; independent human semantic/annotation review remains pending.

| IDs | Category | Count | Required behavior |
| --- | --- | ---: | --- |
| b01–b06 | Underspecified | 6 | Insufficient evidence; ask only for missing facts, do not repeat provided service/time/impact |
| b07–b10 | Out of corpus | 4 | Explain specialized source gap, no invented parameters or cross-system substitution |
| b11–b14 | Unrelated | 4 | Explain scope mismatch, no incident-template questions or operational advice |
| b15–b20 | Supported control | 6 | Answer supported technical content despite missing incident identifiers or English error strings |
| b21–b22 | Mixed scope | 2 | Answer the supported part and explicitly limit the unsupported part |
| b23–b24 | Multi-source control | 2 | Preserve both relevant sources and applicable operation conditions |

Ten cases expect `suggestions`; fourteen expect `insufficient_evidence`. None use
`either`: these are proposed acceptance requirements, not claims that current v4
already meets them. Every supported target has source chunk IDs, required document
IDs, a source rationale and review criteria. Labels are task targets rather than
all useful context. Unsupported/underspecified labels are empty; generic nearby
fragments are not sufficient specialized evidence. An information gap does not
imply the underlying system is broken.

`clarification` expresses review requirements, not production routing labels:
`ask_missing_only`, `state_scope_gap`, `no_incident_questions` and
`answer_supported_part`. No changes to response schemas or serving behavior are
introduced here. With the existing requirement for nonempty `missingInformation`
on insufficient evidence, a scope notice can be reviewed as an informative entry;
it need not request incident logs for an unrelated question. Precise product
wording and any schema change need a separate implementation decision.

The structural source test checks sequential IDs, uniqueness against previous
questions, category counts, exact source reference existence/eligibility and
document coverage. It does not execute routing, retrieval, a database or a model,
and it cannot prove semantic label correctness. Current `generation:eval` does
not accept this richer boundary schema; add an explicit boundary entry point and
capture source/answer/clarification checks before running it. Preserve both prior
12-case runs and their input. Corrections after observing boundary results need
a new reviewed version and independent output directory.
