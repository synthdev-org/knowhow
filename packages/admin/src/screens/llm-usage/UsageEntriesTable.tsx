// docs/specs/spec-llm-usage-dashboard.md Decision 7's drill-down table
// (docs/plans/plan-llm-usage-dashboard.md WP4), plus WP5's "Export CSV"
// button (`handleExport` below — builds its request from exactly this
// component's own `filters`/`range` props, the SAME two inputs the table's
// own entries fetch already uses, so the export can never drift from what's
// displayed; see `api/client.ts`'s `exportLlmUsageCsv`/
// `buildExportLlmUsageCsvUrl` for the same-origin browser-native download
// mechanism, Decision 1/3/NFR "footer-row completeness" signal). Reuses
// `ConflictsPanel.tsx`'s
// `Table`/`TableRow`/`TableCell`/cursor-`Pagination` primitives exactly
// (Decision 7's own "reuses ConflictsPanel's primitives" text — no page
// numbers, one "Next" control) and `ConnectorsPanel.tsx`'s
// `SortableHeader<C>` pattern for the Should-priority sortable columns
// (PRD Scope's own cut-order names this the first thing to cut under time
// pressure; implemented here since nothing forced a cut, but kept
// intentionally simple — sorting only reorders the CURRENT server-
// paginated page, not the full filtered/date-ranged result set, since
// `ListUsageEntries` (Decision 1) is cursor-paginated server-side, unlike
// `ListConnectorHealth`'s ≤50-row, no-pagination read that `ConnectorsPanel`'s
// own client-side sort operates over).
//
// Filters (provider/model/callSite/status) are `Select` controls copying
// `MembersScreen.tsx:226-237`'s `Select`+`SelectChevron` pattern — the SAME
// `onFiltersChange` callback a chart bar/day click uses (Decision 7: "a
// chart click is equivalent to setting these controls manually, not a
// separate code path" — `LlmUsageScreen` wires both through one
// `setFilters` call, never a second code path).
//
// `status = 'error'` rows render a `danger` Badge ("Error" + `errorType`);
// `success` rows render a `neutral` Badge ("OK") — deliberately NOT
// `success`/green (Decision 7: an unremarkable default, not a signal worth
// highlighting the way a healthy connector is in the connector-health
// precedent). Never color-only — every Badge here always carries text.
import { useState } from "react";

import type { CallSiteDto, LlmUsageErrorTypeDto, LlmUsageStatusDto, UsageLogEntryDto } from "@knowhow/accounts/http-contract";

import { Alert, Badge, Button, EmptyState, EmptyStateDescription, EmptyStateTitle, Field, FieldLabel, Pagination, PaginationItem, Select, SelectChevron, Skeleton, Stack, Table, TableCell, TableHead, TableRow, Text } from "@knowhow/ui";

import { exportLlmUsageCsv, type ExportLlmUsageCsvDeps } from "../../api/client.js";
import { SortableHeader } from "../connectors/ConnectorsPanel.js";
import { describeApiError } from "../../lib/describe-api-error.js";
import { formatUsd } from "../../lib/format-currency.js";
import { formatDateTime } from "../../lib/format-date.js";
import { formatCount } from "../../lib/format-number.js";
import { AsyncErrorAlert } from "./AsyncErrorAlert.js";

export type SortDirection = "ascending" | "descending";

export type UsageEntrySortColumn = "createdAt" | "provider" | "model" | "callSite" | "inputTokens" | "outputTokens" | "costUsd" | "latencyMs" | "status";

/** Sorts only the CURRENT fetched page (see file header) — exported for
 * direct unit testing (rule-testing rule 1). */
export function compareUsageEntries(a: UsageLogEntryDto, b: UsageLogEntryDto, column: UsageEntrySortColumn, direction: SortDirection): number {
  const dir = direction === "ascending" ? 1 : -1;
  switch (column) {
    case "createdAt":
      return dir * a.createdAt.localeCompare(b.createdAt);
    case "provider":
      return dir * a.provider.localeCompare(b.provider);
    case "model":
      return dir * a.model.localeCompare(b.model);
    case "callSite":
      return dir * a.callSite.localeCompare(b.callSite);
    case "inputTokens":
      return dir * (a.inputTokens - b.inputTokens);
    case "outputTokens":
      return dir * (a.outputTokens - b.outputTokens);
    case "costUsd": {
      // `costUsd: null` means "no priced cost data" (e.g. an unpriced
      // model), not "$0" — coercing both to 0 would rank an unpriced row
      // alongside genuinely-free rows instead of distinctly (code-review
      // finding). Sort unpriced rows after priced ones regardless of
      // direction, since "unknown" isn't meaningfully greater or less than
      // a known amount.
      if (a.costUsd === null && b.costUsd === null) return 0;
      if (a.costUsd === null) return 1;
      if (b.costUsd === null) return -1;
      return dir * (a.costUsd - b.costUsd);
    }
    case "latencyMs":
      return dir * (a.latencyMs - b.latencyMs);
    case "status":
      return dir * a.status.localeCompare(b.status);
    default:
      return 0;
  }
}

export interface UsageEntryFilterState {
  provider?: string;
  model?: string;
  callSite?: CallSiteDto;
  status?: LlmUsageStatusDto;
}

/** Coerces an empty-string value to `undefined` ("empty string means no
 * filter" — one single rule, applied via one single function). Exported so
 * `LlmUsageScreen`'s own filter updates (chart-click handlers) share this
 * exact implementation instead of hand-rolling a second copy (code-review
 * finding — the two had previously drifted apart before being manually
 * re-aligned). */
export function withUpdatedFilter<K extends keyof UsageEntryFilterState>(
  filters: UsageEntryFilterState,
  key: K,
  value: string,
): UsageEntryFilterState {
  return { ...filters, [key]: value === "" ? undefined : (value as UsageEntryFilterState[K]) };
}

/** Exported for direct unit testing — also used by `LlmUsageScreen` to
 * decide whether "Clear filters" should be visible at all (Decision 7:
 * "visible whenever any filter is active"). */
export function isUsageEntryFilterActive(filters: UsageEntryFilterState): boolean {
  return filters.provider !== undefined || filters.model !== undefined || filters.callSite !== undefined || filters.status !== undefined;
}

const ERROR_TYPE_LABEL: Record<LlmUsageErrorTypeDto, string> = {
  timeout: "Timeout",
  rate_limited: "Rate limited",
  malformed_json: "Malformed JSON",
  provider_error: "Provider error",
};

// SortableHeader is imported from ConnectorsPanel.tsx (code-review finding:
// this file used to reproduce it verbatim since it wasn't exported there;
// exporting it there and reusing it here removes that duplication).

export interface UsageEntriesTableProps {
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  /** Already sorted by the caller (`compareUsageEntries` over the CURRENT
   * page — see file header). */
  entries: UsageLogEntryDto[];
  sortColumn: UsageEntrySortColumn;
  sortDirection: SortDirection;
  onSort: (column: UsageEntrySortColumn) => void;
  filters: UsageEntryFilterState;
  /** The SAME callback a chart bar/day click uses (Decision 7) — see file
   * header. */
  onFiltersChange: (filters: UsageEntryFilterState) => void;
  /** Distinct values present in the visible range — `LlmUsageScreen`
   * derives these from the same `groupBy=provider`/`model`/`call_site`
   * summary fetches the breakdown charts already use, not a separate
   * read. */
  providerOptions: string[];
  modelOptions: string[];
  callSiteOptions: string[];
  hasNextPage: boolean;
  onNextPage: () => void;
  /** The table's CURRENT active date range, exactly as sent to
   * `listLlmUsageEntries` (`UsageRangeOpts`'s ISO `from`/exclusive-`to`
   * convention — `LlmUsageScreen`'s own `toRangeIso`/`toExclusiveToIso`).
   * "Export CSV" (WP5) builds its request from this plus `filters` above —
   * the SAME two inputs the table's own fetch already uses, never a
   * separately-tracked copy (Decision 4: "CSV export inherits the table's
   * active range — no second, separately-configured cap"). */
  range: { from: string; to: string };
  /** Test-only seam for the export button's `triggerDownload` — see
   * `api/client.ts`'s `exportLlmUsageCsv`. Omitted in real usage. */
  exportDeps?: ExportLlmUsageCsvDeps;
}

/** One `Field`+`Select`+`SelectChevron` filter control (code-review finding:
 * the provider/model/callSite/status filters below used to hand-copy this
 * block four times, varying only the label/value/options/placeholder — a
 * future styling or a11y fix to the `Select`+`SelectChevron` wrapper had to
 * be applied identically in all four places). */
function FilterSelect({
  id,
  label,
  value,
  onChange,
  placeholder,
  options,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  options: readonly { value: string; label: string }[];
}) {
  const labelId = `${id}-label`;
  return (
    <Field>
      <FieldLabel id={labelId}>{label}</FieldLabel>
      <div className="relative inline-block">
        <Select aria-labelledby={labelId} value={value} onChange={(event) => onChange(event.target.value)}>
          <option value="">{placeholder}</option>
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
        <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
      </div>
    </Field>
  );
}

const STATUS_FILTER_OPTIONS = [
  { value: "success", label: "Success" },
  { value: "error", label: "Error" },
] as const;

export function UsageEntriesTable({
  loading,
  error,
  onRetry,
  entries,
  sortColumn,
  sortDirection,
  onSort,
  filters,
  onFiltersChange,
  providerOptions,
  modelOptions,
  callSiteOptions,
  hasNextPage,
  onNextPage,
  range,
  exportDeps,
}: UsageEntriesTableProps) {
  const filterActive = isUsageEntryFilterActive(filters);
  const [exportLoading, setExportLoading] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  async function handleExport(): Promise<void> {
    setExportLoading(true);
    setExportError(null);
    try {
      await exportLlmUsageCsv(
        {
          from: range.from,
          to: range.to,
          provider: filters.provider,
          model: filters.model,
          callSite: filters.callSite,
          status: filters.status,
        },
        exportDeps,
      );
    } catch (cause) {
      setExportError(describeApiError(cause));
    } finally {
      setExportLoading(false);
    }
  }

  function updateFilter<K extends keyof UsageEntryFilterState>(key: K, value: string): void {
    onFiltersChange(withUpdatedFilter(filters, key, value));
  }

  function handleProviderChange(value: string): void {
    updateFilter("provider", value);
  }

  function handleModelChange(value: string): void {
    updateFilter("model", value);
  }

  function handleCallSiteChange(value: string): void {
    updateFilter("callSite", value);
  }

  function handleStatusChange(value: string): void {
    updateFilter("status", value);
  }

  return (
    <Stack gap="md" aria-label="Usage entries">
      <Stack gap="xs" className="flex-row flex-wrap items-end" aria-label="Filters">
        <FilterSelect
          id="usage-filter-provider"
          label="Provider"
          value={filters.provider ?? ""}
          onChange={handleProviderChange}
          placeholder="All providers"
          options={providerOptions.map((provider) => ({ value: provider, label: provider }))}
        />
        <FilterSelect
          id="usage-filter-model"
          label="Model"
          value={filters.model ?? ""}
          onChange={handleModelChange}
          placeholder="All models"
          options={modelOptions.map((model) => ({ value: model, label: model }))}
        />
        <FilterSelect
          id="usage-filter-callsite"
          label="Call site"
          value={filters.callSite ?? ""}
          onChange={handleCallSiteChange}
          placeholder="All call sites"
          options={callSiteOptions.map((callSite) => ({ value: callSite, label: callSite }))}
        />
        <FilterSelect id="usage-filter-status" label="Status" value={filters.status ?? ""} onChange={handleStatusChange} placeholder="All statuses" options={STATUS_FILTER_OPTIONS} />
        {filterActive ? (
          <Button intent="secondary" onClick={() => onFiltersChange({})}>
            Clear filters
          </Button>
        ) : null}
      </Stack>

      <Stack gap="2xs" aria-label="Export CSV">
        <div>
          <Button intent="secondary" onClick={handleExport} disabled={exportLoading}>
            {exportLoading ? "Exporting…" : "Export CSV"}
          </Button>
        </div>
        <Text size="xs" tone="muted">
          Exports every row in the current filtered/date-ranged view, not just this page. If the download is missing its final total row, it was cut short — export again.
        </Text>
        {exportError ? (
          <Alert tone="danger" role="alert">
            <Text>Export CSV: unable to start — {exportError}</Text>
          </Alert>
        ) : null}
      </Stack>

      {loading ? (
        <Stack gap="xs" aria-label="Loading usage entries">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </Stack>
      ) : null}

      {error ? <AsyncErrorAlert label="Usage entries" error={error} onRetry={onRetry} /> : null}

      {!loading && !error && entries.length === 0 ? (
        <EmptyState>
          <EmptyStateTitle>{filterActive ? "No calls match the current filters" : "No calls in this range"}</EmptyStateTitle>
          <EmptyStateDescription>{filterActive ? "Try widening the filters or the date range." : "No LLM calls were recorded for this date range."}</EmptyStateDescription>
          {filterActive ? (
            <Button intent="secondary" onClick={() => onFiltersChange({})}>
              Clear filters
            </Button>
          ) : null}
        </EmptyState>
      ) : null}

      {!loading && !error && entries.length > 0 ? (
        <UsageEntriesResults
          entries={entries}
          sortColumn={sortColumn}
          sortDirection={sortDirection}
          onSort={onSort}
          hasNextPage={hasNextPage}
          onNextPage={onNextPage}
        />
      ) : null}
    </Stack>
  );
}

interface UsageEntriesResultsProps {
  entries: UsageLogEntryDto[];
  sortColumn: UsageEntrySortColumn;
  sortDirection: SortDirection;
  onSort: (column: UsageEntrySortColumn) => void;
  hasNextPage: boolean;
  onNextPage: () => void;
}

/** The populated table + pagination, split out of `UsageEntriesTable` so the
 * row-mapping and pagination-control branching don't add to the parent's
 * complexity. */
function UsageEntriesResults({ entries, sortColumn, sortDirection, onSort, hasNextPage, onNextPage }: UsageEntriesResultsProps) {
  return (
    <>
      <Table>
        <TableHead>
          <TableRow>
            <SortableHeader label="Timestamp" column="createdAt" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
            <SortableHeader label="Provider" column="provider" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
            <SortableHeader label="Model" column="model" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
            <SortableHeader label="Call site" column="callSite" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
            <SortableHeader label="Input tokens" column="inputTokens" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
            <SortableHeader label="Output tokens" column="outputTokens" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
            <SortableHeader label="Cost" column="costUsd" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
            <SortableHeader label="Latency" column="latencyMs" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
            <SortableHeader label="Status" column="status" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
          </TableRow>
        </TableHead>
        {entries.map((entry) => (
          <UsageEntryRow key={entry.id} entry={entry} />
        ))}
      </Table>

      <Pagination>
        <NextPageItem hasNextPage={hasNextPage} onNextPage={onNextPage} />
      </Pagination>
    </>
  );
}

function UsageEntryRow({ entry }: { entry: UsageLogEntryDto }) {
  const errorSuffix = entry.errorType ? ` · ${ERROR_TYPE_LABEL[entry.errorType] ?? entry.errorType}` : "";
  return (
    <TableRow data-testid={`usage-entry-row-${entry.id}`}>
      <TableCell>{formatDateTime(entry.createdAt)}</TableCell>
      <TableCell>{entry.provider}</TableCell>
      <TableCell>{entry.model}</TableCell>
      <TableCell>{entry.callSite}</TableCell>
      <TableCell>{formatCount(entry.inputTokens)}</TableCell>
      <TableCell>{formatCount(entry.outputTokens)}</TableCell>
      <TableCell>{formatUsd(entry.costUsd)}</TableCell>
      <TableCell>{formatCount(entry.latencyMs)} ms</TableCell>
      <TableCell>{entry.status === "error" ? <Badge tone="danger">{`Error${errorSuffix}`}</Badge> : <Badge tone="neutral">OK</Badge>}</TableCell>
    </TableRow>
  );
}

interface NextPageItemProps {
  hasNextPage: boolean;
  onNextPage: () => void;
}

function NextPageItem({ hasNextPage, onNextPage }: NextPageItemProps) {
  return (
    <PaginationItem
      role="button"
      aria-label="Next page"
      tabIndex={hasNextPage ? 0 : -1}
      aria-disabled={!hasNextPage}
      className={hasNextPage ? undefined : "opacity-40 pointer-events-none cursor-not-allowed"}
      onClick={() => {
        if (hasNextPage) {
          onNextPage();
        }
      }}
      onKeyDown={(event) => {
        if (hasNextPage && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onNextPage();
        }
      }}
    >
      Next
    </PaginationItem>
  );
}
