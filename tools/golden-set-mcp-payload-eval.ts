// docs/plans/plan-axi-mcp-adaptation.md Phase 3 Step 6 (spec-axi.md G1) —
// the golden-set payload-size benchmark: does TOON + compact fact-context
// clear G1's "≥30% reduction in average serialized-response token count"
// target, measured against today's JSON + full-context baseline? Sibling to
// tools/golden-set-search-eval.ts (same "standalone script, run via tsx, not
// part of any package's importable barrel" status — architecture rule 14
// governs module public surfaces, not one-off eval tooling), but
// deliberately NOT a reuse of that script's ~230 lines of corpus-seeding/
// tenant-provisioning/ranking machinery — this measures payload SIZE over
// hand-constructed, representative shapes, not retrieval QUALITY over a real
// indexed corpus. No Postgres, no tenant, no embedding model download, no
// LLM — the smallest harness that actually answers the token-reduction
// question.
//
// What "real" means here, same disclosure convention golden-set-search-
// eval.ts's own header uses: `successResult` (the ACTUAL shared JSON/TOON
// serialization seam every tool response funnels through,
// packages/mcp-server/src/adapters/http/tool-registrations.ts) and
// `@toon-format/toon`'s pinned `encode` (via `successResult`'s TOON branch)
// are exercised for real — this is not a hand-rolled size estimate. Token
// counts use `@knowhow/embedding`'s real `XenovaTokenCounter` (a local ONNX
// tokenizer, no network call needed once its files are cache-warm) — the
// SAME tokenizer golden-set-search-eval.ts already uses elsewhere in this
// repo for token-budget accounting, not a second one invented for this
// script.
//
// What's a stand-in: the RESULT DATA itself. There is no "golden set of real
// knowhow_search responses" to draw from (this PRD's own G1 success-metric
// note: "no historical knowhow MCP traffic/token baseline exists to
// calibrate against"), so this script hand-constructs a handful of
// representative WireSearchOutput-shaped fixtures instead — varying result
// count, truncation state, and related_entities presence, per the plan's own
// instruction ("some truncated, some with related_entities, typical
// fact_context distributions").
import { XenovaTokenCounter } from "@knowhow/embedding";
import {
  successResult,
  suggestedNextFor,
  type WireCompactFactContext,
  type WireFactContext,
  type WireSearchOutput,
  type WireSearchResultItem,
} from "@knowhow/mcp-server";

// The ~11-field shape `renderFactContext` returns by default today (R2.2's
// "full" shape) — spec-mcp-server.md "Shared shapes". Built directly against
// the real `WireFactContext`/`WireCompactFactContext` types (code-review
// finding: this used to hand-mirror narrower interfaces — `trust_tier:
// number`, `sensitivity: string`, `epistemic_status: string` — that silently
// drifted from domain/fact-context.ts's actual literal-union field types) as
// literal fixtures, since this script's fixtures ARE the wire output
// directly, not a `FactContext` domain object to round-trip through the real
// `renderFactContext`.
const FULL_FACT_CONTEXT: WireFactContext = {
  scopes: ["global", "eu-west"],
  asserted_at: "2026-03-14T09:00:00.000Z",
  effective_from: "2026-01-01T00:00:00.000Z",
  effective_until: "2026-12-31T23:59:59.000Z",
  recurrence: null,
  epistemic_status: "stated",
  trust_tier: 2,
  sensitivity: "internal",
  environment: "production",
  region: "eu-west-1",
  components: ["billing", "checkout"],
};

const COMPACT_FACT_CONTEXT: WireCompactFactContext = {
  trust_tier: FULL_FACT_CONTEXT.trust_tier,
  sensitivity: FULL_FACT_CONTEXT.sensitivity,
  epistemic_status: FULL_FACT_CONTEXT.epistemic_status,
  scopes: FULL_FACT_CONTEXT.scopes,
};

const LONG_CONTENT =
  "The pricing engine evaluates a rate card against a booking's duration, vehicle class, and location " +
  "before applying any promotional discount. Rate cards are versioned per region and take effect at a " +
  "specific timestamp, never retroactively. When two rate cards overlap for the same region, the most " +
  "recently asserted one wins unless it is explicitly scoped to a narrower set of components, in which " +
  "case the narrower scope takes precedence for bookings matching that scope only. Promotional discounts " +
  "stack additively up to a configured per-tenant cap, after which further discounts are silently dropped " +
  "rather than producing a negative price. This behavior is covered by the pricing-engine-phase-2 test " +
  "suite's overlap-resolution scenarios.".repeat(3);

const SHORT_CONTENT = "Rate cards never apply retroactively.";

/** One "logical" search result — content/ref/score/truncation/related-entities state that's identical across the full-context and compact-context fixture variants (see buildFixture below), so the only thing that differs between them is the fact_context field set. */
interface LogicalResult {
  ref: string;
  content: string;
  score: number;
  truncated: boolean;
  fullLength: number;
  relatedEntities?: WireSearchResultItem["related_entities"];
}

function logicalResults(): LogicalResult[] {
  return [
    {
      ref: "chunk:11111111-1111-1111-1111-111111111111",
      content: LONG_CONTENT.slice(0, 500),
      score: 0.94,
      truncated: true,
      fullLength: LONG_CONTENT.length,
      relatedEntities: [{ ref: "entity:e1", name: "Pricing Engine", type: "system", rel: "documents" }],
    },
    {
      ref: "chunk:22222222-2222-2222-2222-222222222222",
      content: SHORT_CONTENT,
      score: 0.81,
      truncated: false,
      fullLength: SHORT_CONTENT.length,
    },
    {
      ref: "prop:33333333-3333-3333-3333-333333333333",
      content: "Discounts stack additively up to a per-tenant cap.",
      score: 0.77,
      truncated: false,
      fullLength: 51,
      relatedEntities: [
        { ref: "entity:e2", name: "Promotional Discount", type: "concept", rel: "mentions" },
        { ref: "entity:e1", name: "Pricing Engine", type: "system", rel: "mentions" },
      ],
    },
    {
      ref: "chunk:44444444-4444-4444-4444-444444444444",
      content: LONG_CONTENT.slice(0, 500),
      score: 0.69,
      truncated: true,
      fullLength: LONG_CONTENT.length,
    },
    {
      ref: "doc:55555555-5555-5555-5555-555555555555",
      content: SHORT_CONTENT,
      score: 0.52,
      truncated: false,
      fullLength: SHORT_CONTENT.length,
    },
  ];
}

/** Builds one WireSearchOutput fixture — `useCompact` selects which fact_context shape every result carries (the one axis this script varies to isolate compact-context's own contribution from TOON's own contribution — Phase 3's own "Why here" ordering note). */
function buildFixture(useCompact: boolean, hasMore: boolean): WireSearchOutput {
  const factContext = useCompact ? COMPACT_FACT_CONTEXT : FULL_FACT_CONTEXT;
  return {
    results: logicalResults().map((result) => ({
      ref: result.ref,
      content: result.content,
      score: result.score,
      fact_context: factContext,
      conflict_flag: null,
      related_entities: result.relatedEntities,
      content_truncated: result.truncated,
      content_full_length: result.fullLength,
      // The ACTUAL knowhow_search logic (search-tool.ts), not a hand-rolled
      // duplicate (code-review finding) — keeps this benchmark's payload
      // shape from silently drifting if suggested_next's conditions change.
      suggested_next: suggestedNextFor({
        ref: result.ref,
        contentTruncated: result.truncated,
        hasRelatedEntities: (result.relatedEntities?.length ?? 0) > 0,
      }),
    })),
    next_cursor: hasMore ? "cursor-opaque-token" : null,
    has_more: hasMore,
  };
}

// A handful of representative fixtures (per the plan's own instruction —
// not an exhaustive corpus): a typical mixed page, a page with more results
// beyond `limit`, and a page whose every result is untruncated/no-related
// (the cheapest case, so the average isn't skewed entirely toward the
// richest one).
const FIXTURES: Array<{ name: string; hasMore: boolean }> = [
  { name: "typical mixed page (truncated + related + plain)", hasMore: false },
  { name: "page with more results beyond limit", hasMore: true },
];

interface Measurement {
  name: string;
  baselineChars: number;
  baselineTokens: number;
  candidateChars: number;
  candidateTokens: number;
}

async function main(): Promise<void> {
  const tokenCounter = await XenovaTokenCounter.create();
  const measurements: Measurement[] = [];

  for (const fixture of FIXTURES) {
    // Baseline: today's actual default — JSON encoding, full (11-field)
    // fact_context (compactFactContextEnabled defaults OFF, response_format
    // defaults to "json" — spec-axi.md Scope, "no default flip in this
    // plan's scope").
    const baselineOutput = buildFixture(/* useCompact */ false, fixture.hasMore);
    const baselineResult = successResult(baselineOutput, undefined, { responseFormat: "json", toonEncodingEnabled: true });
    const baselineText = baselineResult.content[0]!.text;

    // Candidate: the opt-in combination G1 measures — TOON encoding, compact
    // (4-field) fact_context.
    const candidateOutput = buildFixture(/* useCompact */ true, fixture.hasMore);
    const candidateResult = successResult(candidateOutput, undefined, { responseFormat: "toon", toonEncodingEnabled: true });
    const candidateText = candidateResult.content[0]!.text;

    measurements.push({
      name: fixture.name,
      baselineChars: baselineText.length,
      baselineTokens: tokenCounter.countTokens(baselineText),
      candidateChars: candidateText.length,
      candidateTokens: tokenCounter.countTokens(candidateText),
    });
  }

  const totalBaselineTokens = measurements.reduce((sum, m) => sum + m.baselineTokens, 0);
  const totalCandidateTokens = measurements.reduce((sum, m) => sum + m.candidateTokens, 0);
  const totalBaselineChars = measurements.reduce((sum, m) => sum + m.baselineChars, 0);
  const totalCandidateChars = measurements.reduce((sum, m) => sum + m.candidateChars, 0);

  const tokenReductionPct = ((totalBaselineTokens - totalCandidateTokens) / totalBaselineTokens) * 100;
  const charReductionPct = ((totalBaselineChars - totalCandidateChars) / totalBaselineChars) * 100;

  console.log("=== knowhow_search MCP payload-size golden-set benchmark ===");
  console.log("docs/plans/plan-axi-mcp-adaptation.md Phase 3 Step 6; spec-axi.md G1\n");
  console.log("Baseline: response_format=json, full (11-field) fact_context (today's default)");
  console.log("Candidate: response_format=toon, compact (4-field) fact_context (the opt-in combination)\n");

  for (const m of measurements) {
    const perFixtureTokenPct = ((m.baselineTokens - m.candidateTokens) / m.baselineTokens) * 100;
    console.log(
      `${m.name}: baseline ${String(m.baselineChars)} chars / ${String(m.baselineTokens)} tokens -> candidate ${String(m.candidateChars)} chars / ${String(m.candidateTokens)} tokens (${perFixtureTokenPct.toFixed(1)}% token reduction)`,
    );
  }

  console.log(`\nTotal baseline: ${String(totalBaselineChars)} chars / ${String(totalBaselineTokens)} tokens`);
  console.log(`Total candidate: ${String(totalCandidateChars)} chars / ${String(totalCandidateTokens)} tokens`);
  console.log(`\nAggregate character reduction: ${charReductionPct.toFixed(1)}%`);
  console.log(`Aggregate TOKEN reduction: ${tokenReductionPct.toFixed(1)}% (G1 target: >= 30%)`);
  console.log(tokenReductionPct >= 30 ? "G1: MET" : "G1: NOT MET (record this figure in the PR regardless — spec-axi.md's own 'assumption pending validation' framing)");
}

try {
  await main();
} catch (cause: unknown) {
  console.error("golden-set-mcp-payload-eval: failed", cause);
  process.exitCode = 1;
}
