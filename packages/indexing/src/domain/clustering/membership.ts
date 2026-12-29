// Converts a GMM's SOFT membership matrix into per-cluster member-index
// lists, thresholded by RAPTOR's membership cutoff (spec-indexing.md Layer 3
// step 4: "Per cluster (membership > threshold, e.g. 0.1)"). Pure,
// deterministic, no I/O — domain-owned (architecture rule 2), exercised
// directly in tests (rule-testing rule 4).

/**
 * `membership[i][k]` = posterior probability that vector `i` belongs to
 * cluster `k` (fitGmm's output shape — see gmm.ts). Returns one array of
 * member indices per cluster, dropping any cluster left with zero members. A
 * vector may appear under more than one cluster — soft membership is
 * load-bearing (spec-indexing.md: "a chunk can belong to more than one
 * cluster").
 *
 * FALLBACK (judgment call): a vector whose probability is below `threshold`
 * for EVERY cluster (a genuinely marginal point, or a numerical near-tie) is
 * still assigned to its single best (argmax) cluster rather than silently
 * dropped — RAPTOR's tree is meant to cover the whole corpus, and losing a
 * chunk/summary from every level because it never cleared the membership bar
 * anywhere would be a worse outcome than one slightly-looser assignment.
 */
export function membershipToClusters(membership: number[][], threshold: number): number[][] {
  const n = membership.length;
  if (n === 0) {
    return [];
  }
  const k = membership[0]!.length;
  const clusters: number[][] = Array.from({ length: k }, () => []);

  for (let i = 0; i < n; i++) {
    const row = membership[i]!;
    let assignedAny = false;
    let bestCluster = 0;
    for (let c = 0; c < k; c++) {
      if ((row[c] ?? 0) >= threshold) {
        clusters[c]?.push(i);
        assignedAny = true;
      }
      if ((row[c] ?? 0) > (row[bestCluster] ?? 0)) {
        bestCluster = c;
      }
    }
    if (!assignedAny) {
      clusters[bestCluster]!.push(i);
    }
  }

  return clusters.filter((cluster) => cluster.length > 0);
}
