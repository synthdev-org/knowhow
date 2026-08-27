// Layer 4 — GraphRAG community summarization (spec-indexing.md "Layer 4 —
// GraphRAG entity graph + community detection"). Prompt construction +
// response parsing only, provider-independent, same convention as
// layer1-prefix-fusion.ts / layer2-propositions.ts / layer3-raptor-summary.ts
// / layer5-hyde.ts.
//
// `summarizeCommunity(memberSummaries: string[], tenantID)` is called by
// indexing/'s `DetectCommunities` use case once per detected community, at
// every level of the nested community structure (spec-indexing.md: "level 0
// = leaf, increasing = broader") — the parameter name is generic on purpose,
// the same way Layer 3's `summarizeCluster(chunks, tenantID)` is: at level 0
// `memberSummaries` are the member entities' own descriptive text, at level
// 1+ they are the prior level's already-generated community summaries.
//
// DISTINCT from Layer 3's `summarizeCluster`/`layer3_raptor_summary` (seam E,
// plan-seams.md, RESOLVED): a different prompt (entity/relationship community
// summary, not a hierarchical child-summary of chunk text) and a separate
// `layer4_community_summary` call site, so per-layer LLM cost stays correctly
// attributed even though the two methods look structurally similar.
//
// Failure handling matches Layer 3/5, not Layer 1/2: a malformed or empty
// summary is a hard throw here, never a degraded/sentinel return —
// `DetectCommunities` (indexing/app) is the caller that decides what
// "degrade" means for its own batch job (skip this one community, keep
// building the rest), exactly like `BuildRaptorTree` does for Layer 3.

/** Thrown when the model's (already-parsed-as-JSON) response doesn't carry a
 * usable "summary" field — the same distinct-failure-mode convention as
 * `Layer1ResponseShapeError`/`Layer2ResponseShapeError`/`Layer3ResponseShapeError`/
 * `Layer5ResponseShapeError`. Never caught internally by this module or by
 * `summarizeCommunity` — it propagates to the caller (`DetectCommunities`'s
 * per-community degrade decision) by design. */
export class Layer4CommunitySummaryResponseShapeError extends Error {
  constructor(reason: string) {
    super(`enrichment/ Layer 4 (summarizeCommunity): model response did not match the expected shape — ${reason}`);
    this.name = "Layer4CommunitySummaryResponseShapeError";
  }
}

/** Thrown when `memberSummaries` is empty — there is nothing to summarize,
 * and silently asking the model to summarize zero member summaries would
 * only produce a hallucinated/empty result. Mirrors
 * `Layer3EmptyClusterError`: a community-detection bug upstream (an empty
 * community reaching this call) should fail loudly, not silently produce a
 * vacuous summary. */
export class Layer4EmptyCommunityError extends Error {
  constructor() {
    super("enrichment/ Layer 4 (summarizeCommunity): memberSummaries must be a non-empty array — nothing to summarize");
    this.name = "Layer4EmptyCommunityError";
  }
}

export function buildLayer4CommunitySummaryPrompt(memberSummaries: readonly string[]): string {
  if (memberSummaries.length === 0) {
    throw new Layer4EmptyCommunityError();
  }

  const numbered = memberSummaries.map((summary, index) => `[${index + 1}]\n${summary}`).join("\n\n");

  return `You are writing a single summary for a COMMUNITY of related entities in a knowledge graph. The members below (entity descriptions, or — for a higher-level community — summaries of its member sub-communities) were grouped together because they are densely connected in the entity/relationship graph — your job is to synthesize what this community collectively represents, not to describe any one member individually.

Write ONE paragraph that captures what ties this community together and the most important, specific relationships or entities it comprises. Prefer concrete facts over vague generalities. Do not simply concatenate or list the members — synthesize them.

Respond with JSON only, no prose before or after, in exactly this shape:
{"summary": "..."}

Members:
${numbered}`;
}

export function parseLayer4CommunitySummaryResponse(raw: unknown): string {
  if (typeof raw !== "object" || raw === null) {
    throw new Layer4CommunitySummaryResponseShapeError("expected a JSON object");
  }
  const { summary } = raw as Record<string, unknown>;

  if (typeof summary !== "string" || summary.trim() === "") {
    throw new Layer4CommunitySummaryResponseShapeError('"summary" must be a non-empty string');
  }

  return summary;
}
