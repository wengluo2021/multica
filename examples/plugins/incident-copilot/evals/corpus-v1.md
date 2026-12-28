# Original six-document corpus snapshot

The original six files are committed unchanged at `d4b1f09` in
`examples/plugins/incident-copilot/runbooks/`. Their exact bytes and SHA256 values
are identified by `retrieval-config.v1.json` under `inputs.documents`. That commit
and the frozen config define the recoverable v1 source snapshot; current additions
are not part of v1. Original source paths remain `runbooks/<filename>.md`.

To inspect the committed bytes, use `git show
d4b1f09:examples/plugins/incident-copilot/runbooks/<filename>.md`. Verify the SHA256
against the frozen config before using an exported copy. The six original files
remain unchanged in the active directory as well. The v1 freeze checker explicitly
loads its six configured documents rather than the expanded active directory.

The historical v1 run is
`results/retrieval-2026-12-28T09-21-36-273Z/`. Its raw results are Git-ignored and
require independent backup; a Git source snapshot is not a backup of those results
or of the stored embedding vectors. Expanding the database corpus invalidates v1
database verification by design. Use a new reviewed evaluation version for the
50-document corpus; do not overwrite the v1 config or reuse its negative labels
for newly covered subjects such as Kafka rebalancing.
