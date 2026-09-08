// docs/specs/spec-llm-usage-dashboard.md Decision 1-4's four read routes:
// `GET /api/accounts/llm-usage/summary`, `GET /api/accounts/llm-usage/
// total-cost`, `GET /api/accounts/llm-usage/entries`, and
// `GET /api/accounts/llm-usage/entries/export.csv` (docs/plans/plan-llm-
// usage-dashboard.md WP2). Mirrors connector-health-handlers.ts's exact
// template (D14, thin adapter): every CASL check already lives in
// accounts/app/accounts/domain — these handlers only map request-shape ->
// use-case input and typed error -> status code; no route here inspects
// `session.role` itself (other than `handleExportLlmUsageCsv`'s own early
// authorization pre-check, mirroring connector-action-handlers.ts's
// `isAuthorizedForConnectorAction` — see that function's own doc comment
// below for why).
//
// `handleGetLlmUsageSummary`/`handleGetLlmTotalCost`/
// `handleListLlmUsageEntries` follow connector-health-handlers.ts's
// resolve-session -> try/catch -> execute() -> map DTO -> sendJson template
// exactly, PLUS the 90-day-range `400` check (Decision 4) on EVERY one of
// them that accepts a date range — including `GetLlmTotalCost` (code-review
// finding: Decision 3's own rationale for leaving `/llm-usage/total-cost`
// unrate-limited is that it's "a single bounded query (≤90-day range...)" —
// that rationale is only true if the bound is actually enforced, so this
// route gets the same `400` check `summary`/`entries` already had, closing
// the gap rather than leaving it strictly less defended than the
// rate-limited `export.csv` route).
//
// `handleExportLlmUsageCsv` is the one handler that deliberately does NOT
// copy that template — `sendJson` returns one whole body in one `res.end()`
// call; the export streams incrementally instead (Assumption A4):
//   1. Resolves the session, then the license gate (spec-llm-usage-
//      dashboard.md "Licensing"), then runs the CASL check BEFORE calling
//      `res.writeHead(...)` — the license check, the CASL check, and the
//      rate-limiter check all complete before any byte is written, so a
//      license-invalid/unauthorized/rate-limited caller still gets a normal
//      402/403/429 JSON error body via `sendJson`, never a 200 with a
//      truncated stream.
//   2. Builds the `Content-Disposition` filename from the PARSED, VALIDATED
//      `from`/`to` `Date` values (re-serialized as `YYYY-MM-DD`), never the
//      raw query-string bytes — precluding header-injection via a crafted
//      `from`/`to` parameter.
//   3. `res.writeHead(200, {...})`, then `res.write(chunk)` once per chunk
//      `ExportLlmUsageCsv`'s async generator yields (header, then rows per
//      internal page, then — only once the cursor is exhausted — the
//      footer row), then `res.end()`.
//   4. TWO DISTINCT FAILURE PATHS, both logged distinctly. A thrown error
//      mid-stream (e.g. a page fetch rejects) is caught by this handler's
//      own try/catch: `res.end()` is called with no footer row (the NFR's
//      documented truncation signal) and a structured `console.error` is
//      logged. A CLIENT-INITIATED disconnect does NOT throw into that
//      try/catch — Node surfaces it as a `close` event on `res` instead, so
//      this handler explicitly listens for `res.on("close", ...)` and logs
//      a DIFFERENT structured `console.error` when it fires before the
//      footer was written AND the try/catch's own failure path didn't
//      already log — without the `outcomeLogged` guard below, a mid-stream
//      throw would double-log (the catch block's own message, then the
//      close listener firing again once the connection actually tears
//      down), which would misrepresent one failure as two.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter } from "@opentelemetry/api";
import { decideLicenseGateOutcome, type LicenseStatusProvider } from "@knowhow/licensing";

import {
  MalformedCursorError,
  TenantUnusableError,
  UsageEntriesLimitExceededError,
  UsageRangeExceededError,
  MAX_USAGE_ENTRIES_LIMIT,
  MAX_USAGE_RANGE_MS,
  CALL_SITES,
  USAGE_STATUSES,
  USAGE_SUMMARY_GROUP_BYS,
  type CallSite,
  type UsageLogEntry,
  type UsageSummaryRow,
} from "@knowhow/llm-usage";

import type { ExportLlmUsageCsv } from "../../app/export-llm-usage-csv.js";
import type { GetLlmTotalCost } from "../../app/get-llm-total-cost.js";
import type { GetLlmUsageSummary } from "../../app/get-llm-usage-summary.js";
import type { ListLlmUsageEntries } from "../../app/list-llm-usage-entries.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { assertCan, defineAbilityFor } from "../../domain/authorization.js";
import { ForbiddenError } from "../../domain/errors.js";
import type { Role } from "../../domain/role.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { emptyToUndefined, parsePositiveIntParam, sendJson, type RateLimiter } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import type {
  CallSiteDto,
  ErrorResponse,
  GetLlmTotalCostResponse,
  GetLlmUsageSummaryResponse,
  ListLlmUsageEntriesResponse,
  LlmUsageGroupByDto,
  LlmUsageLicenseInvalidResponse,
  LlmUsageLicenseWarningDto,
  LlmUsageStatusDto,
  UsageLogEntryDto,
  UsageSummaryRowDto,
} from "./contract.js";

// `CALL_SITES`/`USAGE_STATUSES`/`USAGE_SUMMARY_GROUP_BYS` are imported from
// `@knowhow/llm-usage` (code-review finding: these used to be hand-copied
// local mirrors of that module's closed unions, the same local-duplication
// pattern conflict-handlers.ts's own `DISPOSITIONS`/`STATUSES` arrays use
// for indexing/'s `ConflictDisposition`/`ConflictStatus` unions — but
// llm-usage now exports the value arrays themselves, so there is no reason
// not to reuse them here: the `*Dto` wire types and their domain
// counterparts are structurally identical closed unions. `CALL_SITES` was
// fixed this way first; `USAGE_STATUSES`/`USAGE_SUMMARY_GROUP_BYS` were the
// two left inconsistent).

function isCallSite(value: string): value is CallSite {
  return (CALL_SITES as readonly string[]).includes(value);
}

function isStatus(value: string): value is LlmUsageStatusDto {
  return (USAGE_STATUSES as readonly string[]).includes(value);
}

function isGroupBy(value: string): value is LlmUsageGroupByDto {
  return (USAGE_SUMMARY_GROUP_BYS as readonly string[]).includes(value);
}

type DateRangeResult = { from: string; to: string } | { failure: ErrorResponse };

/** `Date.parse` interprets a date-TIME string with no timezone designator
 * as LOCAL time, not UTC (ECMA-262) — `Date.parse("2024-01-01T00:00:00")`
 * silently shifts by the server host's UTC offset, unlike
 * `Date.parse("2024-01-01T00:00:00Z")`. The admin client itself always
 * sends an explicit `Z` suffix (`LlmUsageScreen.tsx`'s own `toRangeIso`/
 * `toExclusiveToIso`), but nothing enforced that at this boundary for any
 * other caller (code-review finding) — rejected explicitly here rather than
 * relying on every deployment always running with `TZ=UTC`. */
const HAS_TIMEZONE_DESIGNATOR = /(Z|[+-]\d{2}:?\d{2})$/i;

/** Parses and validates the `from`/`to` query params every `/llm-usage/*`
 * route accepts. All four routes pass `enforce90DayCap: true` (see this
 * file's header comment — `GetLlmTotalCost` included, code-review finding);
 * `enforce90DayCap: false` remains a supported option of this pure function
 * for direct unit testing of the flag's own behavior, not because any route
 * uses it today. Exported for direct unit testing (rule-testing rule 1 —
 * new logic needs a unit test; this is pure). */
export function parseDateRangeQuery(url: URL, options: { enforce90DayCap: boolean }): DateRangeResult {
  const fromParam = url.searchParams.get("from");
  if (fromParam === null) {
    return { failure: { error: "invalid_argument", field: "from" } };
  }
  const toParam = url.searchParams.get("to");
  if (toParam === null) {
    return { failure: { error: "invalid_argument", field: "to" } };
  }
  if (!HAS_TIMEZONE_DESIGNATOR.test(fromParam)) {
    return { failure: { error: "invalid_argument", field: "from" } };
  }
  if (!HAS_TIMEZONE_DESIGNATOR.test(toParam)) {
    return { failure: { error: "invalid_argument", field: "to" } };
  }
  const fromMs = Date.parse(fromParam);
  if (Number.isNaN(fromMs)) {
    return { failure: { error: "invalid_argument", field: "from" } };
  }
  const toMs = Date.parse(toParam);
  if (Number.isNaN(toMs)) {
    return { failure: { error: "invalid_argument", field: "to" } };
  }
  if (toMs < fromMs) {
    return { failure: { error: "invalid_argument", field: "range" } };
  }
  if (options.enforce90DayCap && toMs - fromMs > MAX_USAGE_RANGE_MS) {
    return { failure: { error: "invalid_argument", field: "range" } };
  }
  // Re-serialize to canonical ISO-8601 rather than passing the raw query
  // string through: `Date.parse` accepts a broader, more ambiguous grammar
  // than Postgres's `timestamptz` input parser (e.g. locale-ish formats),
  // so forwarding the raw string risked either a range silently different
  // from what was validated, or a downstream Postgres parse error surfacing
  // as a generic 503 instead of the 400 this validation is meant to give
  // (code-review finding).
  return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
}

type UsageEntryFilterParamsResult =
  | { provider: string | undefined; model: string | undefined; callSite: CallSite | undefined; status: LlmUsageStatusDto | undefined }
  | { failure: ErrorResponse };

/** `provider`/`model`/`callSite`/`status` query-param parsing shared by
 * `handleListLlmUsageEntries` and `handleExportLlmUsageCsv` — extracted
 * (code-review finding) after both handlers independently hand-rolled the
 * identical block, which would otherwise need the same validation fix
 * applied twice. */
function parseUsageEntryFilterParams(url: URL): UsageEntryFilterParamsResult {
  const provider = emptyToUndefined(url.searchParams.get("provider"));
  const model = emptyToUndefined(url.searchParams.get("model"));

  // `emptyToUndefined` applied here too (code-review finding) — without it,
  // `callSite=`/`status=` (empty value) would fail `isCallSite`/`isStatus`
  // and be rejected with a 400, where the same request with the param
  // omitted entirely is accepted as "no filter" — the exact inconsistency
  // `provider`/`model` above were already fixed for.
  const callSiteParam = emptyToUndefined(url.searchParams.get("callSite"));
  if (callSiteParam !== undefined && !isCallSite(callSiteParam)) {
    return { failure: { error: "invalid_argument", field: "callSite" } };
  }

  const statusParam = emptyToUndefined(url.searchParams.get("status"));
  if (statusParam !== undefined && !isStatus(statusParam)) {
    return { failure: { error: "invalid_argument", field: "status" } };
  }

  return { provider, model, callSite: callSiteParam, status: statusParam };
}

function toUsageSummaryRowDto(row: UsageSummaryRow): UsageSummaryRowDto {
  return { groupKey: row.groupKey, inputTokens: row.inputTokens, outputTokens: row.outputTokens, costUsd: row.costUsd, callCount: row.callCount, errorCount: row.errorCount };
}

function toUsageLogEntryDto(entry: UsageLogEntry): UsageLogEntryDto {
  return {
    id: entry.id,
    provider: entry.provider,
    model: entry.model,
    host: entry.host,
    callSite: entry.callSite,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    cachedInputTokens: entry.cachedInputTokens,
    costUsd: entry.costUsd,
    latencyMs: entry.latencyMs,
    status: entry.status,
    errorType: entry.errorType,
    createdAt: entry.createdAt,
  };
}

function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
  if (error instanceof ForbiddenError) {
    return { status: 403, body: { error: "forbidden" } };
  }
  if (error instanceof UsageEntriesLimitExceededError) {
    return { status: 400, body: { error: "invalid_argument", field: "limit" } };
  }
  if (error instanceof UsageRangeExceededError) {
    return { status: 400, body: { error: "invalid_argument", field: "range" } };
  }
  if (error instanceof MalformedCursorError) {
    return { status: 400, body: { error: "invalid_argument", field: "cursor" } };
  }
  // A suspended/offboarding/not-found tenant is a distinct, expected
  // condition — not a transient outage — so it must not collapse into the
  // same generic 503 a real DB/dependency failure gets (code-review
  // finding: `TenantUnusableError` was previously unmapped here and fell
  // through to the `503 unavailable` branch below, indistinguishable from
  // an actual service outage). Same `404 not_found` shape every other
  // "resource isn't there/isn't yours to see" case in this file uses.
  if (error instanceof TenantUnusableError) {
    return { status: 404, body: { error: "not_found" } };
  }
  return { status: 503, body: { error: "unavailable" } };
}

/** Only the use-case ports this file's handlers touch — see header comment. */
export interface LlmUsageHandlerDeps {
  getLlmUsageSummary: Pick<GetLlmUsageSummary, "execute">;
  getLlmTotalCost: Pick<GetLlmTotalCost, "execute">;
  listLlmUsageEntries: Pick<ListLlmUsageEntries, "execute">;
  exportLlmUsageCsv: Pick<ExportLlmUsageCsv, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
  /** spec-llm-usage-dashboard.md "Licensing" — the Tier 2 gate all four
   * routes below now enforce; the exact port `mcp-server`/`wiki/adapters/
   * http` used to consult before ADR 0003's 2026-09-07 revision de-gated
   * them and narrowed the gate to here instead. */
  licenseStatusProvider: Pick<LicenseStatusProvider, "getStatus">;
}

export interface LlmUsageRateLimiters {
  llmUsageExportTenant: RateLimiter;
}

export interface LlmUsageHandlerMetrics {
  /** The SAME `meter.createCounter("knowhow.accounts.rate_limit.rejections")`
   * instance every other rate-limited handler file's own `*Metrics` carries. */
  rateLimitRejections?: Counter;
}

export interface LlmUsageRouteContext {
  deps: LlmUsageHandlerDeps;
  rateLimiters: LlmUsageRateLimiters;
  metrics: LlmUsageHandlerMetrics;
}

async function requireSession(req: IncomingMessage, res: ServerResponse, ctx: LlmUsageRouteContext): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    // eslint-disable-next-line no-console
    console.error("accounts: llm usage read failed", { error });
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
    return undefined;
  }
}

/** spec-llm-usage-dashboard.md "Licensing" (plan-knowhow-conversion-phase-0-
 * 1.md Phase 2) — the Tier 2 gate on all four llm-usage routes, checked
 * right after session resolution and before anything else (Security review:
 * "the license check runs first ... before CASL" — not the other order).
 * `undefined` means the caller already sent a `402` and must return without
 * running its use case; otherwise the (possibly empty) result carries the
 * `warning`-state fields the caller attaches to its own success response. A
 * caught `getStatus` failure is logged with a distinct, greppable message —
 * the exact pattern `mcp-http-server.ts`/`wiki-http-server.ts` used to log
 * for the same failure before this revision relocated the gate here. */
async function checkLicenseGate(
  res: ServerResponse,
  ctx: LlmUsageRouteContext,
  tenantId: string,
  route: string,
): Promise<{ warning?: LlmUsageLicenseWarningDto } | undefined> {
  let outcome;
  try {
    const status = await ctx.deps.licenseStatusProvider.getStatus(tenantId);
    outcome = decideLicenseGateOutcome({ ok: true, status });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("accounts: licenseStatusProvider.getStatus threw; refusing llm-usage request", { tenantId, route, error });
    outcome = decideLicenseGateOutcome({ ok: false });
  }

  if (outcome.kind === "disabled" || outcome.kind === "error") {
    sendJson(res, 402, {
      error: "license_invalid",
      reason: outcome.kind === "disabled" ? outcome.reason : "license_check_failed",
    } satisfies LlmUsageLicenseInvalidResponse);
    return undefined;
  }
  if (outcome.kind === "warning") {
    return { warning: { reason: outcome.reason, disablesAt: outcome.disablesAt.toISOString() } };
  }
  return {};
}

interface UsageSessionAndRange {
  session: AuthenticatedSession;
  url: URL;
  range: { from: string; to: string };
  licenseWarning?: LlmUsageLicenseWarningDto;
}

/** Shared `requireSession -> license gate -> build URL ->
 * parseDateRangeQuery(enforce90DayCap)` prefix for the three JSON
 * usage-read routes below (code-review finding —
 * `handleGetLlmUsageSummary`/`handleGetLlmTotalCost`/`handleListLlmUsageEntries`
 * each repeated this identical sequence). `handleExportLlmUsageCsv`
 * deliberately does NOT use this: its CASL pre-check must run BEFORE query
 * params are even parsed (Assumption A4 point 1), so its session/range
 * resolution stays inline in that handler, ordered differently on purpose —
 * it gains the SAME license-gate call as its own session-resolution step. */
async function resolveUsageSessionAndRange(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: LlmUsageRouteContext,
): Promise<UsageSessionAndRange | undefined> {
  const session = await requireSession(req, res, ctx);
  if (session === undefined) {
    return undefined;
  }

  const licenseGate = await checkLicenseGate(res, ctx, session.tenantId, "llm-usage");
  if (licenseGate === undefined) {
    return undefined;
  }

  const url = new URL(req.url ?? "/", "https://internal");

  const range = parseDateRangeQuery(url, { enforce90DayCap: true });
  if ("failure" in range) {
    sendJson(res, 400, range.failure);
    return undefined;
  }

  return { session, url, range, licenseWarning: licenseGate.warning };
}

/** Shared `try { execute -> map DTO -> sendJson 200 } catch { log ->
 * mapUseCaseError -> sendJson }` skeleton for the same three routes
 * (code-review finding) — the only thing that varied between them was the
 * use-case call itself and the response shape, both passed in here. */
async function runUsageRoute<T>(
  res: ServerResponse,
  session: AuthenticatedSession,
  routeName: string,
  execute: () => Promise<T>,
  toResponseBody: (result: T) => unknown,
): Promise<void> {
  try {
    const result = await execute();
    sendJson(res, 200, toResponseBody(result));
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("accounts: llm usage read failed", { tenantId: session.tenantId, actorUserId: session.userId, route: routeName, error });
    const mapped = mapUseCaseError(error);
    sendJson(res, mapped.status, mapped.body);
  }
}

// --- GET /api/accounts/llm-usage/summary --------------------------------

export async function handleGetLlmUsageSummary(req: IncomingMessage, res: ServerResponse, ctx: LlmUsageRouteContext): Promise<void> {
  const resolved = await resolveUsageSessionAndRange(req, res, ctx);
  if (resolved === undefined) {
    return;
  }
  const { session, url, range, licenseWarning } = resolved;

  const groupByParam = url.searchParams.get("groupBy");
  if (groupByParam === null || !isGroupBy(groupByParam)) {
    sendJson(res, 400, { error: "invalid_argument", field: "groupBy" } satisfies ErrorResponse);
    return;
  }

  await runUsageRoute(
    res,
    session,
    "llm-usage/summary",
    () => ctx.deps.getLlmUsageSummary.execute({ actingRole: session.role, tenantId: session.tenantId, from: range.from, to: range.to, groupBy: groupByParam }),
    (rows): GetLlmUsageSummaryResponse => ({ summary: rows.map(toUsageSummaryRowDto), ...(licenseWarning ? { license_warning: licenseWarning } : {}) }),
  );
}

// --- GET /api/accounts/llm-usage/total-cost -------------------------------
// 90-day-capped (this file's header comment, code-review finding) — the
// route stays unrate-limited only because it's "a single bounded query",
// which requires the bound to actually be enforced here.

export async function handleGetLlmTotalCost(req: IncomingMessage, res: ServerResponse, ctx: LlmUsageRouteContext): Promise<void> {
  const resolved = await resolveUsageSessionAndRange(req, res, ctx);
  if (resolved === undefined) {
    return;
  }
  const { session, range, licenseWarning } = resolved;

  await runUsageRoute(
    res,
    session,
    "llm-usage/total-cost",
    () => ctx.deps.getLlmTotalCost.execute({ actingRole: session.role, tenantId: session.tenantId, from: range.from, to: range.to }),
    (result): GetLlmTotalCostResponse => ({
      totalCostUsd: result.totalCostUsd,
      totalInputTokens: result.totalInputTokens,
      totalOutputTokens: result.totalOutputTokens,
      callCount: result.callCount,
      ...(licenseWarning ? { license_warning: licenseWarning } : {}),
    }),
  );
}

// --- GET /api/accounts/llm-usage/entries ----------------------------------

export async function handleListLlmUsageEntries(req: IncomingMessage, res: ServerResponse, ctx: LlmUsageRouteContext): Promise<void> {
  const resolved = await resolveUsageSessionAndRange(req, res, ctx);
  if (resolved === undefined) {
    return;
  }
  const { session, url, range, licenseWarning } = resolved;

  const filterParams = parseUsageEntryFilterParams(url);
  if ("failure" in filterParams) {
    sendJson(res, 400, filterParams.failure);
    return;
  }

  const cursorParam = url.searchParams.get("cursor") ?? undefined;

  const limitParam = url.searchParams.get("limit");
  let limit = MAX_USAGE_ENTRIES_LIMIT;
  if (limitParam !== null) {
    const parsed = parsePositiveIntParam(limitParam);
    if (parsed === null) {
      sendJson(res, 400, { error: "invalid_argument", field: "limit" } satisfies ErrorResponse);
      return;
    }
    limit = parsed;
  }

  await runUsageRoute(
    res,
    session,
    "llm-usage/entries",
    () =>
      ctx.deps.listLlmUsageEntries.execute({
        actingRole: session.role,
        tenantId: session.tenantId,
        from: range.from,
        to: range.to,
        filters: filterParams,
        cursor: cursorParam,
        limit,
      }),
    (page): ListLlmUsageEntriesResponse => ({
      entries: page.entries.map(toUsageLogEntryDto),
      nextCursor: page.nextCursor,
      ...(licenseWarning ? { license_warning: licenseWarning } : {}),
    }),
  );
}

// --- GET /api/accounts/llm-usage/entries/export.csv -----------------------

/** Mirrors connector-action-handlers.ts's own
 * `isAuthorizedForConnectorAction` — a defense-in-depth pre-check calling
 * the SAME canonical `assertCan(defineAbilityFor(role), "read", "LlmUsage")`
 * check `ExportLlmUsageCsv`'s own first statement runs (copied here, not
 * reimplemented, so this stays in sync with the domain's single source of
 * truth), run BEFORE the rate-limiter check and BEFORE `res.writeHead(...)`
 * (Assumption A4 point 1). Not exploitable today since `read LlmUsage` is
 * unconditional for both roles, but stated explicitly so it can't silently
 * drift if that ever changes. */
function isAuthorizedForLlmUsage(role: Role): boolean {
  try {
    assertCan(defineAbilityFor(role), "read", "LlmUsage");
    return true;
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return false;
    }
    throw error;
  }
}

/** `YYYY-MM-DD` from an already-validated `Date`, for the
 * `Content-Disposition` filename — built from the PARSED value, never the
 * raw query-string bytes (Assumption A4 point 2, precluding header
 * injection via a crafted `from`/`to`). */
function toFilenameDatePart(isoTimestamp: string): string {
  return new Date(isoTimestamp).toISOString().slice(0, 10);
}

/** `range.to` is the EXCLUSIVE upper bound (start of the day after the last
 * included day — see `parseDateRangeQuery`), so the filename's end date
 * must step back one day before formatting; otherwise the filename always
 * names a day past the last day of data actually included (code-review
 * finding). Clamped to never go earlier than `isoTimestampInclusiveFrom` —
 * `parseDateRangeQuery` allows `from === to` (a valid zero-length range), and
 * an unclamped `to - 1ms` in that case would land the end date one calendar
 * day BEFORE the start date (code-review finding). */
function toFilenameEndDatePart(isoTimestampExclusive: string, isoTimestampInclusiveFrom: string): string {
  const endMs = Math.max(new Date(isoTimestampExclusive).getTime() - 1, new Date(isoTimestampInclusiveFrom).getTime());
  return new Date(endMs).toISOString().slice(0, 10);
}

/** Escapes a `Content-Disposition` filename's one dangerous character in
 * this context (a literal `"`, which would otherwise terminate the quoted
 * filename early) — the date-only filename built by `toFilenameDatePart`
 * can never actually contain one, but this is here so the escaping is
 * correct by construction rather than by the input happening to be safe. */
// Exported for direct unit testing (rule-testing rule 1).
export function escapeContentDispositionFilename(filename: string): string {
  return filename.replaceAll('"', "");
}

/** `res.write()` returns `false` once the socket's internal buffer is full
 * (a slow/throttled client isn't draining as fast as chunks arrive) — the
 * write itself still queues the chunk, but callers that ignore this and
 * keep writing (or, here, keep fetching further pages from
 * `ExportLlmUsageCsv`) grow that buffer unboundedly for the duration of the
 * slow download, undermining the whole point of streaming instead of
 * buffering the export in memory (code-review finding). Awaiting `'drain'`
 * before asking the generator for the next page applies real backpressure:
 * the export pauses fetching/writing until the client's socket catches up. */
// Exported for direct unit testing (rule-testing rule 1).
export function writeAndAwaitDrain(res: ServerResponse, chunk: string): Promise<void> {
  const canWriteMore = res.write(chunk);
  if (canWriteMore) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    // Also resolves on `close` (client disconnected mid-backpressure-wait)
    // rather than hanging forever waiting for a `drain` a torn-down socket
    // will never emit — the loop's own `res.destroyed`/`res.writableEnded`
    // check on its next iteration is what actually detects and handles the
    // disconnect; this only needs to stop blocking so that check runs.
    const onSettled = (): void => {
      res.off("drain", onSettled);
      res.off("close", onSettled);
      resolve();
    };
    res.once("drain", onSettled);
    res.once("close", onSettled);
  });
}

export async function handleExportLlmUsageCsv(req: IncomingMessage, res: ServerResponse, ctx: LlmUsageRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx);
  if (session === undefined) {
    return;
  }

  const licenseGate = await checkLicenseGate(res, ctx, session.tenantId, "llm-usage/entries/export.csv");
  if (licenseGate === undefined) {
    return;
  }

  // CASL check BEFORE parsing query params, BEFORE the rate-limiter check,
  // and BEFORE any byte is written (Assumption A4 point 1) — an unauthorized
  // caller must not be able to use validation-error responses to probe which
  // query parameters are well-formed on a route they cannot access
  // (code-review finding).
  if (!isAuthorizedForLlmUsage(session.role)) {
    // eslint-disable-next-line no-console
    console.error("accounts: llm usage read failed", { tenantId: session.tenantId, actorUserId: session.userId, route: "llm-usage/entries/export.csv", error: new ForbiddenError("read", "LlmUsage") });
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
    return;
  }

  const url = new URL(req.url ?? "/", "https://internal");

  const range = parseDateRangeQuery(url, { enforce90DayCap: true });
  if ("failure" in range) {
    sendJson(res, 400, range.failure);
    return;
  }

  const filterParams = parseUsageEntryFilterParams(url);
  if ("failure" in filterParams) {
    sendJson(res, 400, filterParams.failure);
    return;
  }

  const tenantKey = `tenant:${session.tenantId}`;
  if (!ctx.rateLimiters.llmUsageExportTenant.tryConsume(tenantKey)) {
    ctx.metrics.rateLimitRejections?.add(1, { route: "llm-usage/entries/export.csv" });
    // eslint-disable-next-line no-console
    console.warn("accounts: rate limited", { route: "llm-usage/entries/export.csv", key: tenantKey });
    sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
    return;
  }

  const filename = `llm-usage-${toFilenameDatePart(range.from)}-${toFilenameEndDatePart(range.to, range.from)}.csv`;
  res.writeHead(200, {
    "content-type": "text/csv",
    "content-disposition": `attachment; filename="${escapeContentDispositionFilename(filename)}"`,
    // The `warning`-state analog of the three JSON routes' `license_warning`
    // body field (contract.ts's own doc comment) — this route's body streams
    // CSV, not JSON, so the same information goes out as a header instead.
    ...(licenseGate.warning ? { "x-license-warning": licenseGate.warning.reason } : {}),
  });

  let footerWritten = false;
  let outcomeLogged = false;

  res.once("close", () => {
    if (!footerWritten && !outcomeLogged) {
      outcomeLogged = true;
      // eslint-disable-next-line no-console
      console.error("accounts: llm usage export client disconnected before completion", { tenantId: session.tenantId, actorUserId: session.userId });
    }
  });
  // A write/end against an already-destroyed connection surfaces as an
  // async `error` event, not a synchronous throw our try/catch below would
  // observe — without this listener, Node's default "no listener for an
  // `error` event" behavior would throw and crash the process. The `close`
  // listener above already gives the operator a signal for this case; this
  // listener exists purely to prevent that crash, not to log a second time.
  res.once("error", () => undefined);

  // Set once the loop below bails out early because the client already
  // disconnected — distinguishes "stopped early on purpose" from "the
  // cursor was genuinely exhausted", so the footer is never written (and
  // `res.end()` never called a second time) for a response that already
  // tore down (code-review finding: without this, `res.write()` against a
  // torn-down connection fails silently rather than throwing, so a plain
  // for-await loop keeps cursor-following — and issuing further Postgres
  // queries for — the entire remaining filtered result set even though no
  // one is left to receive it).
  let clientDisconnected = false;

  const csvChunks = ctx.deps.exportLlmUsageCsv.execute({
    actingRole: session.role,
    tenantId: session.tenantId,
    from: range.from,
    to: range.to,
    filters: filterParams,
  });

  try {
    for (;;) {
      const next = await csvChunks.next();
      if (next.done) {
        break;
      }
      // Checked as soon as each chunk arrives, BEFORE writing it and BEFORE
      // looping back to ask the generator (and the `ListUsageEntries`
      // cursor it follows internally) for another page — a disconnect
      // detected here means neither this chunk gets written to a torn-down
      // connection nor does the NEXT page ever get fetched. The page that
      // produced the chunk already in hand was necessarily already fetched
      // (there is no way to know a page's rows exist without having asked
      // for them), so this bounds the wasted work at one page, not the
      // entire remaining result set.
      if (res.destroyed || res.writableEnded) {
        clientDisconnected = true;
        break;
      }
      await writeAndAwaitDrain(res, next.value);
      // Re-checked immediately after the write/backpressure-wait settles
      // (code-review finding): a disconnect that happens WHILE
      // `writeAndAwaitDrain` is blocked on backpressure — most likely
      // while writing the last row of a page — would otherwise only be
      // caught at the TOP of the next iteration, by which point
      // `csvChunks.next()` has already crossed the page boundary and
      // issued a fresh Postgres query for data no one is left to receive,
      // contradicting the "bounds the wasted work at one page" comment
      // above.
      if (res.destroyed || res.writableEnded) {
        clientDisconnected = true;
        break;
      }
    }
    if (clientDisconnected) {
      // Lets the generator run any cleanup rather than leaving it
      // suspended indefinitely; the `close` listener above already logs
      // the disconnect.
      await csvChunks.return?.();
    } else {
      footerWritten = true;
      res.end();
    }
  } catch (error) {
    outcomeLogged = true;
    // eslint-disable-next-line no-console
    console.error("accounts: llm usage export failed mid-stream", { tenantId: session.tenantId, actorUserId: session.userId, error });
    res.end();
  }
}
