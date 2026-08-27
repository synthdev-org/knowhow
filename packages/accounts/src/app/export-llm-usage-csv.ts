// accounts/app's thin authorize-then-delegate wrapper around accounts/app's
// OWN `ListLlmUsageEntries` (docs/specs/spec-llm-usage-dashboard.md Decision
// 1/2/3), paginated internally and formatted as CSV (docs/plans/plan-llm-
// usage-dashboard.md WP2). Unlike the other three wrappers, this one never
// materializes the full result set in memory: `execute` is an async
// generator that cursor-follows `ListLlmUsageEntries` page by page and
// `yield`s one plain string chunk at a time (the header, then each page's
// rows, then — only once the cursor is fully exhausted — the footer row)
// for `accounts/adapters/http/llm-usage-handlers.ts`'s
// `handleExportLlmUsageCsv` to `res.write()` (Assumption A4). This class
// does no I/O of its own — it returns plain data (strings), never touches
// `res`/`req` — the handler is the only place framework/HTTP types live
// (architecture rule 4).
//
// Routes through `ListLlmUsageEntries` (code-review finding) rather than
// calling `llm-usage/app`'s `ListUsageEntries` port directly — this used to
// bypass accounts/app's own authorized wrapper and call the raw port a
// second, independent way, so a future accounts-specific addition to
// `ListLlmUsageEntries.execute` (auditing, tenant-specific gating) would
// have silently not applied to the export path. The top-level `assertCan`
// call below stays even though `ListLlmUsageEntries.execute` now performs
// the identical check on every page fetch too — it's what keeps the
// existing "fails before any byte is written" property: this generator
// must throw on its very first `.next()` if unauthorized, before
// `formatCsvHeader()` is even yielded, matching `handleExportLlmUsageCsv`'s
// own pre-`writeHead` CASL pre-check.
//
// `formatCsvHeader`/`formatCsvRow`/`formatCsvFooter` are exported as pure
// functions so CSV formatting (header shape, RFC 4180 field escaping,
// footer-only-on-completion) is unit-testable independent of the streaming
// mechanics (plan WP2 "Tests").

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

import type { UsageEntryFilters, UsageLogEntry } from "@knowhow/llm-usage";
import { MAX_USAGE_ENTRIES_LIMIT } from "@knowhow/llm-usage";

import type { ListLlmUsageEntries } from "./list-llm-usage-entries.js";

export interface ExportLlmUsageCsvDeps {
  listLlmUsageEntries: Pick<ListLlmUsageEntries, "execute">;
}

export interface ExportLlmUsageCsvInput {
  actingRole: Role;
  tenantId: string;
  from: string;
  to: string;
  filters?: UsageEntryFilters;
}

const CSV_HEADER_FIELDS = ["timestamp", "provider", "model", "callSite", "inputTokens", "outputTokens", "costUsd", "latencyMs", "status", "errorType"] as const;

/** Characters that Excel/Sheets/LibreOffice treat as a formula/DDE trigger
 * when they lead a CSV cell (OWASP CSV Injection guidance). `provider`/
 * `model` are `TEXT NOT NULL` columns (packages/llm-usage/src/adapters/
 * postgres/migrations/0001_create_llm_usage_log.sql) driven by operator/
 * self-host `LLM_PROVIDER_*` configuration, not a closed enum — Assumption
 * A6's original claim that every string field here is fixed/enum-like was
 * incorrect for these two fields (code-review finding), so a
 * spreadsheet-formula-injection guard is required. */
const FORMULA_TRIGGER_CHARS = new Set(["=", "+", "-", "@", "\t", "\r"]);

/** A field consisting only of an optional leading `-` and digits/decimal
 * point (e.g. `formatCostUsd`'s output for a negative cost, such as a
 * provider credit/refund) is unambiguously a plain number, never a formula
 * — so it's exempt from the leading-`-` formula-trigger check below (code-
 * review finding: without this, `escapeCsvField("-0.5")` quote-prefixed
 * every negative cost into text, breaking numeric import/SUM() for those
 * rows). */
const SAFE_NUMERIC_FIELD = /^-?\d+(\.\d+)?$/;

/** RFC 4180 field escaping plus a formula-injection guard: a leading
 * formula-trigger character is neutralized by prefixing the cell with a
 * single quote, the standard mitigation spreadsheet applications treat as
 * "force text" rather than "evaluate as formula". Applied uniformly (not
 * only to `provider`/`model`) as defense in depth. */
function escapeCsvField(value: string): string {
  const neutralized =
    FORMULA_TRIGGER_CHARS.has(value[0] ?? "") && !SAFE_NUMERIC_FIELD.test(value) ? `'${value}` : value;
  if (/["\n\r,]/.test(neutralized)) {
    return `"${neutralized.replaceAll('"', '""')}"`;
  }
  return neutralized;
}

export function formatCsvHeader(): string {
  return CSV_HEADER_FIELDS.join(",") + "\n";
}

/** `String(number)` switches to scientific notation below 1e-6 (e.g.
 * `String(0.0000004) === "4e-7"`), which many CSV/spreadsheet import
 * wizards won't parse back as numeric — a plausible per-call cost fraction
 * for cheap models. Formats as plain decimal instead, at fixed 10-digit
 * precision with trailing zeros trimmed, so small costs round-trip as
 * ordinary decimal text (code-review finding). A tiny negative value (e.g.
 * a provider credit smaller than 5e-11) strips to the literal string "-0"
 * — not reachable today given `cost_usd`'s `NUMERIC(12,6)` column (the
 * smallest nonzero magnitude the DB can actually store is 1e-6, which
 * doesn't strip this far), but cheap to guard against directly rather than
 * rely on that precision ceiling never changing (code-review finding,
 * recurring across review passes). */
// Exported for direct unit testing (rule-testing rule 1).
export function formatCostUsd(value: number): string {
  if (Number.isInteger(value)) {
    return String(value);
  }
  // Bounded to {1,10} rather than the unbounded `0+` this used to be
  // (typescript:S8786 — an unanchored unbounded quantifier before `$`
  // causes super-linear backtracking on a mismatch). `toFixed(10)` always
  // emits exactly 10 digits after the decimal point, so 10 trailing zeros
  // is the real maximum a match could ever need to consume; the bound
  // makes the worst-case work per position constant instead of open-ended.
  const formatted = value.toFixed(10).replace(/0{1,10}$/, "").replace(/\.$/, "");
  return formatted === "-0" ? "0" : formatted;
}

export function formatCsvRow(entry: UsageLogEntry): string {
  const fields = [
    entry.createdAt,
    entry.provider,
    entry.model,
    entry.callSite,
    String(entry.inputTokens),
    String(entry.outputTokens),
    entry.costUsd === null ? "" : formatCostUsd(entry.costUsd),
    String(entry.latencyMs),
    entry.status,
    entry.errorType ?? "",
  ];
  return fields.map(escapeCsvField).join(",") + "\n";
}

/**
 * Written ONLY after `ListUsageEntries`'s cursor has been fully exhausted
 * (Reliability NFR — "a partial download (no footer row present) is the
 * user-visible signal of a failed export"). A `#`-prefixed comment line so
 * it is visibly distinct from a data row when opened in a spreadsheet
 * application, carrying the total row count exported for a quick sanity
 * check.
 */
export function formatCsvFooter(totalRows: number): string {
  return `# export complete,rows=${totalRows}\n`;
}

export class ExportLlmUsageCsv {
  constructor(private readonly deps: ExportLlmUsageCsvDeps) {}

  async *execute(input: ExportLlmUsageCsvInput): AsyncGenerator<string, void, void> {
    assertCan(defineAbilityFor(input.actingRole), "read", "LlmUsage");

    yield formatCsvHeader();

    let cursor: string | undefined;
    let totalRows = 0;
    for (;;) {
      const page = await this.deps.listLlmUsageEntries.execute({
        actingRole: input.actingRole,
        tenantId: input.tenantId,
        from: input.from,
        to: input.to,
        filters: input.filters,
        cursor,
        limit: MAX_USAGE_ENTRIES_LIMIT,
      });
      for (const entry of page.entries) {
        yield formatCsvRow(entry);
        totalRows += 1;
      }
      if (page.nextCursor === null) {
        break;
      }
      cursor = page.nextCursor;
    }

    yield formatCsvFooter(totalRows);
  }
}
