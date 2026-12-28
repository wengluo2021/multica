export interface RankedIdentity { documentId: string; chunkId: string }

export function candidateKey(hit: RankedIdentity) {
  return JSON.stringify([hit.documentId, hit.chunkId]);
}

/** Lists must already belong to one workspace and corpus; each branch votes once per identity. */
export function fuseRanks(lists: RankedIdentity[][], k: number) {
  if (!Number.isInteger(k) || k < 1 || k > 1000) throw new Error("Invalid RRF k");
  const totals = new Map<string, { documentId: string; chunkId: string; score: number; ranks: (number | undefined)[] }>();
  lists.forEach((list, branch) => {
    const seen = new Set<string>();
    for (const hit of list) {
      const key = candidateKey(hit);
      if (seen.has(key)) continue;
      seen.add(key);
      const rank = seen.size;
      const entry = totals.get(key) ?? { documentId: hit.documentId, chunkId: hit.chunkId, score: 0, ranks: [] };
      entry.score += 1 / (k + rank);
      entry.ranks[branch] = rank;
      totals.set(key, entry);
    }
  });
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return [...totals.values()].sort((a, b) => b.score - a.score
    || compare(a.documentId, b.documentId) || compare(a.chunkId, b.chunkId));
}
