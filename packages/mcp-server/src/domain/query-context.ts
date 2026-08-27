// The wire-level (snake_case) `QueryContext` shape every read tool accepts
// verbatim (spec-mcp-server.md "Shared shapes"), and — THE single most
// security-critical function in this module — the mapping from it plus a
// resolved `Principal` into search/'s internal (camelCase) `QueryContext`.
//
// NORMATIVE (spec-mcp-server.md principle 4; spec-tenancy.md decision 4;
// docs/plans/plan-phase-4.md "The access-control boundary"): `tenant_id` and
// `access_level` are NEVER caller-supplied. Any tool argument, request body
// field, or query string claiming either is IGNORED, not honored — the two
// fields are set ONLY from the resolved `Principal`. This function is where
// that guarantee is structurally enforced: `wire.tenant_id`/
// `wire.access_level` are never read anywhere in this file, by construction
// (there is no code path that touches them at all — not "validated then
// discarded", simply never referenced).
import type { AccessLevel, QueryContext } from "@knowhow/search";

import { invalidArgument } from "./errors.js";

// Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
// spec-fact-context.md axis 11, Assumption A3) — SAME charset/caps as
// enrichment/'s extraction-side normalization (`enrichment/domain/
// component-normalization.ts`), but NOT imported from there: `mcp-server`'s
// allowed dependency set (`tools/module-graph.json`) is `search`/`identity`/
// `licensing` only — spec-modules.md's dependency graph deliberately keeps
// mcp-server a thin adapter over `search/app`, not a direct consumer of
// modules search/ itself depends on (enrichment is search's dependency, not
// mcp-server's) — `lint:boundary` (dependency-cruiser) enforces this and
// rejects a direct `@knowhow/enrichment` import here. This copy is therefore
// a DELIBERATE, architecture-mandated duplication, not an oversight — if the
// allowlist/caps ever change, both this file and
// `enrichment/domain/component-normalization.ts` must be updated together.
// Also a DIFFERENT enforcement mode from the extraction side: this boundary
// REJECTS non-conforming caller input (via the tool's existing
// invalid-argument path), it never silently reshapes/truncates it. In
// particular, entries are matched AS-IS (no implicit lowercasing/trim) — a
// caller must already send conforming values.
const COMPONENT_ALLOWLIST_RE = /^[a-z0-9._ /-]+$/;
const MAX_COMPONENTS = 8;
const MAX_COMPONENT_LENGTH = 64;

/**
 * The caller-facing JSON shape (spec-mcp-server.md "Shared shapes"). Typed
 * as `unknown`-ish optional fields deliberately loose (this is untrusted
 * wire input) — `buildQueryContext` is responsible for defaulting/validating
 * every field it actually uses.
 */
export interface WireQueryContext {
  /** Ignored if present — see module doc comment. Typed only so a caller can inspect what it sent; never read below. */
  tenant_id?: unknown;
  scopes?: string[];
  as_of?: string;
  /** Ignored if present — see module doc comment. */
  access_level?: unknown;
  environment?: string | null;
  region?: string | null;
  // Decision D2 (2026-08-09): typed `unknown` deliberately (like
  // `tenant_id`/`access_level` above) — this is the ONE `QueryContext` field
  // that needs real runtime validation, not just optional-chaining, per
  // A3's reject-on-invalid wire rule. `buildQueryContext` validates it below.
  components?: unknown;
  include_superseded?: boolean;
  include_expired?: boolean;
}

/** The two fields a resolved caller identity supplies — the only source of `tenantId`/`accessLevel` for `buildQueryContext`. */
export interface ResolvedIdentityForQuery {
  tenantId: string;
  accessLevel: AccessLevel;
  scopes?: string[];
}

/**
 * Validates + returns `wire.components` (Decision D2, Assumption A3) —
 * `undefined`/`null` (caller omitted it) passes through as `undefined`
 * (neutral: no components signal). Any other non-conforming shape throws
 * `invalidArgument` (INVALID_ARGUMENT) — REJECT, never silent
 * truncation/reshaping, the deliberate opposite of enrichment/'s
 * extraction-side "silently drop" rule for the exact same shape.
 */
function validateWireComponents(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw invalidArgument("query_context.components must be an array of strings");
  }
  if (raw.length > MAX_COMPONENTS) {
    throw invalidArgument(
      `query_context.components must have at most ${MAX_COMPONENTS} entries (got ${raw.length})`,
    );
  }
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw invalidArgument("query_context.components entries must all be strings");
    }
    if (entry.length === 0 || entry.length > MAX_COMPONENT_LENGTH) {
      throw invalidArgument(
        `query_context.components entries must be 1-${MAX_COMPONENT_LENGTH} characters (got "${entry}")`,
      );
    }
    if (!COMPONENT_ALLOWLIST_RE.test(entry)) {
      throw invalidArgument(`query_context.components entries must match [a-z0-9._ /-] (got "${entry}")`);
    }
  }
  return raw;
}

/**
 * Builds the internal `QueryContext` every `search/app` port call receives.
 * `tenantId`/`accessLevel` come ONLY from `identity`'s resolved principal;
 * every other field comes from the caller-supplied wire context, defaulted
 * per spec-mcp-server.md ("Shared shapes": `as_of` default now,
 * `include_superseded` default false).
 *
 * `include_expired` is the ONE exception to "defaulted here" (Decision D3,
 * 2026-08-09, docs/plans/plan-context-intelligence.md; Assumption A8.2,
 * spec-mcp-server.md "Shared shapes"): its OMITTED-ness must survive into
 * `search/app`, distinguishable from an explicit `false`, so the planning
 * stage's inferred `historical` marker can tell "the caller expressed no
 * preference" from "the caller explicitly said no" — an inferred widening
 * is only ever allowed in the former case. `wire?.include_expired` is
 * therefore passed through AS-IS (`undefined` stays `undefined`), never
 * defaulted to `false` here — `search/app`'s query-context-inference merge
 * resolves the tri-state to a definite boolean before it ever reaches a
 * hard filter (`toHardFilterContext`/`computeFilterHash`/`IndexQuery`);
 * every OTHER `QueryContext` consumer that never infers (`GetRef`/
 * `GetRelated`) resolves it itself with the same `?? false` default this
 * function used to apply directly.
 */
export function buildQueryContext(identity: ResolvedIdentityForQuery, wire: WireQueryContext | undefined): QueryContext {
  return {
    tenantId: identity.tenantId,
    accessLevel: identity.accessLevel,
    scopes: wire?.scopes ?? identity.scopes,
    asOf: wire?.as_of ?? new Date().toISOString(),
    environment: wire?.environment ?? null,
    region: wire?.region ?? null,
    components: validateWireComponents(wire?.components),
    includeSuperseded: wire?.include_superseded ?? false,
    includeExpired: wire?.include_expired,
  };
}
