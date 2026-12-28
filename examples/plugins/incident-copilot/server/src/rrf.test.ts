// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "node:test";
import { fuseRanks } from "./rrf.ts";

const hit = (chunkId: string, documentId = "doc") => ({ documentId, chunkId });

test("RRF sums reciprocal ranks, deduplicates branches and preserves composite identities", () => {
  const result = fuseRanks([[hit("A"), hit("A"), hit("B"), hit("C")],
    [hit("B"), hit("D"), hit("A")]], 60);
  assert.deepEqual(result.map((row) => row.chunkId), ["B", "A", "D", "C"]);
  assert.equal(result[0].score, 1 / 62 + 1 / 61);
  assert.deepEqual(result[0].ranks, [2, 1]);
  assert.equal(result[3].score, 1 / 63);
  assert.equal(fuseRanks([[hit("same", "one"), hit("same", "two")]], 60).length, 2);
  assert.deepEqual(fuseRanks([], 60), []);
  assert.equal(fuseRanks([[], [hit("A")]], 60)[0].score, 1 / 61);
  const ties = fuseRanks([[hit("B"), hit("A")], [hit("A"), hit("B")]], 60);
  assert.deepEqual(ties.map((row) => row.chunkId), ["A", "B"]);
  for (const k of [0, -1, 0.5, NaN, 1001]) assert.throws(() => fuseRanks([], k));
});
