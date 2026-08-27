// Layer 3 — RAPTOR hierarchical summaries (spec-indexing.md "Layer 3 — RAPTOR
// hierarchical summaries"). Prompt construction + response parsing only,
// provider-independent, same convention as layer1-prefix-fusion.ts /
// layer2-propositions.ts / layer5-hyde.ts.
//
// `summarizeCluster(chunks: string[], tenantID)` is called by indexing/'s
// BuildRaptorTree use case (plan-phase-5.md "Layer 3 — RAPTOR summaries") once
// per cluster, at every level of the tree: at level 0 `chunks` is the member
// chunks' own content; at level 1+ (recursing over the PRIOR level's summary
// embeddings, spec-indexing.md Layer 3 step 6) `chunks` is the member
// summaries' own content instead. The port's parameter name ("chunks") is
// generic on purpose — indexing/ never distinguishes the two call shapes at
// this port, since from enrichment/'s side both are just "an array of texts
// belonging to one cluster, produce one summary".
//
// Failure handling matches Layer 5, not Layer 1/2: a malformed or empty
// summary is a hard throw here, never a degraded/sentinel return.
// BuildRaptorTree (indexing/app) is the caller that decides what "degrade"
// means for a batch job (skip this one cluster, keep building the rest) — see
// that file's own doc comment; this module never guesses that policy itself,
// exactly like Layer 5 leaves the raw-embed-fallback decision to search/.

/** Thrown when the model's (already-parsed-as-JSON) response doesn't carry a
 * usable "summary" field — the same distinct-failure-mode convention as
 * `Layer1ResponseShapeError`/`Layer2ResponseShapeError`/`Layer5ResponseShapeError`.
 * Never caught internally by this module or by `summarizeCluster` — it
 * propagates to the caller (BuildRaptorTree's per-cluster degrade decision)
 * by design. */
export class Layer3ResponseShapeError extends Error {
  constructor(reason: string) {
    super(`enrichment/ Layer 3 (summarizeCluster): model response did not match the expected shape — ${reason}`);
    this.name = "Layer3ResponseShapeError";
  }
}

/** Thrown when `chunks` is empty — there is nothing to summarize, and
 * silently asking the model to summarize zero texts would only produce a
 * hallucinated/empty result. A clustering bug upstream (an empty cluster
 * reaching this call) should fail loudly, not silently produce a vacuous
 * summary. */
export class Layer3EmptyClusterError extends Error {
  constructor() {
    super("enrichment/ Layer 3 (summarizeCluster): chunks must be a non-empty array — nothing to summarize");
    this.name = "Layer3EmptyClusterError";
  }
}

export function buildLayer3Prompt(chunks: readonly string[]): string {
  if (chunks.length === 0) {
    throw new Layer3EmptyClusterError();
  }

  const numbered = chunks.map((chunk, index) => `[${index + 1}]\n${chunk}`).join("\n\n");

  return `You are writing a single thematic summary for a CLUSTER of related passages from a knowledge base. The passages below were grouped together because they are topically related — your job is to synthesize what they collectively cover, not to summarize any one of them individually.

Write ONE paragraph that captures the shared theme(s) and the most important, specific information across all the passages. Prefer concrete facts over vague generalities. Do not simply concatenate or list the passages — synthesize them.

Respond with JSON only, no prose before or after, in exactly this shape:
{"summary": "..."}

Passages:
${numbered}`;
}

export function parseLayer3Response(raw: unknown): string {
  if (typeof raw !== "object" || raw === null) {
    throw new Layer3ResponseShapeError("expected a JSON object");
  }
  const { summary } = raw as Record<string, unknown>;

  if (typeof summary !== "string" || summary.trim() === "") {
    throw new Layer3ResponseShapeError('"summary" must be a non-empty string');
  }

  return summary;
}
