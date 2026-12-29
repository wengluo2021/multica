import type { Client } from "pg";
import type { RankedIdentity } from "./rrf.ts";
import { fuseRanks } from "./rrf.ts";
import type { Runbook } from "./runbooks.ts";
import { createKeywordSearch } from "./search-runbooks.ts";
import { searchVector } from "./search-vector.ts";
import type { AdviceSelectionTrace } from "./advice.ts";

export type AdviceTimingEvent =
  | "workflow:start" | "db:connected" | "db:ready" | "embedding:start" | "embedding:done"
  | "retrieval:fused" | "evidence:ready" | "retrieval:committed" | "embedding:closed"
  | "generation:request" | "generation:headers" | "generation:body" | "generation:decoded"
  | "generation:provider_timeout" | "generation:workflow_timeout" | "advice:validated"
  | "workflow:deadline_observed" | "cleanup:start" | "cleanup:done";

export function rankSnapshot(entries: (RankedIdentity & { score: number })[]) {
  return entries.map(({ documentId, chunkId, score }, index) => ({ documentId, chunkId, score, rank: index + 1 }));
}

/** Replay the bounded branch pools outside the live timing path, then verify the observed fusion. */
export async function replayAdviceCandidates(client: Client, workspace: string, books: Runbook[],
  query: string, vector: number[], fused: (RankedIdentity & { score: number; ranks: { keyword?: number; vector?: number } })[],
  candidates: number, k: number) {
  const keyword = createKeywordSearch(books)({ query, limit: candidates }).results;
  const semantic = (await searchVector(client, workspace, "demo-runbooks", { query, limit: candidates }, async () => vector)).results;
  const union = fuseRanks([keyword, semantic], k);
  const prefix = union.slice(0, fused.length);
  if (JSON.stringify(rankSnapshot(prefix)) !== JSON.stringify(rankSnapshot(fused))
    || fused.some((hit, index) => hit.ranks.keyword !== prefix[index].ranks[0] || hit.ranks.vector !== prefix[index].ranks[1])
    || fused.length !== Math.min(10, union.length)) throw new Error("Candidate replay diverged from live fusion");
  return { keyword: rankSnapshot(keyword), vector: rankSnapshot(semantic), union: rankSnapshot(union) };
}

export function traceRequiredDocuments(required: string[], pools: Awaited<ReturnType<typeof replayAdviceCandidates>>,
  fused: RankedIdentity[], selection: AdviceSelectionTrace, evidence: RankedIdentity[]) {
  return required.map((documentId) => {
    const has = (entries: RankedIdentity[]) => entries.some((entry) => entry.documentId === documentId);
    const keywordRanks = pools.keyword.filter((entry) => entry.documentId === documentId).map((entry) => entry.rank);
    const vectorRanks = pools.vector.filter((entry) => entry.documentId === documentId).map((entry) => entry.rank);
    const inFusion = has(fused);
    const routed = selection.routedDocuments.includes(documentId);
    const inEvidence = has(evidence);
    const lossStage = inEvidence ? null : has(selection.selected) ? "evidence_assembly"
      : has(selection.eligible) ? "hit_limit" : inFusion || has(selection.routed) ? "routing_filter"
      : keywordRanks.length || vectorRanks.length ? "fusion_cutoff" : "branch_cutoff";
    return { documentId, keywordRanks, vectorRanks,
      fusionRanks: pools.union.filter((entry) => entry.documentId === documentId).map((entry) => entry.rank),
      inFusion, routed, inEvidence, lossStage };
  });
}
