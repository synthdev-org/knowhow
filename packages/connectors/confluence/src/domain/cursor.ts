// Confluence's cursor encoding + CQL construction (spec-connectors.md "The
// four v1 connectors": delta mechanism = "CQL lastModified >= cursor
// (hi-water timestamp)"; "Cursor opacity": the cursor is connector-defined
// and opaque to the runtime). Pure functions, no I/O — unit-tested directly.
//
// The cursor the runtime persists carries two things, not just a bare
// timestamp:
//
//   - `since` — the hi-water ISO instant from the last COMPLETED sync run
//     (the property spec-connectors.md's table names). `null` means "no
//     lower bound" (first sync / full enumeration).
//   - `start` — Confluence's own offset-pagination position WITHIN the
//     CURRENT run, reset to 0 once that run's terminal page is reached.
//   - `runMaxSeen` — the highest `version.when` instant seen across every
//     page of THIS run so far (reset to `null` once the run's terminal page
//     is reached, exactly like `start`). `order by lastModified asc` only
//     guarantees the terminal page's own RAW results hold the run's overall
//     max — it says nothing about which of those raw results survive
//     `classifyResult`'s client-side status filtering. If the terminal
//     page's `current`-status items happen to be filtered out (e.g. it
//     contains only draft/historical pages interleaved with real ones by
//     `lastModified`), the terminal page's own `maxSeenIso` never advances
//     past the run's starting `since`, silently discarding a strictly newer
//     max already observed (and already emitted as real upserts) on an
//     earlier, non-terminal page of the SAME run — the persisted cursor
//     would revert to the pre-run watermark and the next incremental sync
//     would re-fetch and re-process everything already synced this run,
//     forever, for as long as that trailing draft page keeps sorting last
//     (bug found in production use; mirrors Slack's `runMaxTs` fix for the
//     analogous "hi-water mark lost mid-run" shape, though the underlying
//     cause here is status filtering rather than descending page order).
//
// This split is this connector's own internal design choice (the frozen SPI
// only requires `cursor: string`, treated as fully opaque) made necessary by
// a real constraint of Confluence Cloud's CQL: date literals in a CQL clause
// are minute-granular (`yyyy-MM-dd HH:mm`), coarser than the millisecond-
// precision ISO instant `version.when` actually carries. Querying
// `lastModified >= "<since, truncated down to the minute>"` can therefore
// legitimately re-return items at/before the exact `since` instant within
// that boundary minute; `confluence-connector.ts` filters those back out
// client-side by comparing full-precision instants, and `start` is what lets
// a single logical CQL query span more results than fit in one HTTP page.
export interface ConfluenceCursor {
  readonly since: string | null;
  readonly start: number;
  readonly runMaxSeen: string | null;
}

const INITIAL_CURSOR: ConfluenceCursor = { since: null, start: 0, runMaxSeen: null };

function hasCursorCore(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null || !("since" in parsed) || !("start" in parsed)) return false;
  const { since, start } = parsed as { since: unknown; start: unknown };
  return (typeof since === "string" || since === null) && typeof start === "number";
}

export function decodeCursor(cursor: string | null): ConfluenceCursor {
  if (cursor === null) return INITIAL_CURSOR;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor);
  } catch {
    throw new Error(`confluence connector: unparseable cursor ${JSON.stringify(cursor)}`);
  }

  if (hasCursorCore(parsed)) {
    // `runMaxSeen` didn't exist before this field was added — a
    // previously-persisted cursor (or one missing/malformed on this field
    // alone) decodes to `null` (meaning "no in-progress run to resume a
    // running max for") rather than throwing, so deploying this change
    // never breaks an in-flight sync. Same backward-compat treatment as
    // Slack's `runMaxTs`.
    const rawRunMaxSeen = (parsed as { runMaxSeen?: unknown }).runMaxSeen;
    const runMaxSeen = typeof rawRunMaxSeen === "string" ? rawRunMaxSeen : null;
    return { ...(parsed as ConfluenceCursor), runMaxSeen };
  }

  throw new Error(`confluence connector: malformed cursor ${JSON.stringify(cursor)}`);
}

export function encodeCursor(cursor: ConfluenceCursor): string {
  return JSON.stringify(cursor);
}

/** Returns the later of two nullable ISO instants (`null` sorts before any
 *  real instant) — used to accumulate `runMaxSeen` across pages of a run. */
export function maxIso(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}

/** Truncates DOWN to the minute (never up) so the CQL boundary never
 *  excludes a page that is genuinely at-or-after `since`. */
export function toCqlDateLiteral(isoInstant: string): string {
  const date = new Date(isoInstant);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
  );
}

/** Confluence CQL string literals are single-quoted with `\"` escaped by
 *  doubling; a value containing a double quote is escaped the same way to
 *  keep the query well-formed. */
function escapeCqlLiteral(value: string): string {
  return value.replaceAll('"', '\\"');
}

/**
 * Describes what pages a single configured Confluence container is scoped
 * to select (spec-manage-confluence-index.md Decision 1) — either every
 * current page in a named space (`mode: 'space'`, `containerKey` is the
 * space key, today's only behavior), or a page and its descendants
 * (`mode: 'page_subtree'`, `containerKey` is the root page id, mirrored
 * onto `rootPageId` for `buildCql`'s own use below). Owned by the domain
 * layer since `buildCql` is pure domain logic; `confluence-connector.ts`
 * (the adapter) reuses this exact shape for its own per-container config
 * field rather than declaring a parallel duplicate.
 */
export interface ConfluenceContainerConfig {
  readonly containerKey: string;
  readonly mode: "space" | "page_subtree";
  readonly rootPageId?: string;
}

function buildScopeClause(container: ConfluenceContainerConfig): string {
  if (container.mode === "page_subtree") {
    // Config-layer validation (apps/server/src/config/connectors.config.ts)
    // fails fast at boot when a page_subtree container has no rootPageId,
    // so this is unreachable in practice — but `rootPageId` is typed
    // optional (it genuinely doesn't exist for a `space` container), so a
    // loud failure here is cheap insurance against a future caller
    // bypassing that validation, rather than silently building a broken
    // CQL query.
    if (!container.rootPageId) {
      throw new Error(
        `confluence connector: page_subtree container "${container.containerKey}" has no rootPageId (config validation should have prevented this)`,
      );
    }
    // `ancestor` returns descendants but not the root page itself
    // (spec-manage-confluence-index.md Decision 1), so the root's own id is
    // OR'd in explicitly. Both interpolations are escaped exactly like the
    // `space` branch's `containerKey` below — an unescaped `rootPageId`
    // would let a crafted/compromised config value break out of the CQL
    // literal and alter the query's logic.
    const rootPageId = escapeCqlLiteral(container.rootPageId);
    return `(ancestor = "${rootPageId}" or id = "${rootPageId}")`;
  }
  return `space = "${escapeCqlLiteral(container.containerKey)}"`;
}

/**
 * Builds the CQL query for one page fetch. `includeTrashed` is the
 * `fetchChanges` (delta, `true`) vs. `fetchAll` (full live enumeration,
 * `false`) switch, used below to gate the hi-water-mark clause.
 *
 * Deliberately carries NO `status` clause. It used to (`status = "current"`
 * / `status in ("current", "trashed")`), but at least one real Confluence
 * Cloud site rejects `status` outright — `/rest/api/content/search` there
 * 400s with `No field exists with the name: 'status'` regardless of space
 * type (confirmed against both a regular `global` space and a
 * `knowledge_base` space on the same site; this is a site/API-version
 * difference, not a per-space one). Dropping the clause is safe rather than
 * a functional regression: Confluence's own default (no `status` clause at
 * all) already excludes trashed content — verified directly against the
 * search API — matching the old explicit `status = "current"` behavior for
 * a full/live enumeration for free. `classifyResult` (confluence-
 * connector.ts) already does the status-aware current/trashed/other
 * classification CLIENT-SIDE on whatever comes back, so it's unaffected —
 * for an incremental fetch (`includeTrashed: true`) this only means a
 * trashed page no longer surfaces inline as an immediate delete signal;
 * the whole-source sweep (spec-connectors.md "Deletion events: partial
 * (trashed) -> sweep") remains the backstop that already exists for exactly
 * this "partial deletion signal" case, so eventual correctness is
 * unaffected — only latency, and only for this signal.
 */
export function buildCql(container: ConfluenceContainerConfig, cursor: ConfluenceCursor, includeTrashed: boolean): string {
  const base = `${buildScopeClause(container)} and type = "page"`;
  // A full enumeration (`includeTrashed === false`, i.e. `fetchAll`) must
  // enumerate the ENTIRE current live set regardless of any hi-water mark —
  // that's what makes it a valid backstop for the sweep-diff union
  // (spec-connectors.md "Deletion events: partial (trashed) -> sweep").
  // Applying `since` here would silently exclude a still-live-but-
  // unmodified-since page from the live set, causing the whole-source
  // sweep to wrongly delete it. Only `fetchChanges` (`includeTrashed ===
  // true`) is a delta query, so only it honors the hi-water mark.
  const withSince = includeTrashed && cursor.since ? `${base} and lastModified >= "${toCqlDateLiteral(cursor.since)}"` : base;
  return `${withSince} order by lastModified asc`;
}
