// The Confluence Pages report screen (docs/specs/spec-manage-confluence-
// index.md R6-R11; docs/plans/plan-manage-confluence-index.md WP4): on mount
// (and whenever the "needs attention only" filter or the search term
// changes) fetches `GET /api/accounts/confluence-pages` — server-side
// cursor-paginated, server-side filtered (Decision 3) — and owns every piece
// of client-side view state: loading/error, the filter/search values
// actually driving the fetch, the sort column/direction applied to the
// CURRENT page's display order only (sorting is NOT itself a fetch
// parameter — this report has no "sort" query param; see
// ConfluencePagesPanel.tsx's own header comment), and the pagination
// cursor. Delegates every render decision to `ConfluencePagesPanel` (sibling
// file) — split per `ConflictsScreen`/`ConflictsPanel`'s own precedent.
//
// No admin-only remediation actions exist for this report (the PRD is
// explicitly visibility-only for pages — Out of scope: "Any new mutating/
// remediation action"), so unlike ConnectorsScreen this file never fetches
// `GET /session` or branches on viewer role.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ConfluencePageReportRowDto } from "@knowhow/accounts/http-contract";

import { listConfluencePages, type ApiClientDeps } from "../../api/client";
import { describeApiError } from "../../lib/describe-api-error.js";
import { deriveConfluencePageStatus } from "./confluence-page-status.js";
import { ConfluencePagesPanel, type ConfluencePageSortColumn, type SortDirection } from "./ConfluencePagesPanel";

/** Performance NFR's own "default page size 50" — the server clamps to this
 * regardless (Decision 3), but this screen still states it explicitly at
 * its own call site, mirroring every other paginated screen in this
 * package (`ConnectorsScreen`'s `PAGE_SIZE`, `LlmUsageScreen`'s
 * `ENTRIES_PAGE_SIZE`). */
const PAGE_SIZE = 50;

/** How long to wait after the admin stops typing before the search term
 * actually drives a new server request (this file's own implementation
 * choice — R11 doesn't mandate a specific value, only that the search is
 * server-side; no existing packages/admin screen has a live-search box to
 * copy a value from). Long enough to absorb ordinary typing cadence, short
 * enough that the report still feels responsive; a request-per-keystroke
 * would needlessly hammer a route this codebase's own Security review notes
 * carries no rate limiter (docs/plans/plan-manage-confluence-index.md §4). */
const SEARCH_DEBOUNCE_MS = 300;

/** How many consecutive empty-but-more-pages server pages `load()` will
 * skip through in one call before giving up and showing whatever it has —
 * this screen's own implementation choice, bounding a scenario the spec
 * doesn't otherwise cap (a run of report pages whose rows all lost their
 * `indexing/` document summary to a delete race). */
const MAX_EMPTY_PAGE_SKIPS = 20;

/** Exported so its null-fallback behavior can be unit-tested directly
 * (`UsageEntriesTable.tsx`'s `compareUsageEntries` precedent). The
 * fallbacks used here for a null `title`/`spaceKey` MUST match
 * `ConfluencePagesPanel.tsx`'s row renderer's own fallbacks exactly
 * (`row.title ?? row.sourceId`, `row.spaceKey ?? "—"`) — otherwise a row
 * with a null field sorts as if it were an empty string while displaying
 * different text, producing a sort order that visibly contradicts what's
 * shown on screen. */
export function compareConfluencePages(a: ConfluencePageReportRowDto, b: ConfluencePageReportRowDto, column: ConfluencePageSortColumn, direction: SortDirection): number {
  const dir = direction === "ascending" ? 1 : -1;
  return dir * compareByColumn(a, b, column);
}

const SORT_KEYS: ReadonlyMap<string, (r: ConfluencePageReportRowDto) => string> = new Map([
  ["title", (r) => r.title ?? r.sourceId],
  ["spaceKey", (r) => r.spaceKey ?? "—"],
  ["status", deriveConfluencePageStatus],
  ["lastAttemptedAt", (r) => r.lastAttemptedAt],
]);

function compareByColumn(a: ConfluencePageReportRowDto, b: ConfluencePageReportRowDto, column: ConfluencePageSortColumn): number {
  const key = SORT_KEYS.get(column);
  return key ? key(a).localeCompare(key(b)) : 0;
}

export interface ConfluencePagesScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

export function ConfluencePagesScreen({ apiDeps = {} }: ConfluencePagesScreenProps) {
  const [pages, setPages] = useState<ConfluencePageReportRowDto[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** True once the very first fetch has resolved (success or failure) — lets
   * `ConfluencePagesPanel` keep the search box and "needs attention only"
   * toggle mounted (and therefore focusable/interactive) across every
   * SUBSEQUENT reload it itself triggers (typing, toggling, paging), instead
   * of unmounting them on every `loading` transition the way the initial
   * (pre-first-load) state needs to. Without this, every debounced keystroke
   * or toggle click sets `loading` true and unmounts the very control the
   * admin is mid-interaction with, dropping focus out of the search box —
   * matching `UsageEntriesTable.tsx`'s own established precedent of keeping
   * its filter `Select`s mounted unconditionally, only gating the results
   * table itself on `loading`. */
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);

  const [needsAttentionOnly, setNeedsAttentionOnly] = useState(false);
  /** The raw, every-keystroke value bound to the search `Input` — kept
   * separate from `search` below (the debounced value that actually drives
   * the fetch) so the box itself never feels laggy while the request
   * underneath is still debounced. */
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");

  const [sortColumn, setSortColumn] = useState<ConfluencePageSortColumn>("title");
  const [sortDirection, setSortDirection] = useState<SortDirection>("ascending");

  useEffect(() => {
    const timer = setTimeout(() => { setSearch(searchInput.trim()); }, SEARCH_DEBOUNCE_MS);
    return () => { clearTimeout(timer); };
  }, [searchInput]);

  /** Request-generation guard (same purpose/shape as `use-async-section.ts`'s
   * `requestIdRef`, hand-rolled here rather than adopted wholesale because
   * this `load` also owns the empty-page-skip loop and three separate state
   * setters that hook doesn't model). Without it, this screen's own
   * `hasLoadedOnce` design keeps the search box/toggle mounted and
   * interactive WHILE a fetch is in flight, so e.g. clicking "Next page"
   * (whose response can be slowed by the empty-page-skip loop below) and
   * then toggling "needs attention only" before it resolves starts a second,
   * overlapping `load()` call; if the slower one resolves last it silently
   * overwrites the screen with stale, non-matching `pages`/`nextCursor`
   * while the filter controls show the newer selection. */
  const requestIdRef = useRef(0);

  const load = useCallback(
    async (targetCursor?: string) => {
      const requestId = ++requestIdRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        // A page can come back with zero rows while `nextCursor` still
        // points further (e.g. every row on this page lost its matching
        // `indexing/` document summary to a delete race — see
        // `GetConfluencePageReport`'s documented "row omitted, not
        // erroring" behavior). Skip forward through any such empty pages
        // here so the admin never lands on a misleading "nothing here"
        // empty state while more real rows exist beyond the cursor.
        // Capped (rather than an unbounded while) so a pathological run of
        // empty pages can't turn one `load()` call into dozens of
        // sequential round trips — past the cap, stop and show whatever
        // empty/paginated state the last fetched page implies, same as a
        // single genuinely-empty page would.
        let cursorToFetch = targetCursor;
        let response = await listConfluencePages(
          {
            cursor: cursorToFetch,
            limit: PAGE_SIZE,
            needsAttentionOnly: needsAttentionOnly || undefined,
            search: search === "" ? undefined : search,
          },
          apiDeps,
        );
        let emptyPageSkips = 0;
        while (response.pages.length === 0 && response.nextCursor != null && emptyPageSkips < MAX_EMPTY_PAGE_SKIPS) {
          cursorToFetch = response.nextCursor;
          emptyPageSkips += 1;
          response = await listConfluencePages(
            {
              cursor: cursorToFetch,
              limit: PAGE_SIZE,
              needsAttentionOnly: needsAttentionOnly || undefined,
              search: search === "" ? undefined : search,
            },
            apiDeps,
          );
        }
        if (requestId !== requestIdRef.current) {
          return;
        }
        setPages(response.pages);
        setCursor(targetCursor);
        setNextCursor(response.nextCursor ?? undefined);
      } catch (cause) {
        if (requestId !== requestIdRef.current) {
          return;
        }
        setLoadError(describeApiError(cause));
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false);
          setHasLoadedOnce(true);
        }
      }
      // apiDeps is a test-only seam that is stable for the component's
      // lifetime in real usage (see every other screen's identical
      // justification) — deliberately excluded so it never itself triggers
      // a reload; needsAttentionOnly/search ARE real reload triggers
      // (server-side filters, Decision 3) and are listed below.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [needsAttentionOnly, search],
  );

  // A change to "needs attention only" or the (debounced) search term
  // resets pagination to the first page and re-fetches — the same "new
  // query, first page" convention this package's other filtered screens
  // already establish (e.g. LlmUsageScreen's own range/filter-keyed
  // effect). `load`'s identity changes exactly when either does (its own
  // deps above), so this effect — keyed on `load` itself — is this reset's
  // single source of truth; it also covers the very first mount.
  useEffect(() => {
    void load();
  }, [load]);

  const sortedPages = useMemo(() => [...pages].sort((a, b) => compareConfluencePages(a, b, sortColumn, sortDirection)), [pages, sortColumn, sortDirection]);

  function handleSort(column: ConfluencePageSortColumn): void {
    if (column === sortColumn) {
      setSortDirection((current) => (current === "ascending" ? "descending" : "ascending"));
      return;
    }
    setSortColumn(column);
    setSortDirection("ascending");
  }

  return (
    <ConfluencePagesPanel
      loading={loading}
      hasLoadedOnce={hasLoadedOnce}
      error={loadError}
      onRetry={() => { void load(cursor); }}
      pages={sortedPages}
      sortColumn={sortColumn}
      sortDirection={sortDirection}
      onSort={handleSort}
      needsAttentionOnly={needsAttentionOnly}
      onToggleNeedsAttentionOnly={() => { setNeedsAttentionOnly((current) => !current); }}
      searchValue={searchInput}
      onSearchChange={setSearchInput}
      nextCursor={nextCursor}
      onNextPage={() => { void load(nextCursor); }}
    />
  );
}
