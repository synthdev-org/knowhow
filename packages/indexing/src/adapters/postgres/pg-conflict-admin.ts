// Postgres-backed `ConflictAdmin` implementation (architecture rule 3 —
// domain defines `ConflictAdmin`, this adapter package provides
// `PgConflictAdmin`). indexing's FOURTH public port
// (spec-reconciliation.md decision 7, decided/implemented; ports.ts's own
// header comment) — consumed only by `accounts/`'s management-plane
// wrappers, built in a LATER stage of this same run. Deliberately a
// SEPARATE class/file from `ReconciliationSource`'s Postgres adapter
// (`pg-reconciliation-source.ts`, a sibling agent's exclusive work in this
// same parallel build stage — not touched here) even though both read/write
// `fact_conflicts`, per architecture rule 14: a background job and a human
// admin action are different consumer relationships with different failure
// semantics.
//
// Same (pools, tenantResolver) constructor shape and the same
// `withTenantScopedConnection` resolve-then-acquire helper every other
// Postgres adapter in this package already uses (`pg-community-store.ts`'s
// own header comment names the convention explicitly) — no new pattern.
//
// JOIN pattern for `listConflicts`' excerpts mirrors
// `pg-index-query.ts`'s `SELECT_CHUNK_DETAIL_SQL`/`SELECT_PROPOSITION_DETAIL_SQL`
// (`fact_context` joined to whichever of `chunks`/`propositions` the row's
// `subject_type` names) — `fact_conflicts.fact_a_id`/`fact_b_id` reference
// `fact_context.id`, not a chunk/proposition id directly, so getting from a
// conflict row to displayable excerpt text needs `fact_conflicts` ->
// `fact_context` -> (`chunks` | `propositions`), done here via two LEFT
// JOINs per side (only one of which will match, gated on `subject_type`) and
// a `COALESCE` — the same "one row shape covers both source types" trick
// `SEARCH_CANDIDATES_SQL`'s chunk/proposition UNION ALL arms use, just via
// LEFT JOIN + COALESCE instead of UNION ALL since this query returns exactly
// one row per `fact_conflicts` id, not one row per candidate arm. `links`
// carry no free-text `content` column (`supersession-write.ts`'s own header
// comment makes the identical observation for its candidate pool) so a
// conflict pair naming a `link`-subject fact_context row — which
// `reconciliation/`'s candidate generation never actually produces, since
// `ReconciliationSource.findConflictCandidates` only ever compares
// chunk/proposition facts — is out of scope for excerpt rendering; the
// COALESCE simply yields `null` there rather than a query error, and the
// excerpt-building step below falls back to an empty string so the DTO's
// `excerpt: string` contract (never `string | null`) still holds.
//
// JUDGMENT CALL — cursor encoding: `listConflicts` orders by
// `detected_at DESC` (spec-reconciliation.md's Ports section: "detectedAt"
// is the row's natural recency field, and the UX & Design section's primary
// flow lists conflicts most-recent-first), which the existing
// `domain/index-query-filters.ts#encodeListCursor`/`decodeListCursor` pair
// cannot back — that pair's keyset is `id`-only, correct only for its own
// callers' `id ASC` enumeration (its own header comment: "every `list*`
// table's primary key is... safe to sort by" — true for an arbitrary total
// order over `id`, but `detected_at` is a distinct, non-unique column, so an
// `id`-only cursor could skip or repeat rows across a page boundary when two
// rows share a `detected_at` value, which `now()`-timestamped rows can).
// `pg-reconciliation-source.ts` (the sibling adapter for
// `ReconciliationSource.listFactIds`, built in parallel in this same stage)
// was not present in this package when this file was written, so there was
// no existing `fact_conflicts`-shaped cursor convention to mirror per this
// stage's own instructions ("if you can't find it, implement a simple
// base64-JSON cursor and note it in your report"). This file therefore
// defines its own `(detectedAt, id)` composite keyset cursor — see
// `encodeConflictCursor`/`decodeConflictCursor` below. If a later stage
// discovers `ReconciliationSource.listFactIds`' own adapter settled on a
// different convention, reconciling the two is that stage's call, not
// retrofitted here speculatively. The base64-JSON encode/decode itself now
// delegates to `@knowhow/cursor-codec`'s `encodeCompositeCursor`/
// `decodeCompositeCursor` (code-review finding — this and
// `llm-usage/adapters/postgres/pg-usage-query.ts` had drifted into two
// independent copies of the identical `(timestamp, id)` pattern); this
// adapter still owns its own error type/message below.

import { decodeCompositeCursor, encodeCompositeCursor, MalformedCompositeCursorError } from "@knowhow/cursor-codec";
import type { TenantResolver } from "@knowhow/tenancy";

import type { ConflictDisposition, ConflictStatus, ConflictSummary } from "../../domain/dtos.js";
import type { ConflictAdmin } from "../../domain/ports.js";
import type { PgConnection, TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

// How much of a fact's content to show in the admin list screen's `ds-table`
// row (UX & Design, "Primary flow": "each row shows both facts' excerpts").
// No existing excerpt-length convention exists elsewhere in this package
// (`pg-index-query.ts`'s own `matchedExcerpt` is wired `null`, "best-effort
// excerpt computation is not done this phase" — no precedent to match) so
// this is a fresh, deliberately generous judgment call: long enough for an
// admin to recognize the claim without opening the full fact, short enough
// to keep `ds-table` rows scannable.
const EXCERPT_MAX_CHARS = 240;

export class ConflictAlreadyResolvedError extends Error {
  constructor(
    readonly conflictId: string,
    readonly action: "dismissed" | "reverted",
  ) {
    super(
      `fact_conflicts row "${conflictId}" cannot be ${action}: it is not in the expected active/matching-` +
        `disposition state (already dismissed/reverted by another admin, or superseded by a later reconciliation ` +
        `sweep) — surface as the "already resolved" 409-shaped error, spec-reconciliation.md's "Race/already-` +
        `acted-on" UX rule`,
    );
    this.name = "ConflictAlreadyResolvedError";
  }
}

// Named/exported (code-review finding) rather than a bare `new Error(...)`
// so `accounts/adapters/http/conflict-handlers.ts`'s `mapUseCaseError` can
// `instanceof`-check for it and map it to a 400-shaped `invalid_argument`
// response — mirrors `pg-usage-query.ts`'s own exported `MalformedCursorError`
// and `llm-usage-handlers.ts`'s `mapUseCaseError` branch for it. Without a
// named class here, a malformed cursor fell through to the generic
// `503 unavailable` branch, indistinguishable from a real outage.
export class MalformedConflictCursorError extends Error {
  constructor(readonly cursor: string) {
    super(`malformed ConflictAdmin.listConflicts cursor: ${JSON.stringify(cursor)}`);
    this.name = "MalformedConflictCursorError";
  }
}

interface ConflictCursor {
  detectedAt: string;
  id: string;
}

function encodeConflictCursor(detectedAt: string, id: string): string {
  return encodeCompositeCursor("detectedAt", detectedAt, id);
}

// Matches Postgres's `uuid` textual representation — same pattern
// `pg-usage-query.ts`'s `decodeUsageEntryCursor` already validates its own
// cursor's `id` field with. Rejecting anything else here (rather than
// letting a malformed value reach `$5::uuid` in `LIST_CONFLICTS_SQL` below)
// keeps a bad cursor a clean 400-shaped error instead of a raw Postgres
// "invalid input syntax for type uuid" surfacing as an unhandled 500
// (code-review finding — this file's own `decodeConflictCursor` had no
// `isValidId` check, unlike its sibling).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeConflictCursor(cursor: string): ConflictCursor {
  try {
    const { sortKey, id } = decodeCompositeCursor("detectedAt", cursor, (candidateId) => UUID_PATTERN.test(candidateId));
    return { detectedAt: sortKey, id };
  } catch (err) {
    if (err instanceof MalformedCompositeCursorError) {
      throw new MalformedConflictCursorError(cursor);
    }
    throw err;
  }
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIso(value);
}

function excerptOf(content: string | null): string {
  if (content === null) {
    return "";
  }
  return content.length > EXCERPT_MAX_CHARS ? `${content.slice(0, EXCERPT_MAX_CHARS)}…` : content;
}

// Overfetch by `limit + 1`, same convention as
// `domain/index-query-filters.ts#paginateRows` (trim back to `limit`, mint
// `nextCursor` from the last kept row) — reimplemented locally rather than
// reused because that helper's cursor is `id`-only (see this file's header
// comment).

interface ConflictListRow {
  id: string;
  disposition: ConflictDisposition;
  status: ConflictStatus;
  reasoning: string;
  // Selected via `to_char(... 'US')`, not the bare column — node-postgres's
  // default timestamptz parser produces a JS `Date` (millisecond
  // resolution), which would truncate the microsecond precision this
  // keyset cursor's `< (detected_at, id)` boundary comparison depends on
  // (code-review finding: mirrors `pg-usage-query.ts`'s same fix).
  detected_at: string;
  resolved_at: string | Date | null;
  fact_a_type: string;
  fact_a_id: string;
  fact_a_excerpt: string | null;
  fact_b_type: string;
  fact_b_id: string;
  fact_b_excerpt: string | null;
}

const LIST_CONFLICTS_SQL = `
  SELECT
    fcf.id, fcf.disposition, fcf.status, fcf.reasoning,
    to_char(fcf.detected_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS detected_at,
    fcf.resolved_at,
    fca.subject_type AS fact_a_type, fca.subject_id AS fact_a_id,
    COALESCE(fca_chunk.content, fca_prop.content) AS fact_a_excerpt,
    fcb.subject_type AS fact_b_type, fcb.subject_id AS fact_b_id,
    COALESCE(fcb_chunk.content, fcb_prop.content) AS fact_b_excerpt
  FROM fact_conflicts fcf
  JOIN fact_context fca ON fca.id = fcf.fact_a_id AND fca.tenant_id = fcf.tenant_id
  JOIN fact_context fcb ON fcb.id = fcf.fact_b_id AND fcb.tenant_id = fcf.tenant_id
  LEFT JOIN chunks fca_chunk
    ON fca.subject_type = 'chunk' AND fca_chunk.id = fca.subject_id AND fca_chunk.tenant_id = fcf.tenant_id
  LEFT JOIN propositions fca_prop
    ON fca.subject_type = 'proposition' AND fca_prop.id = fca.subject_id AND fca_prop.tenant_id = fcf.tenant_id
  LEFT JOIN chunks fcb_chunk
    ON fcb.subject_type = 'chunk' AND fcb_chunk.id = fcb.subject_id AND fcb_chunk.tenant_id = fcf.tenant_id
  LEFT JOIN propositions fcb_prop
    ON fcb.subject_type = 'proposition' AND fcb_prop.id = fcb.subject_id AND fcb_prop.tenant_id = fcf.tenant_id
  WHERE fcf.tenant_id = $1
    AND ($2::text IS NULL OR fcf.disposition = $2)
    AND ($3::text IS NULL OR fcf.status = $3)
    AND ($4::timestamptz IS NULL OR (fcf.detected_at, fcf.id) < ($4::timestamptz, $5::uuid))
  ORDER BY fcf.detected_at DESC, fcf.id DESC
  LIMIT $6
`;

const DISMISS_CONFLICT_SQL = `
  UPDATE fact_conflicts
  SET status = 'dismissed', admin_note = $3, resolved_at = now()
  WHERE tenant_id = $1 AND id = $2 AND disposition = 'unresolved' AND status = 'active'
  RETURNING id
`;

interface RevertCandidateRow {
  id: string;
  fact_a_id: string;
  fact_b_id: string;
  disposition: ConflictDisposition;
  previous_scopes: string[] | null;
  narrowed_fact_id: string | null;
}

const SELECT_REVERT_CANDIDATE_SQL = `
  SELECT id, fact_a_id, fact_b_id, disposition, previous_scopes, narrowed_fact_id
  FROM fact_conflicts
  WHERE tenant_id = $1 AND id = $2 AND status = 'active' AND disposition IN ('supersede', 'split_scope')
  FOR UPDATE
`;

const DELETE_SUPERSESSION_EDGE_SQL = `
  DELETE FROM fact_supersessions
  WHERE tenant_id = $1
    AND (
      (superseding_id = $2 AND superseded_id = $3)
      OR (superseding_id = $3 AND superseded_id = $2)
    )
`;

interface FactScopesRow {
  id: string;
  scopes: string[];
}

const SELECT_FACT_SCOPES_SQL = `
  SELECT id, scopes FROM fact_context WHERE tenant_id = $1 AND id = ANY($2::uuid[])
`;

const RESTORE_FACT_SCOPES_SQL = `
  UPDATE fact_context SET scopes = $3::text[] WHERE tenant_id = $1 AND id = $2
`;

const MARK_CONFLICT_REVERTED_SQL = `
  UPDATE fact_conflicts
  SET status = 'reverted', admin_note = $3, resolved_at = now()
  WHERE tenant_id = $1 AND id = $2
`;

function toConflictSummary(row: ConflictListRow): ConflictSummary {
  return {
    id: row.id,
    factA: {
      ref: { type: row.fact_a_type, id: row.fact_a_id },
      excerpt: excerptOf(row.fact_a_excerpt),
    },
    factB: {
      ref: { type: row.fact_b_type, id: row.fact_b_id },
      excerpt: excerptOf(row.fact_b_excerpt),
    },
    disposition: row.disposition,
    reasoning: row.reasoning,
    detectedAt: row.detected_at,
    status: row.status,
    resolvedAt: toIsoOrNull(row.resolved_at),
  };
}

function listParams(
  req: { tenantId: string; disposition?: ConflictDisposition; status?: ConflictStatus; limit: number },
  cursor: { detectedAt: string; id: string } | null,
): unknown[] {
  return [
    req.tenantId,
    req.disposition ?? null,
    req.status ?? null,
    cursor?.detectedAt ?? null,
    cursor?.id ?? null,
    req.limit + 1,
  ];
}

export class PgConflictAdmin implements ConflictAdmin {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async listConflicts(req: {
    tenantId: string;
    disposition?: ConflictDisposition;
    status?: ConflictStatus;
    limit: number;
    cursor?: string;
  }): Promise<{ items: ConflictSummary[]; nextCursor?: string }> {
    // Decoded before acquiring a connection (code-review finding — backports
    // `pg-usage-query.ts`'s `listEntries` fix to this sibling adapter): a
    // malformed cursor is a pure client-input error and should fail without
    // paying for a pool checkout + BEGIN/SET LOCAL + ROLLBACK first.
    const cursor = req.cursor ? decodeConflictCursor(req.cursor) : null;

    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const { rows } = await client.query<ConflictListRow>(LIST_CONFLICTS_SQL, listParams(req, cursor));

      const hasMore = rows.length > req.limit;
      const pageRows = hasMore ? rows.slice(0, req.limit) : rows;

      const items = pageRows.map(toConflictSummary);

      const result: { items: ConflictSummary[]; nextCursor?: string } = { items };
      if (hasMore) {
        const last = pageRows[pageRows.length - 1]!;
        result.nextCursor = encodeConflictCursor(last.detected_at, last.id);
      }
      return result;
    });
  }

  async dismissConflict(req: { tenantId: string; conflictId: string; note: string }): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const { rows } = await client.query<{ id: string }>(DISMISS_CONFLICT_SQL, [
        req.tenantId,
        req.conflictId,
        req.note,
      ]);
      if (rows.length === 0) {
        throw new ConflictAlreadyResolvedError(req.conflictId, "dismissed");
      }
    });
  }

  async revertResolution(req: { tenantId: string; conflictId: string; note: string }): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const { rows } = await client.query<RevertCandidateRow>(SELECT_REVERT_CANDIDATE_SQL, [
        req.tenantId,
        req.conflictId,
      ]);
      if (rows.length === 0) {
        throw new ConflictAlreadyResolvedError(req.conflictId, "reverted");
      }
      const candidate = rows[0]!;

      if (candidate.disposition === "supersede") {
        await this.revertSupersession(client, req.tenantId, candidate);
      } else {
        await this.revertScopeNarrowing(client, req.tenantId, candidate);
      }

      await client.query(MARK_CONFLICT_REVERTED_SQL, [req.tenantId, req.conflictId, req.note]);
    });
  }

  private async revertSupersession(client: PgConnection, tenantId: string, candidate: RevertCandidateRow): Promise<void> {
    // fact_conflicts stores the pair canonically ordered (fact_a_id <
    // fact_b_id — the CHECK constraint), not directionally, so the actual
    // supersession edge could point either way; checking both orderings is
    // safe because at most one such edge should exist for a genuinely-
    // superseded pair (spec-reconciliation.md decision 7's own note).
    await client.query(DELETE_SUPERSESSION_EDGE_SQL, [tenantId, candidate.fact_a_id, candidate.fact_b_id]);
  }

  private async revertScopeNarrowing(client: PgConnection, tenantId: string, candidate: RevertCandidateRow): Promise<void> {
    if (candidate.previous_scopes === null) {
      throw new Error(
        `fact_conflicts row "${candidate.id}" has disposition='split_scope' but no previous_scopes snapshot — ` +
          `cannot revert (data inconsistency: NarrowFactScope should always snapshot previous_scopes)`,
      );
    }
    // `narrowed_fact_id` (migrations/0013, 2026-08-06 final verification
    // pass) is the reliable source of "which of fact_a_id/fact_b_id this
    // previous_scopes snapshot belongs to" — RESOLVED a real bug in this
    // method's earlier heuristic ("pick whichever fact's CURRENT scopes
    // differ from previous_scopes"), which was wrong whenever the untouched
    // PEER fact's own current scopes also happened to differ in shape from
    // previous_scopes (the common case — previous_scopes is a snapshot
    // specific to the narrowed fact alone, unrelated to the peer's own
    // scopes), and could silently restore the WRONG fact's scopes depending
    // on incidental row order. See migrations/0013's own header comment for
    // the failing case this closes.
    if (candidate.narrowed_fact_id === null) {
      throw new Error(
        `fact_conflicts row "${candidate.id}" has disposition='split_scope' but no narrowed_fact_id — ` +
          `cannot revert (data inconsistency: NarrowFactScope should always record narrowed_fact_id)`,
      );
    }
    const previousScopes = candidate.previous_scopes;

    const { rows: factRows } = await client.query<FactScopesRow>(SELECT_FACT_SCOPES_SQL, [
      tenantId,
      [candidate.fact_a_id, candidate.fact_b_id],
    ]);

    const narrowed = factRows.find((row) => row.id === candidate.narrowed_fact_id);

    if (!narrowed) {
      throw new Error(
        `fact_conflicts row "${candidate.id}": its narrowed_fact_id "${candidate.narrowed_fact_id}" has no ` +
          `fact_context row — cannot revert scope narrowing`,
      );
    }

    await client.query(RESTORE_FACT_SCOPES_SQL, [tenantId, narrowed.id, previousScopes]);
  }
}
