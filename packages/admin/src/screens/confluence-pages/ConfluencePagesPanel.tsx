// The presentational half of the Confluence Pages report screen split
// (mirrors ConflictsScreen.tsx/ConflictsPanel.tsx's own split, applied here
// per docs/plans/plan-manage-confluence-index.md WP4): `ConfluencePagesScreen`
// (sibling file) owns fetch state — loading/error, the "needs attention
// only" toggle, the title/space search box's value, and cursor pagination —
// and delegates every render decision to this file from plain props alone:
// loading, error+retry, three DISTINCT empty states (zero pages configured /
// needs-attention filter yielded zero / search yielded zero), the table,
// sortable headers, and cursor pagination.
//
// docs/specs/spec-manage-confluence-index.md's "needs attention only" filter
// (R10) and title/space search (R11) are BOTH server-side
// (docs/plans/plan-manage-confluence-index.md WP3's `ListDocumentStatus`
// `filter.needsAttentionOnly`/`filter.search`) — this file never hides a
// fetched row client-side. `needsAttentionOnly`/`searchValue` below are read
// ONLY to decide which of the three empty-state copies applies when `pages`
// is empty, and to name the active search term in that copy.
//
// Row-level status (Never indexed / Failed / Indexed) is a pure client-side
// DERIVATION from already-fetched fields (Assumption A5,
// confluence-page-status.ts) — distinct from the server-side "needs
// attention only" filter above; this module never re-derives that filter,
// only which Badge/label a given row gets.
//
// Status is a Badge, never color alone (Accessibility) — success/neutral/
// danger only (never `primary`), matching ConnectorsPanel.tsx's established
// restriction. Sortable column headers import ConnectorsPanel.tsx's own
// `SortableHeader<C>` (a real, focusable <button> inside a
// role="columnheader" TableCellHead exposing aria-sort — that file's own doc
// comment explains the aria-sort-on-the-cell-not-the-button rationale in
// full) rather than redeclaring it, the same way `UsageEntriesTable.tsx`
// already imports it from `ConnectorsPanel.tsx` (code-review finding, fixed
// there) instead of keeping its own copy. Pagination mirrors ConflictsPanel.tsx's
// server-cursor, Next-only pattern exactly (no page numbers) — this report
// is server-cursor-paginated (Decision 3), not ConnectorsPanel's
// client-side-windowed model.
//
// The title/space search Input has no existing precedent in this codebase
// (every other Input use is a form field, never a live table search box —
// confirmed by the plan's own Ground truth) — built fresh here as a
// Field+FieldLabel(id)+Input(aria-labelledby) trio, the same association
// shape `UsageEntriesTable.tsx`'s own `FilterSelect` already establishes for
// a Select filter, so the search box's visible label is programmatically
// associated exactly the way UX & Design → Accessibility requires.
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  EmptyStateDescription,
  EmptyStateTitle,
  Field,
  FieldLabel,
  Heading,
  Input,
  Pagination,
  PaginationItem,
  Skeleton,
  Stack,
  Switch,
  SwitchThumb,
  Table,
  TableCell,
  TableCellHead,
  TableHead,
  TableRow,
  Text,
} from "@knowhow/ui";

import type { ConfluencePageReportRowDto } from "@knowhow/accounts/http-contract";

import { formatDateTime } from "../../lib/format-date.js";
import { SortableHeader, type BadgeTone, type SortDirection } from "../connectors/ConnectorsPanel.js";
import { deriveConfluencePageStatus, type ConfluencePageStatus } from "./confluence-page-status.js";

/** Distinct tone + label per derived status (Accessibility: label text, not
 * color alone). Labels match the PRD's own vocabulary verbatim ("Never
 * indexed", "Failed") so this UI's copy and the spec/tests never drift. */
const STATUS_BADGE: Record<ConfluencePageStatus, { tone: BadgeTone; label: string }> = {
  ok: { tone: "success", label: "Indexed" },
  never_indexed: { tone: "neutral", label: "Never indexed" },
  failed: { tone: "danger", label: "Failed" },
};

export type ConfluencePageSortColumn = "title" | "spaceKey" | "status" | "lastAttemptedAt";
export type { SortDirection };

export interface ConfluencePagesPanelProps {
  /** True while the initial (or a retried/paged/filtered) fetch is in
   * flight. */
  loading: boolean;
  /** True once the very first fetch has resolved (success or failure) —
   * lets the search box / "needs attention only" toggle stay mounted across
   * every SUBSEQUENT `loading` transition (see `ConfluencePagesScreen`'s own
   * header comment on this flag); only the pre-first-load state hides them
   * outright. */
  hasLoadedOnce: boolean;
  /** A user-facing message describing the last failed fetch, or `null`. */
  error: string | null;
  onRetry: () => void;
  /** The current page's rows, exactly as the server returned them
   * (already filtered/paginated server-side per Decision 3) — this file
   * only ever re-orders them for display (`sortColumn`/`sortDirection`
   * below), never hides any. */
  pages: ConfluencePageReportRowDto[];
  sortColumn: ConfluencePageSortColumn;
  sortDirection: SortDirection;
  onSort: (column: ConfluencePageSortColumn) => void;
  /** The server-side "needs attention only" filter's current value
   * (R10) — read here only to choose which empty-state copy applies. */
  needsAttentionOnly: boolean;
  onToggleNeedsAttentionOnly: () => void;
  /** The server-side title/space search's current value (R11) — read here
   * both to control the search `Input` and to name the active term in the
   * "search yielded zero" empty state. */
  searchValue: string;
  onSearchChange: (value: string) => void;
  /** The cursor for the next page, or `undefined` when this is the last
   * page — mirrors ConflictsPanelProps.nextCursor exactly. */
  nextCursor: string | undefined;
  onNextPage: () => void;
}

const SEARCH_LABEL_ID = "confluence-pages-search-label";

interface ConfluencePagesDisplayState {
  trimmedSearch: string;
  searchYieldedZero: boolean;
  needsAttentionFilteredToZero: boolean;
  zeroConfigured: boolean;
  showRows: boolean;
  showControls: boolean;
}

/** Derives every render decision below from plain props — pulled out of
 * `ConfluencePagesPanel` itself so its own body reads as a flat sequence of
 * `{flag ? (...) : null}` blocks (SonarQube S3776).
 *
 * Precedence between the two possible "filtered/searched to zero" copies
 * (this file's own judgment call — the PRD requires three DISTINCT empty
 * states but doesn't spell out what happens when both are active at once):
 * an active search term names itself in its own copy regardless of whether
 * "needs attention only" is ALSO on, since the search term is the more
 * specific thing the admin just typed; "needs attention" only gets its own
 * copy when search is empty. The two are therefore mutually exclusive by
 * construction (`needsAttentionFilteredToZero` requires
 * `trimmedSearch === ""`), so at most one of the three EmptyStates ever
 * renders. */
function showControls(error: unknown, zeroConfigured: boolean, hasLoadedOnce: boolean, loading: boolean): boolean {
  return !error && !zeroConfigured && (hasLoadedOnce || !loading);
}

function deriveConfluencePagesDisplayState(props: ConfluencePagesPanelProps): ConfluencePagesDisplayState {
  const { loading, hasLoadedOnce, error, pages, needsAttentionOnly, searchValue } = props;
  const trimmedSearch = searchValue.trim();
  const noError = !loading && !error;
  const isEmptyResult = noError && pages.length === 0;
  const zeroConfigured = isEmptyResult && !needsAttentionOnly && trimmedSearch === "";
  return {
    trimmedSearch,
    searchYieldedZero: isEmptyResult && trimmedSearch !== "",
    needsAttentionFilteredToZero: isEmptyResult && needsAttentionOnly && trimmedSearch === "",
    zeroConfigured,
    showRows: noError && pages.length > 0,
    // The search box + "needs attention only" toggle stay visible through
    // every state except "zero pages configured at all" (mirrors
    // ConnectorsPanel.tsx's own `allCount > 0` gate for its Switch) — an
    // admin filtered/searched to zero still needs to see and clear the
    // control that got them there. Gating this on `!loading` directly (as
    // opposed to `hasLoadedOnce`) would unmount the search Input/Switch on
    // every reload THEY themselves trigger (a debounced keystroke, a toggle
    // click, a page change) — dropping keyboard focus out of the box an
    // admin is actively typing into. Only the pre-first-load state (when we
    // don't yet know whether anything is configured at all) hides them
    // outright; every reload after that keeps them mounted, matching
    // `UsageEntriesTable.tsx`'s own filter `Select`s, which are never gated
    // on `loading` at all.
    showControls: showControls(error, zeroConfigured, hasLoadedOnce, loading),
  };
}

/** Renders the full `/admin/confluence-pages` screen body from props
 * alone. */
export function ConfluencePagesPanel(props: ConfluencePagesPanelProps) {
  const {
    loading,
    error,
    onRetry,
    pages,
    sortColumn,
    sortDirection,
    onSort,
    needsAttentionOnly,
    onToggleNeedsAttentionOnly,
    searchValue,
    onSearchChange,
    nextCursor,
    onNextPage,
  } = props;
  const { trimmedSearch, searchYieldedZero, needsAttentionFilteredToZero, zeroConfigured, showRows, showControls } =
    deriveConfluencePagesDisplayState(props);

  return (
    <Stack gap="lg" className="max-w-6xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        Confluence Pages
      </Heading>

      {loading ? (
        <Stack gap="xs" aria-label="Loading Confluence pages">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </Stack>
      ) : null}

      {error ? (
        <Alert tone="danger" role="alert">
          <Stack gap="2xs">
            <Text>{error}</Text>
            <Button intent="secondary" onClick={onRetry}>
              Retry
            </Button>
          </Stack>
        </Alert>
      ) : null}

      {zeroConfigured ? (
        <EmptyState>
          <EmptyStateTitle>No Confluence pages in scope</EmptyStateTitle>
          <EmptyStateDescription>
            Confluence container selection (whole space or a page subtree) is configured at deployment time. Once a
            container is set up for this tenant and has synced, its in-scope pages appear here.
          </EmptyStateDescription>
        </EmptyState>
      ) : null}

      {showControls ? (
        <Stack gap="sm" className="flex-row flex-wrap items-end justify-between">
          <Field>
            <FieldLabel id={SEARCH_LABEL_ID}>Search by title or space</FieldLabel>
            <Input
              aria-labelledby={SEARCH_LABEL_ID}
              type="search"
              value={searchValue}
              placeholder="e.g. Runbook or ARCH"
              onChange={(event) => { onSearchChange(event.target.value); }}
            />
          </Field>

          <label className="inline-flex items-center gap-xs w-fit cursor-pointer">
            <span className="relative inline-flex">
              <Switch checked={needsAttentionOnly} state={needsAttentionOnly ? "on" : undefined} onChange={onToggleNeedsAttentionOnly} />
              <SwitchThumb state={needsAttentionOnly ? "on" : undefined} className="absolute top-2xs left-2xs pointer-events-none" />
            </span>
            <Text>Needs attention only</Text>
          </label>
        </Stack>
      ) : null}

      {needsAttentionFilteredToZero ? (
        <EmptyState>
          <EmptyStateTitle>No pages need attention right now</EmptyStateTitle>
          <EmptyStateDescription>Every in-scope page&rsquo;s most recent indexing attempt succeeded.</EmptyStateDescription>
          <Button intent="secondary" onClick={onToggleNeedsAttentionOnly}>
            Clear filter
          </Button>
        </EmptyState>
      ) : null}

      {searchYieldedZero ? (
        <EmptyState>
          <EmptyStateTitle>No pages match &ldquo;{trimmedSearch}&rdquo;</EmptyStateTitle>
          <EmptyStateDescription>Try a different title or space key, or clear the search.</EmptyStateDescription>
          <Button intent="secondary" onClick={() => { onSearchChange(""); }}>
            Clear search
          </Button>
        </EmptyState>
      ) : null}

      {showRows ? (
        <ConfluencePagesResults
          pages={pages}
          sortColumn={sortColumn}
          sortDirection={sortDirection}
          onSort={onSort}
          nextCursor={nextCursor}
          onNextPage={onNextPage}
        />
      ) : null}
    </Stack>
  );
}

interface ConfluencePagesResultsProps {
  pages: ConfluencePageReportRowDto[];
  sortColumn: ConfluencePageSortColumn;
  sortDirection: SortDirection;
  onSort: (column: ConfluencePageSortColumn) => void;
  nextCursor: string | undefined;
  onNextPage: () => void;
}

function ConfluencePagesResults({ pages, sortColumn, sortDirection, onSort, nextCursor, onNextPage }: ConfluencePagesResultsProps) {
  return (
    <>
      <Table>
        <TableHead>
          <TableRow>
            <SortableHeader label="Title" column="title" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
            <SortableHeader label="Space" column="spaceKey" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
            <SortableHeader label="Status" column="status" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
            <SortableHeader
              label="Last indexed"
              column="lastAttemptedAt"
              activeColumn={sortColumn}
              direction={sortDirection}
              onSort={onSort}
            />
            <TableCellHead>Error</TableCellHead>
          </TableRow>
        </TableHead>
        {pages.map((row) => (
          <ConfluencePageRow key={row.sourceId} row={row} />
        ))}
      </Table>

      <Pagination>
        <NextPageItem nextCursor={nextCursor} onNextPage={onNextPage} />
      </Pagination>
    </>
  );
}

function ConfluencePageRow({ row }: { row: ConfluencePageReportRowDto }) {
  const status = deriveConfluencePageStatus(row);
  const badge = STATUS_BADGE[status];
  return (
    <TableRow key={row.sourceId} data-testid={`confluence-page-row-${row.sourceId}`}>
      <TableCell>
        {row.sourceUrl ? (
          <a href={row.sourceUrl} target="_blank" rel="noreferrer" className="underline">
            {row.title ?? row.sourceId}
          </a>
        ) : (
          row.title ?? row.sourceId
        )}
      </TableCell>
      <TableCell>{row.spaceKey ?? "—"}</TableCell>
      <TableCell>
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </TableCell>
      <TableCell>{formatDateTime(row.lastAttemptedAt)}</TableCell>
      <TableCell>
        {row.lastError ? (
          <span className="block max-w-xs truncate" title={row.lastError}>
            {row.lastError}
          </span>
        ) : (
          "—"
        )}
      </TableCell>
    </TableRow>
  );
}

interface NextPageItemProps {
  nextCursor: string | undefined;
  onNextPage: () => void;
}

function NextPageItem({ nextCursor, onNextPage }: NextPageItemProps) {
  return (
    <PaginationItem
      role="button"
      aria-label="Next page"
      tabIndex={nextCursor !== undefined ? 0 : -1}
      aria-disabled={nextCursor === undefined}
      className={nextCursor === undefined ? "opacity-40 pointer-events-none cursor-not-allowed" : undefined}
      onClick={() => {
        if (nextCursor !== undefined) {
          onNextPage();
        }
      }}
      onKeyDown={(event) => {
        if (nextCursor !== undefined && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onNextPage();
        }
      }}
    >
      Next
    </PaginationItem>
  );
}
