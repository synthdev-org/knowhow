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
  /**
   * plan-rag-gaps-2026-12.md Phase 2: `"strict"` is the only accepted value; typed `unknown` so a bad value gets this
   * module's named INVALID_ARGUMENT, not zod's generic error. Honoured by `knowhow_search` only (fetch/related ignore it).
   */
  scope_mode?: unknown;
  /** spec-shared-memory.md finding 10: the viewer comes ONLY from the principal; any of these three on the wire is rejected. */
  viewer?: unknown;
  owner?: unknown;
  visibility?: unknown;
  /** plan-memory-groups.md D1: the group set comes ONLY from the principal; every spelling on the wire is rejected like `viewer`. */
  groups?: unknown;
  group_id?: unknown;
  groupIds?: unknown;
  group?: unknown;
}

const FORBIDDEN_WIRE_KEYS = ["viewer", "owner", "visibility", "groups", "group_id", "groupIds", "group"] as const;

export type MemorySurface = "search" | "fetch" | "related";

/** Optional metric callbacks (closed enums only; no member/owner/ref label). Best-effort, wired at the composition root. */
export interface MemoryReadHooks {
  onViewerMissing?: (surface: MemorySurface, reason: "wire_viewer_rejected" | "groups_without_member") => void;
  onVisibilityRead?: (surface: MemorySurface, viewerKind: "member_with_groups" | "member_no_groups" | "none") => void;
}

function bestEffort(fn: () => void): void {
  try {
    fn();
  } catch {
    // telemetry is best-effort
  }
}

function viewerKindOf(ctx: QueryContext): "member_with_groups" | "member_no_groups" | "none" {
  if (ctx.viewer == null) return "none";
  return (ctx.viewerGroups?.length ?? 0) > 0 ? "member_with_groups" : "member_no_groups";
}

/** `buildQueryContext` plus the memory metrics; a rejected wire viewer is counted, then rethrown. */
export function buildObservedQueryContext(
  surface: MemorySurface,
  identity: ResolvedIdentityForQuery,
  wire: WireQueryContext | undefined,
  forSearch: boolean,
  hooks: MemoryReadHooks,
): QueryContext {
  let ctx: QueryContext;
  try {
    ctx = buildQueryContext(identity, wire, forSearch);
  } catch (cause) {
    if (FORBIDDEN_WIRE_KEYS.some((k) => wire?.[k] !== undefined)) bestEffort(() => hooks.onViewerMissing?.(surface, "wire_viewer_rejected"));
    throw cause;
  }
  bestEffort(() => {
    hooks.onVisibilityRead?.(surface, viewerKindOf(ctx));
    // A group set with no member behind it is dropped by buildQueryContext; count the anomaly (it cannot arise from AgentKeyResolver).
    if (ctx.viewer == null && (identity.groupIds?.length ?? 0) > 0) hooks.onViewerMissing?.(surface, "groups_without_member");
  });
  return ctx;
}

/** The two fields a resolved caller identity supplies — the only source of `tenantId`/`accessLevel` for `buildQueryContext`. */
export interface ResolvedIdentityForQuery {
  /** Optional: only the audit log of `knowhow://projects` reads it; `buildQueryContext` never does. */
  subject?: string;
  tenantId: string;
  accessLevel: AccessLevel;
  scopes?: string[];
  /** The authenticated member's id (`Principal.memberId`); becomes `QueryContext.viewer`. Absent = org-only reads. */
  memberId?: string;
  /** `Principal.groupIds`: the member's live group ids, set only by `AgentKeyResolver`. Ignored without a `memberId`. */
  groupIds?: readonly string[];
  /** `Principal.memoryWrite`: the member key's write capability. Read only by the memory tool handlers. */
  memoryWrite?: boolean;
  /** `Principal.displayName`: the key's display name, the note author stamp. */
  displayName?: string;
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

// plan-rag-gaps-2026-12.md Phase 2: strict-mode scope caps, the `projects` tag limits (projects/app/validation.ts
// MAX_SCOPES / MAX_SCOPE_LENGTH); copied, not imported (mcp-server may not depend on projects/, same reasoning as
// COMPONENT_ALLOWLIST_RE above). Applied ONLY to a strict request so non-strict `scopes` behaves exactly as before.
const MAX_STRICT_SCOPES = 20;
const MAX_STRICT_SCOPE_LENGTH = 100;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER_RE = /[\u0000-\u001f\u007f]/;

function validateScopeMode(raw: unknown): "strict" | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw !== "strict") throw invalidArgument('query_context.scope_mode must be "strict" when present');
  return "strict";
}

/** Validates the EFFECTIVE scopes of a strict request (the wire's, else the credential default). Empty is left to `Search`. */
function validateStrictScopes(scopes: readonly string[] | undefined): void {
  if (scopes === undefined) return;
  if (scopes.length > MAX_STRICT_SCOPES) {
    throw invalidArgument(`query_context.scopes must have at most ${MAX_STRICT_SCOPES} entries in strict mode (got ${scopes.length})`);
  }
  for (const tag of scopes) {
    if (typeof tag !== "string" || tag.trim().length === 0 || tag !== tag.trim() || tag.length > MAX_STRICT_SCOPE_LENGTH || CONTROL_CHARACTER_RE.test(tag)) {
      throw invalidArgument(
        `query_context.scopes entries must be 1-${MAX_STRICT_SCOPE_LENGTH} characters, non-blank, without surrounding whitespace or control characters in strict mode`,
      );
    }
  }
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
function rejectForbiddenWireKeys(wire: WireQueryContext | undefined): void {
  for (const key of FORBIDDEN_WIRE_KEYS) {
    if (wire?.[key] !== undefined) throw invalidArgument(`query_context.${key} is not accepted: the viewer is resolved server-side`);
  }
}

function viewerFields(identity: ResolvedIdentityForQuery): { viewer: string | null; viewerGroups: string[] } {
  if (identity.memberId === undefined) return { viewer: null, viewerGroups: [] };
  return { viewer: `user:${identity.memberId}`, viewerGroups: [...(identity.groupIds ?? [])] };
}

function wireFields(wire: WireQueryContext | undefined) {
  return {
    asOf: wire?.as_of ?? new Date().toISOString(),
    environment: wire?.environment ?? null,
    region: wire?.region ?? null,
    components: validateWireComponents(wire?.components),
    includeSuperseded: wire?.include_superseded ?? false,
    includeExpired: wire?.include_expired,
  };
}

export function buildQueryContext(identity: ResolvedIdentityForQuery, wire: WireQueryContext | undefined, forSearch = true): QueryContext {
  rejectForbiddenWireKeys(wire);
  // `knowhow_fetch`/`knowhow_related` document that they ignore scope_mode, so it is neither validated nor carried for them.
  const scopeMode = forSearch ? validateScopeMode(wire?.scope_mode) : undefined;
  const scopes = wire?.scopes ?? identity.scopes; // INV-S8: explicit replaces the credential default, never merged
  if (scopeMode === "strict") validateStrictScopes(scopes);
  return {
    tenantId: identity.tenantId,
    accessLevel: identity.accessLevel,
    ...viewerFields(identity),
    scopes,
    ...(scopeMode !== undefined ? { scopeMode } : {}),
    ...wireFields(wire),
  };
}

/**
 * What `knowhow_sources` hands its port: the resolved principal's tenant, access level and viewer/group set, built from the SAME
 * `buildQueryContext` the search tools use, so the group set has exactly one origin (laws/viewer-groups-param-scan). Defined here,
 * not in app/ports.ts, because that law allows `viewerGroups:` only in this file.
 */
export interface SourceCatalogCaller {
  tenantId: string;
  accessLevel: AccessLevel;
  /** `user:<memberId>`, or null (org-visible documents only). */
  viewer: string | null;
  viewerGroups: string[];
}

export function sourceCatalogCaller(identity: ResolvedIdentityForQuery): SourceCatalogCaller {
  const ctx = buildQueryContext(identity, undefined, false);
  return { tenantId: ctx.tenantId, accessLevel: ctx.accessLevel, viewer: ctx.viewer ?? null, viewerGroups: [...(ctx.viewerGroups ?? [])] };
}
