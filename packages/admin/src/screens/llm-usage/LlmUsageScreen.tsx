// `/admin/llm-usage` — docs/specs/spec-llm-usage-dashboard.md's Build Unit 3
// (Decision 6's first chart, Decision 5's error/spike signals),
// docs/plans/plan-llm-usage-dashboard.md WP3. Not yet wired into `AppShell`'s
// nav or `App.tsx`'s route registration — that's WP6.
//
// Two independent sections, mirroring `DashboardScreen.tsx`'s own two-family
// `load*`/`Skeleton`/`Alert`+Retry/`Stat` pattern exactly, never combined
// into one request so a failure in one never blocks the other:
//   - "Cost & volume": total cost, input+output tokens, call count
//     (`GET /llm-usage/total-cost`).
//   - "Usage over time": the day-grouped time-series chart, the error-count
//     stat, and the spike flags (`GET /llm-usage/summary?groupBy=day`) —
//     Decision 5's error/spike signals are BOTH derived from this same
//     fetch (needs-attention.ts's own header comment), so
//     `computeErrorCount`/`computeSpikeFlags` are called inside this
//     section's own try/catch: a synchronous throw from either (new,
//     PRD-flagged-unvalidated logic) renders the identical `Alert`+Retry
//     treatment as a fetch failure, never a blank/crashed section
//     (plan-review's observability finding, Assumption A2).
//
// The date-range picker (Decision 4) defaults to the last 7 days and is
// hard-capped client-side at a 90-day span via `clampDateRange` below — the
// picker's own `min`/`max` attributes additionally prevent selecting an
// out-of-range date in browsers that support them, matching UX & Design →
// Flows' "the picker itself prevents selecting a wider range" requirement.
// The summary section additionally issues a SECOND, independent fetch for
// the 7 trailing days before the visible range, purely for the spike
// baseline (Assumption A2) — `needs-attention.ts` trims them back out
// before anything is rendered. This is a separate request rather than one
// extended-range request because the visible range alone can already sit at
// the picker's own 90-day maximum; appending 7 more days to a single
// request would exceed the server's 90-day cap and get rejected with a 400
// (code-review finding — see `loadSummary` below).
//
// WP4 (docs/plans/plan-llm-usage-dashboard.md, Decisions 6-7) adds three
// more independent sections following the exact same load*/Skeleton/
// Alert+Retry shape: the call-site breakdown chart, the provider/model
// breakdown chart, and the drill-down `UsageEntriesTable`. Every chart's
// click handler (`handleDayClick`/`handleCallSiteClick`/
// `handleProviderClick`/`handleModelClick`) funnels through the SAME state
// setter (`setRange`/`setFilters`) the date picker/table's own manual
// controls use — Decision 7's "chart click == manual control, same code
// path," never a separate one.
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";

import type { GetLlmTotalCostResponse, UsageLogEntryDto, UsageSummaryRowDto } from "@knowhow/accounts/http-contract";
import { EmptyState, EmptyStateDescription, EmptyStateTitle, Field, FieldHint, FieldLabel, Heading, Input, Row, Skeleton, Stack, Stat, StatLabel, StatValue } from "@knowhow/ui";

import { getLlmTotalCost, getLlmUsageSummary, listLlmUsageEntries, type ApiClientDeps } from "../../api/client.js";
import { addDays, dayKeyToMs, MS_PER_DAY, msToDayKey } from "../../lib/day-key.js";
import { formatUsd } from "../../lib/format-currency.js";
import { formatCount } from "../../lib/format-number.js";
import { useAsyncSection, type AsyncSection } from "../../lib/use-async-section.js";
import { AsyncErrorAlert } from "./AsyncErrorAlert.js";
import { CallSiteBreakdownChart } from "./CallSiteBreakdownChart.js";
import { computeErrorCount, computeSpikeFlags, TRAILING_WINDOW_DAYS, type SpikeFlag } from "./needs-attention.js";
import { ProviderModelBreakdownChart } from "./ProviderModelBreakdownChart.js";
import { TimeSeriesChart } from "./TimeSeriesChart.js";
import {
  compareUsageEntries,
  UsageEntriesTable,
  withUpdatedFilter,
  type UsageEntryFilterState,
  type UsageEntrySortColumn,
  type SortDirection as EntrySortDirection,
} from "./UsageEntriesTable.js";

/** `GET /llm-usage/entries`'s own page-size cap (Assumption A9's server-side
 * `limit > 50` rejection) — the same ≤50-row page the drill-down table's
 * cursor pagination is bounded by (Decision 7). */
const ENTRIES_PAGE_SIZE = 50;

const DEFAULT_RANGE_DAYS = 7;
/** Decision 4's hard cap is a 90-calendar-day SPAN. Expressed here as the
 * maximum difference (in days) between the picker's inclusive `from`/`to`
 * day-keys — one less than 90, since a 90-day span covers 90 inclusive
 * calendar days (e.g. `from`/`to` both "today" is a 1-day span, difference
 * 0). Mirrors `llm-usage-handlers.ts`'s own `MAX_RANGE_MS` check exactly
 * once the picker's inclusive `to` is converted to the API's exclusive
 * upper bound (`toExclusiveIso` below adds one day). */
const MAX_PICKER_SPAN_DAYS = 89;

function todayDayKey(): string {
  return msToDayKey(Date.now());
}

/** `dayKey` (`YYYY-MM-DD`, picker-inclusive) -> the ISO instant
 * `UsageRangeOpts.from`/the day's own start. */
function toRangeIso(dayKey: string): string {
  return `${dayKey}T00:00:00.000Z`;
}

/** The picker's inclusive `to` day -> `UsageRangeOpts.to`'s EXCLUSIVE upper
 * bound (the start of the day after). */
function toExclusiveToIso(dayKey: string): string {
  return toRangeIso(addDays(dayKey, 1));
}

export interface DateRange {
  /** `YYYY-MM-DD`, inclusive. */
  from: string;
  /** `YYYY-MM-DD`, inclusive. */
  to: string;
}

function defaultDateRange(): DateRange {
  const to = todayDayKey();
  return { from: addDays(to, -(DEFAULT_RANGE_DAYS - 1)), to };
}

/** Decision 4's client-side 90-day cap, applied relative to whichever end
 * the user just changed (UX & Design → Flows: "disabled dates beyond the
 * cap from whichever end was picked first") — never silently allows an
 * out-of-range selection to sit uncorrected. Also clamps `to` to never
 * exceed today (a future date is never a valid upper bound) and keeps
 * `from <= to` always true. Pure and exported for direct unit testing
 * (rule-testing rule 1). */
export function clampDateRange(range: DateRange, changed: "from" | "to"): DateRange {
  const todayMs = dayKeyToMs(todayDayKey());
  let fromMs = dayKeyToMs(range.from);
  let toMs = dayKeyToMs(range.to);

  // The order-clamp and span-clamp math genuinely differs per anchor (the
  // end the user just changed is the one that must never move to satisfy
  // the other) — but both branches used to ALSO carry their own copy of
  // "clamp `toMs` to today" (one active, one silently redundant because
  // `changed === "to"` already clamped `toMs` first), which is real
  // duplication with no anchor-dependent reason to differ (code-review
  // finding — recurring across review passes). Pulled out below as ONE
  // shared final step instead.
  if (changed === "from") {
    fromMs = Math.min(fromMs, todayMs);
    toMs = Math.max(toMs, fromMs);
    if (toMs - fromMs > MAX_PICKER_SPAN_DAYS * MS_PER_DAY) {
      toMs = fromMs + MAX_PICKER_SPAN_DAYS * MS_PER_DAY;
    }
  } else {
    toMs = Math.min(toMs, todayMs);
    fromMs = Math.min(fromMs, toMs);
    if (toMs - fromMs > MAX_PICKER_SPAN_DAYS * MS_PER_DAY) {
      fromMs = toMs - MAX_PICKER_SPAN_DAYS * MS_PER_DAY;
    }
  }

  // A no-op when `changed === "to"` (`toMs` was already clamped above,
  // before `fromMs` was ever derived from it) but load-bearing when
  // `changed === "from"`, since deriving `toMs` from `fromMs +
  // MAX_PICKER_SPAN_DAYS` can push it past today.
  toMs = Math.min(toMs, todayMs);

  return { from: msToDayKey(fromMs), to: msToDayKey(toMs) };
}

export interface LlmUsageScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

/** "Cost & volume" + "Usage over time" — extracted out of `LlmUsageScreen`'s
 * render body (SonarQube S3776 cognitive-complexity finding); a pure
 * presentational split of the exact same loading/empty/error branching, no
 * behavior change. */
function CostVolumeSection({
  bothLoaded,
  isZeroUsage,
  totalCostSection,
  summarySection,
  totalCost,
  errorCount,
  summaryRows,
  spikeFlags,
  onDayClick,
}: {
  bothLoaded: boolean;
  isZeroUsage: boolean;
  totalCostSection: AsyncSection<[]>;
  summarySection: AsyncSection<[]>;
  totalCost: GetLlmTotalCostResponse | null;
  errorCount: number;
  summaryRows: UsageSummaryRowDto[] | null;
  spikeFlags: SpikeFlag[];
  onDayClick: (day: string) => void;
}): ReactNode {
  if (!bothLoaded) {
    return (
      <Stack gap="xs" aria-label="Loading cost and volume">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-64 w-full" />
      </Stack>
    );
  }

  if (isZeroUsage) {
    // Both KPI/summary fetches succeeded with zero calls in range — swap
    // ONLY this section for the EmptyState.
    return (
      <EmptyState>
        <EmptyStateTitle>No LLM usage recorded</EmptyStateTitle>
        <EmptyStateDescription>No LLM usage recorded in this range.</EmptyStateDescription>
      </EmptyState>
    );
  }

  return (
    <>
      <Row gap="lg" align="start" aria-label="Cost and volume">
        {totalCostSection.error ? (
          <AsyncErrorAlert label="Cost & volume" error={totalCostSection.error} onRetry={() => { void totalCostSection.run(); }} />
        ) : (
          <>
            <Stat>
              <StatLabel>Total cost</StatLabel>
              <StatValue>{formatUsd(totalCost?.totalCostUsd ?? null)}</StatValue>
            </Stat>
            <Stat>
              <StatLabel>Tokens (in + out)</StatLabel>
              <StatValue>{formatCount((totalCost?.totalInputTokens ?? 0) + (totalCost?.totalOutputTokens ?? 0))}</StatValue>
            </Stat>
            <Stat>
              <StatLabel>Total calls</StatLabel>
              <StatValue>{formatCount(totalCost?.callCount ?? 0)}</StatValue>
            </Stat>
          </>
        )}
      </Row>

      {summarySection.error ? (
        <AsyncErrorAlert label="Usage over time" error={summarySection.error} onRetry={() => { void summarySection.run(); }} />
      ) : (
        <Stack gap="md">
          <Stat>
            <StatLabel>Errors</StatLabel>
            <StatValue>{formatCount(errorCount)}</StatValue>
          </Stat>
          <TimeSeriesChart rows={summaryRows ?? []} spikeFlags={spikeFlags} onDayClick={onDayClick} />
        </Stack>
      )}
    </>
  );
}

/** "By call site" chart — extracted out of `LlmUsageScreen`'s render body
 * (SonarQube S3776 cognitive-complexity finding); a pure presentational
 * split of the same loading/error/success branching, no behavior change. */
function CallSiteChartSection({
  section,
  rows,
  onCallSiteClick,
}: {
  section: AsyncSection<[]>;
  rows: UsageSummaryRowDto[] | null;
  onCallSiteClick: (callSite: string) => void;
}): ReactNode {
  if (section.loading) {
    return <Skeleton className="h-32 w-full" />;
  }
  if (section.error) {
    return <AsyncErrorAlert label="By call site" error={section.error} onRetry={() => { void section.run(); }} />;
  }
  return <CallSiteBreakdownChart rows={rows ?? []} onCallSiteClick={onCallSiteClick} />;
}

/** "By provider / model" chart — extracted out of `LlmUsageScreen`'s render
 * body (SonarQube S3776 cognitive-complexity finding); a pure presentational
 * split of the same loading/error/success branching, no behavior change. */
function ProviderModelChartSection({
  section,
  providerRows,
  modelRows,
  onProviderClick,
  onModelClick,
}: {
  section: AsyncSection<[]>;
  providerRows: UsageSummaryRowDto[] | null;
  modelRows: UsageSummaryRowDto[] | null;
  onProviderClick: (provider: string) => void;
  onModelClick: (model: string) => void;
}): ReactNode {
  if (section.loading) {
    return <Skeleton className="h-64 w-full" />;
  }
  if (section.error) {
    return <AsyncErrorAlert label="By provider / model" error={section.error} onRetry={() => { void section.run(); }} />;
  }
  return (
    <ProviderModelBreakdownChart providerRows={providerRows ?? []} modelRows={modelRows ?? []} onProviderClick={onProviderClick} onModelClick={onModelClick} />
  );
}

export function LlmUsageScreen({ apiDeps = {} }: LlmUsageScreenProps) {
  const [range, setRange] = useState<DateRange>(() => defaultDateRange());
  // Derived once per render (code-review finding — five of the six sections
  // below each independently recomputed `toRangeIso(range.from)`/
  // `toExclusiveToIso(range.to)` from the same `range` state).
  const rangeFromIso = toRangeIso(range.from);
  const rangeToExclusiveIso = toExclusiveToIso(range.to);

  const [totalCost, setTotalCost] = useState<GetLlmTotalCostResponse | null>(null);
  const [summaryRows, setSummaryRows] = useState<UsageSummaryRowDto[] | null>(null);
  const [spikeFlags, setSpikeFlags] = useState<SpikeFlag[]>([]);
  // Derived, not its own useState (code-review finding) — `errorCount` is a
  // pure sum over `summaryRows` (Decision 5a); keeping it as separate state
  // set in lockstep inside `summarySection`'s `onSuccess` risked a future
  // change to that callback (or a manual `setSummaryRows` call) desyncing
  // the two with no compiler signal.
  const errorCount = useMemo(() => computeErrorCount(summaryRows ?? []), [summaryRows]);

  // --- WP4's own state — Decision 6's remaining two charts (call-site,
  // provider/model) and Decision 7's drill-down table. Each section fetches
  // independently, mirroring the KPI/time-series split above: a failure in
  // one never blocks the others (UX & Design → Flows). ---
  const [callSiteRows, setCallSiteRows] = useState<UsageSummaryRowDto[] | null>(null);
  const [providerRows, setProviderRows] = useState<UsageSummaryRowDto[] | null>(null);
  const [modelRows, setModelRows] = useState<UsageSummaryRowDto[] | null>(null);

  const [filters, setFilters] = useState<UsageEntryFilterState>({});
  const [entries, setEntries] = useState<UsageLogEntryDto[]>([]);
  const [entriesNextCursor, setEntriesNextCursor] = useState<string | null>(null);
  const [entrySortColumn, setEntrySortColumn] = useState<UsageEntrySortColumn>("createdAt");
  const [entrySortDirection, setEntrySortDirection] = useState<EntrySortDirection>("descending");

  // Each independent section's request-guard/loading/error skeleton is
  // `useAsyncSection` (code-review finding — these five were near-identical
  // hand-rolled copies); only what each does with a successful fetch (which
  // setters to call) still lives here.
  const totalCostSection = useAsyncSection(
    () => getLlmTotalCost({ from: rangeFromIso, to: rangeToExclusiveIso }, apiDeps),
    setTotalCost,
    [range.from, range.to],
  );

  // TWO independent requests, not one extended-range request — the visible
  // range alone can already be as wide as the picker's own 90-day maximum
  // (Decision 4, `clampDateRange`'s `MAX_PICKER_SPAN_DAYS`), so adding the
  // 7-day trailing baseline on top of it would exceed the server's
  // `enforce90DayCap: true` limit and get rejected with a 400 (code-review
  // finding). The baseline window is always exactly 7 days regardless of how
  // wide the visible range is, so it — and the visible-range request — each
  // independently stay within the cap. Both Decision 5 signals are derived
  // from data already fetched for this same chart, inside `useAsyncSection`'s
  // own try/catch (via this fetcher), so a bug in this new/unvalidated
  // formula renders Alert+Retry instead of crashing (Assumption A2).
  const summarySection = useAsyncSection(
    async () => {
      const fromIso = rangeFromIso;
      const toIso = rangeToExclusiveIso;
      const baselineFromIso = toRangeIso(addDays(range.from, -TRAILING_WINDOW_DAYS));

      const [visibleResponse, baselineResponse] = await Promise.all([
        getLlmUsageSummary({ from: fromIso, to: toIso, groupBy: "day" }, apiDeps),
        getLlmUsageSummary({ from: baselineFromIso, to: fromIso, groupBy: "day" }, apiDeps),
      ]);
      const combinedRows = [...baselineResponse.summary, ...visibleResponse.summary];

      // `visibleResponse.summary` is already exactly the [fromIso, toIso)
      // range the server returned (its own WHERE clause enforces this), so
      // it's used directly here instead of re-deriving the same rows by
      // trimming the combined set client-side (code-review finding).
      // `computeSpikeFlags` below gets the full `combinedRows` instead,
      // since it needs the extra trailing baseline days.
      const visibleRows = visibleResponse.summary;
      return {
        visibleRows,
        flags: computeSpikeFlags(combinedRows, fromIso, toIso),
      };
    },
    ({ visibleRows, flags }) => {
      setSummaryRows(visibleRows);
      setSpikeFlags(flags);
    },
    [range.from, range.to],
  );

  // WP4's own section: call-site breakdown (Decision 6) — reuses
  // `getLlmUsageSummary` (already added in WP3), grouped by `call_site`
  // instead of `day`.
  const callSiteSection = useAsyncSection(
    async () => {
      const response = await getLlmUsageSummary({ from: rangeFromIso, to: rangeToExclusiveIso, groupBy: "call_site" }, apiDeps);
      return response.summary;
    },
    setCallSiteRows,
    [range.from, range.to],
  );

  // Provider/model breakdown (Decision 6) — TWO `getLlmUsageSummary` calls
  // (`groupBy: "provider"`/`"model"`), treated as one section (one
  // Skeleton/Alert+Retry) since both feed the one `ProviderModelBreakdownChart`
  // (see that file's own header comment for why a single combined `groupBy`
  // isn't available). Also the source of the table's provider/model filter
  // `Select` option lists — no separate read for those (Decision 5's "no
  // separate read path" principle, applied here too).
  const providerModelSection = useAsyncSection(
    async () => {
      const [providerResponse, modelResponse] = await Promise.all([
        getLlmUsageSummary({ from: rangeFromIso, to: rangeToExclusiveIso, groupBy: "provider" }, apiDeps),
        getLlmUsageSummary({ from: rangeFromIso, to: rangeToExclusiveIso, groupBy: "model" }, apiDeps),
      ]);
      return { providerRows: providerResponse.summary, modelRows: modelResponse.summary };
    },
    ({ providerRows: nextProviderRows, modelRows: nextModelRows }) => {
      setProviderRows(nextProviderRows);
      setModelRows(nextModelRows);
    },
    [range.from, range.to],
  );

  // Drill-down table (Decision 7) — `cursor` is a parameter, not state:
  // pagination (`handleNextPage` below) calls this directly with
  // `entriesNextCursor`, deliberately NOT looping back through the
  // range/filter-keyed effect below (a "Next" click must not itself reset
  // back to the first page).
  const entriesSection = useAsyncSection(
    (cursor?: string) =>
      listLlmUsageEntries(
        {
          from: rangeFromIso,
          to: rangeToExclusiveIso,
          provider: filters.provider,
          model: filters.model,
          callSite: filters.callSite,
          status: filters.status,
          cursor,
          limit: ENTRIES_PAGE_SIZE,
        },
        apiDeps,
      ),
    (response) => {
      setEntries(response.entries);
      setEntriesNextCursor(response.nextCursor);
    },
    [range.from, range.to, filters.provider, filters.model, filters.callSite, filters.status],
  );

  // `entriesNextCursor` must never survive a range/filter change past the
  // render that changed it — the reset `useEffect` below (which actually
  // re-fetches page 1) only runs AFTER this render commits, so relying on
  // it alone leaves a window where a stale cursor from the OLD range/filter
  // set is still non-null while `entriesSection.run` has already been
  // recreated for the NEW range/filters. A "Next" click landing in that
  // window would call the NEW fetcher with the OLD cursor — a keyset seek
  // position computed under a different WHERE clause, silently skipping or
  // duplicating rows server-side (code-review finding). Clearing it here,
  // synchronously during render (React's own documented pattern for
  // "adjusting state when a prop changes" — https://react.dev/learn/you-
  // might-not-need-an-effect), closes that window entirely: by the time
  // this render commits, `hasNextPage` is already `false`.
  //
  // Keyed off `entriesSection.run`'s own identity — the SAME value the
  // reset `useEffect` below is keyed off — rather than a second,
  // independently-maintained copy of the range/filter dependency list
  // (code-review finding: two separate deps lists watching the same thing
  // could drift if one is edited without the other, silently reopening the
  // stale-cursor race this comment describes). `useAsyncSection`'s own
  // `run` is already memoized on exactly `[range.from, range.to,
  // filters.provider, filters.model, filters.callSite, filters.status]`
  // (see `entriesSection`'s definition above), so its identity changing IS
  // the range/filter-changed signal.
  const lastEntriesRunRef = useRef(entriesSection.run);
  if (lastEntriesRunRef.current !== entriesSection.run) {
    lastEntriesRunRef.current = entriesSection.run;
    if (entriesNextCursor !== null) {
      setEntriesNextCursor(null);
    }
  }

  useEffect(() => {
    totalCostSection.run();
    summarySection.run();
    callSiteSection.run();
    providerModelSection.run();
  }, [totalCostSection.run, summarySection.run, callSiteSection.run, providerModelSection.run]);

  // A change to the range OR any filter resets pagination back to the first
  // page (`cursor` omitted) — the same "new query, first page" convention
  // `ConflictsScreen`'s own filter/date handling already establishes.
  useEffect(() => {
    void entriesSection.run(undefined);
  }, [entriesSection.run]);

  const sortedEntries = useMemo(() => [...entries].sort((a, b) => compareUsageEntries(a, b, entrySortColumn, entrySortDirection)), [entries, entrySortColumn, entrySortDirection]);

  const providerOptions = useMemo(() => (providerRows ?? []).map((row) => row.groupKey), [providerRows]);
  const modelOptions = useMemo(() => (modelRows ?? []).map((row) => row.groupKey), [modelRows]);
  const callSiteOptions = useMemo(() => (callSiteRows ?? []).map((row) => row.groupKey), [callSiteRows]);

  function handleEntrySort(column: UsageEntrySortColumn): void {
    if (column === entrySortColumn) {
      setEntrySortDirection((current) => (current === "ascending" ? "descending" : "ascending"));
      return;
    }
    setEntrySortColumn(column);
    setEntrySortDirection("ascending");
  }

  function handleNextEntriesPage(): void {
    if (entriesNextCursor === null) {
      return;
    }
    entriesSection.run(entriesNextCursor);
  }

  // Decision 7: a chart click is equivalent to setting the table's `Select`
  // controls manually — every handler below (and `UsageEntriesTable`'s own
  // `Select onChange`s) funnels through this SAME `setFilters` call, never
  // a separate code path.
  function handleFiltersChange(next: UsageEntryFilterState): void {
    setFilters(next);
  }

  // Shares `UsageEntriesTable`'s own `withUpdatedFilter` (code-review
  // finding — the two had independently hand-rolled the identical
  // empty-string-to-undefined coercion and drifted apart) — a no-op for
  // today's chart-click callers (callSite/provider/model values from data
  // rows are never ""), but keeps "empty string means no filter" one single
  // rule, implemented once, instead of two.
  function updateFilter<K extends keyof UsageEntryFilterState>(key: K, value: string): void {
    setFilters((current) => withUpdatedFilter(current, key, value));
  }

  function handleCallSiteClick(callSite: string): void {
    updateFilter("callSite", callSite);
  }

  function handleProviderClick(provider: string): void {
    updateFilter("provider", provider);
  }

  function handleModelClick(model: string): void {
    updateFilter("model", model);
  }

  // Decision 6: a spike-flagged (or any) day is clickable, filtering the
  // drill-down table to that day — reusing `setRange` directly, the SAME
  // state setter the date-range picker's own `handleFromChange`/
  // `handleToChange` call (Decision 7's "same code path as ... date-click"),
  // rather than inventing a separate table-only date filter.
  // Every range-changing action clears `filters` (code-review finding): the
  // filter `Select` option lists (`providerOptions`/`modelOptions`/
  // `callSiteOptions`) are recomputed from the NEW range's rows once it
  // reloads, but `filters` itself was previously untouched by a range
  // change — leaving a stale `filters.provider`/etc. selected against an
  // option list that may no longer contain it (a controlled `<Select>`
  // whose `value` matches no `<option>`), and silently applying a filter
  // dimension left over from a different range/chart click.
  //
  // Every range-changing entry point below calls this ONE helper (code-
  // review finding — the `setRange`+`setFilters({})` pairing above used to
  // be hand-copied at each of the three call sites, risking a future range-
  // changing action forgetting the `setFilters({})` half). Takes a plain
  // `DateRange`, not React's usual value-or-updater `setState` shape (code-
  // review finding — every call site below is a plain, non-memoized event
  // handler recreated fresh each render, so it already closes over the
  // latest `range`; the updater-function form was unused API surface).
  function applyRange(next: DateRange): void {
    setRange(next);
    setFilters({});
  }

  function handleDayClick(day: string): void {
    applyRange({ from: day, to: day });
  }

  function handleFromChange(event: ChangeEvent<HTMLInputElement>): void {
    const value = event.target.value;
    if (value === "") {
      return;
    }
    applyRange(clampDateRange({ from: value, to: range.to }, "from"));
  }

  function handleToChange(event: ChangeEvent<HTMLInputElement>): void {
    const value = event.target.value;
    if (value === "") {
      return;
    }
    applyRange(clampDateRange({ from: range.from, to: value }, "to"));
  }

  const today = todayDayKey();
  const fromInputMin = msToDayKey(dayKeyToMs(range.to) - MAX_PICKER_SPAN_DAYS * MS_PER_DAY);
  const toInputMaxMs = Math.min(dayKeyToMs(range.from) + MAX_PICKER_SPAN_DAYS * MS_PER_DAY, dayKeyToMs(today));

  const bothLoaded = !totalCostSection.loading && !summarySection.loading;
  const bothSucceeded = bothLoaded && totalCostSection.error === null && summarySection.error === null;
  const isZeroUsage = bothSucceeded && totalCost?.callCount === 0;

  const costVolumeSection = (
    <CostVolumeSection
      bothLoaded={bothLoaded}
      isZeroUsage={isZeroUsage}
      totalCostSection={totalCostSection}
      summarySection={summarySection}
      totalCost={totalCost}
      errorCount={errorCount}
      summaryRows={summaryRows}
      spikeFlags={spikeFlags}
      onDayClick={handleDayClick}
    />
  );

  const callSiteChartSection = (
    <CallSiteChartSection section={callSiteSection} rows={callSiteRows} onCallSiteClick={handleCallSiteClick} />
  );

  const providerModelChartSection = (
    <ProviderModelChartSection
      section={providerModelSection}
      providerRows={providerRows}
      modelRows={modelRows}
      onProviderClick={handleProviderClick}
      onModelClick={handleModelClick}
    />
  );

  return (
    <Stack gap="lg" className="max-w-6xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        LLM Usage
      </Heading>

      <Row gap="md" align="end" aria-label="Date range">
        <Field>
          <FieldLabel id="llm-usage-from-label">From</FieldLabel>
          <Input
            type="date"
            aria-labelledby="llm-usage-from-label"
            value={range.from}
            min={fromInputMin}
            max={range.to}
            onChange={handleFromChange}
          />
        </Field>
        <Field>
          <FieldLabel id="llm-usage-to-label">To</FieldLabel>
          <Input
            type="date"
            aria-labelledby="llm-usage-to-label"
            value={range.to}
            min={range.from}
            max={msToDayKey(toInputMaxMs)}
            onChange={handleToChange}
          />
        </Field>
        <FieldHint>Up to 90 days</FieldHint>
      </Row>

      <Stack gap="lg">
        {/* The KPI/time-series section's own loading/empty/error states are
            scoped to itself — the call-site/provider-model/entries sections
            below are siblings, not nested inside this conditional, so a
            retry of just this section (or any of theirs) never unmounts the
            others (code-review finding: `bothLoaded` previously gated the
            entire lower `<Stack>`, including the three fully independent
            sections below, so retrying this section alone unmounted all of
            them mid-flight, contradicting this file's own documented design
            intent that "a failure in one never blocks the others"). */}
        {costVolumeSection}

        <Stack gap="xs" aria-label="Cost by call site">
          <Heading size="lg" as="h2">
            By call site
          </Heading>
          {callSiteChartSection}
        </Stack>

        <Stack gap="xs" aria-label="Cost by provider and model">
          <Heading size="lg" as="h2">
            By provider / model
          </Heading>
          {providerModelChartSection}
        </Stack>

        <Stack gap="xs">
          <Heading size="lg" as="h2">
            Usage entries
          </Heading>
          <UsageEntriesTable
            loading={entriesSection.loading}
            error={entriesSection.error}
            onRetry={() => { void entriesSection.run(undefined); }}
            entries={sortedEntries}
            sortColumn={entrySortColumn}
            sortDirection={entrySortDirection}
            onSort={handleEntrySort}
            filters={filters}
            onFiltersChange={handleFiltersChange}
            providerOptions={providerOptions}
            modelOptions={modelOptions}
            callSiteOptions={callSiteOptions}
            hasNextPage={entriesNextCursor !== null}
            onNextPage={handleNextEntriesPage}
            range={{ from: rangeFromIso, to: rangeToExclusiveIso }}
          />
        </Stack>
      </Stack>
    </Stack>
  );
}
