// The ONE adapter wiki/ owns for its HTTP surface (plan-phase-6.md "7. The
// HTTP edge + WikiRequestResolver"), mirroring mcp-server/'s OWN
// createMcpServer(deps, options) factory EXACTLY (read
// packages/mcp-server/src/adapters/http/mcp-http-server.ts first — this file
// follows its structure line for line): a dedicated `node:http`
// `createServer(...)`, returned for the caller to `.listen(port)` on — NOT
// mounted as a sub-route on a shared Express app.
//
// Layering (plan-phase-6.md "7."): (1) a thin JSON API over `WikiContent`
// (`GET /wiki/api/page/{ref}`, `GET /wiki/api/structure`,
// `POST /wiki/api/search`) — the actual stable contract; (2) a reference
// display app (`display.ts`), a consumer of ONLY the same json-api.ts
// functions the JSON routes below call, never of `WikiServerDeps` directly
// (Key invariant 4 — see json-api.ts's header comment for the exact
// reasoning); (3) `GET /health` / `GET /ready`, mirroring mcp-server/'s own.
//
// TENANT RESOLUTION + RATE LIMITING happen BEFORE any `WikiContent` call, for
// every `/wiki/*` route except `/health` (rule 12 — port calls handled like
// remote calls; the task brief: "tenant_id and access_level are never
// caller-supplied... write a dedicated test proving a forged header/param
// claiming either is ignored").
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { LicenseStatus } from "@knowhow/licensing";
import { InvalidCursorError } from "@knowhow/search";

import { browserLinkCredentialParams, extractIngressCredentialParts, resolveWikiRequest } from "./edge.js";
import { lookupPage, lookupStructureTree, MAX_ANSWER_QUERY_LENGTH, MAX_SEARCH_QUERY_LENGTH, parseAnswerRequestBody, parseSearchRequestBody, runAnswer, runSearch } from "./json-api.js";
import { credentialQuerySuffix, renderAnswerResultHtml, renderLicenseBannerHtml, renderLicenseRefusalHtml, renderNotFoundHtml, renderPageHtml, renderSearchResultsHtml, renderStructureHtml } from "./display.js";
import { decideWikiLicenseGate, type WikiLicenseGateDecision } from "./license-gate.js";
import {
  DEFAULT_ANSWER_RATE_LIMIT_CAPACITY,
  DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND,
  DEFAULT_RATE_LIMIT_CAPACITY,
  DEFAULT_RATE_LIMIT_REFILL_PER_SECOND,
  TokenBucketRateLimiter,
} from "./rate-limiter.js";
import { WikiAuthError } from "./wiki-auth-error.js";
import type { RateLimiter, WikiServerDeps } from "./ports.js";

/** `POST /wiki/api/answer`'s JSON-API path — matched here (not just inside
 * `routeAuthenticated`) so `rateLimiterFor` can route it to its own bucket
 * BEFORE tenant resolution, same "rate limiting is purely path-based, no
 * WikiContent call needed to decide it" property every other route already
 * has. `/wiki/ask` (the display route) deliberately shares the DEFAULT
 * bucket, not this one — only the JSON API's answer-synthesis path is
 * expensive enough (a real LLM call) to need its own budget; the display
 * route calls the exact same `WikiContent.answer` underneath, so gating
 * only one of the two would just let a caller route around the limiter via
 * the other. See this file's `rateLimiterFor` doc comment.
 *
 * JUDGMENT CALL: both `/wiki/api/answer` and `/wiki/ask` map to the answer
 * bucket (see `rateLimiterFor`), keeping this constant private to the one
 * function that needs both. */
const ANSWER_JSON_API_PATH = "/wiki/api/answer";
const ANSWER_DISPLAY_PATH = "/wiki/ask";

export interface WikiHttpServerOptions {
  /** `GET /ready` returns 200 only once this resolves `true` — mirrors
   * mcp-server/'s own readinessCheck pattern ("once search/app.Search can be
   * invoked successfully"). Defaults to always-ready, same judgment call
   * mcp-server/'s own factory documents. */
  readinessCheck?: () => Promise<boolean>;
}

/** The page slug `EvaluateGoLiveReadiness` (wiki/app) creates the tenant's
 * SINGLE `front_door` page under (FR12) — reused here, not redeclared, so
 * `GET /wiki/` renders the real front door once a tenant is live. */
const FRONT_DOOR_SLUG = "front-door";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html) });
  res.end(html);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) {
    return undefined;
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

/** The rate-limit bucket key for a not-yet-authenticated request: the
 * ingressKey if one was extractable, else the remote address — see
 * rate-limiter.ts's own header comment for why an unauthenticated caller
 * must still be bounded. */
function rateLimitKey(req: IncomingMessage, url: URL): string {
  const parts = extractIngressCredentialParts(req.headers, url);
  return parts?.ingressKey ?? req.socket.remoteAddress ?? "unknown";
}

/**
 * Which rate-limit bucket a given `/wiki/*` pathname belongs to (docs/plans/
 * plan-complete-wiki.md Phase 3 — this phase's first branch; until now
 * there was only one bucket, nothing to extract). `/wiki/api/answer` (the
 * JSON API) and `/wiki/ask` (the reference display page — the SAME
 * underlying `WikiContent.answer` call, just a different response shape)
 * both route to the dedicated answer bucket, so a caller can't dodge the
 * budget by switching routes; every other pathname keeps using the existing
 * bucket, UNCHANGED (this phase's own acceptance criterion — proven by the
 * bucket-isolation integration test, not just asserted here).
 */
export function rateLimiterFor(pathname: string, limiters: { default: RateLimiter; answer: RateLimiter }): RateLimiter {
  return pathname === ANSWER_JSON_API_PATH || pathname === ANSWER_DISPLAY_PATH ? limiters.answer : limiters.default;
}

export function createWikiServer(deps: WikiServerDeps, options: WikiHttpServerOptions = {}): { server: Server; close: () => Promise<void> } {
  const readinessCheck = options.readinessCheck ?? (() => Promise.resolve(true));
  const rateLimiter = deps.rateLimiter ?? new TokenBucketRateLimiter({ capacity: DEFAULT_RATE_LIMIT_CAPACITY, refillPerSecond: DEFAULT_RATE_LIMIT_REFILL_PER_SECOND });
  const answerRateLimiter =
    deps.answerRateLimiter ?? new TokenBucketRateLimiter({ capacity: DEFAULT_ANSWER_RATE_LIMIT_CAPACITY, refillPerSecond: DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND });

  const httpServer = createServer((req, res) => {
    handleRequest(req, res, deps, { default: rateLimiter, answer: answerRateLimiter }, readinessCheck).catch((cause: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error" });
      }
      // eslint-disable-next-line no-console
      console.error("wiki: unhandled error handling request", cause);
    });
  });

  return {
    server: httpServer,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WikiServerDeps,
  rateLimiters: { default: RateLimiter; answer: RateLimiter },
  readinessCheck: () => Promise<boolean>,
): Promise<void> {
  const url = new URL(req.url ?? "/", "https://internal");
  const method = req.method ?? "GET";

  if (url.pathname === "/health" && method === "GET") {
    sendJson(res, 200, { status: "ok" });
    return;
  }

  if (url.pathname === "/ready" && method === "GET") {
    const ready = await readinessCheck().catch(() => false);
    sendJson(res, ready ? 200 : 503, { ready });
    return;
  }

  if (!url.pathname.startsWith("/wiki")) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }

  // Rate limiting BEFORE auth/any port call (rate-limiter.ts header comment
  // — an unauthenticated flood must still be bounded). `rateLimiterFor`
  // (Phase 3) picks the answer-specific bucket for /wiki/api/answer and
  // /wiki/ask, the shared default bucket for every other path.
  if (!rateLimiterFor(url.pathname, rateLimiters).tryConsume(rateLimitKey(req, url))) {
    sendJson(res, 429, { error: "rate_limited" });
    return;
  }

  // Tenant resolution BEFORE any WikiContent call (plan-phase-6.md "7.").
  let queryContext;
  try {
    queryContext = await resolveWikiRequest(req.headers, url, deps);
  } catch (cause) {
    if (cause instanceof WikiAuthError) {
      sendJson(res, cause.httpStatus, { error: cause.reason });
      return;
    }
    throw cause;
  }

  // License gate immediately after tenant resolution, BEFORE any
  // WikiContent call (spec-wiki.md "Licensing"). `/health`/`/ready` are
  // already handled above and never reach here.
  const gateDecision = await evaluateLicenseGate(deps, queryContext.tenantId);
  if (gateDecision.kind === "refuse_static_page") {
    // JUDGMENT CALL (see final report): 402 Payment Required — distinct from
    // the 401/403 codes resolveWikiRequest already uses for auth/tenant-
    // usability failures, and the closest standard HTTP semantics for "this
    // resource is unavailable because of an entitlement/billing state."
    sendHtml(res, 402, renderLicenseRefusalHtml(gateDecision.reason));
    return;
  }
  if (gateDecision.kind === "refuse_error") {
    // Logged distinctly at error severity here (unlike a genuine `disabled`
    // state) — spec-licensing.md: "a config bug that could mean tenant
    // isolation is unanswerable is a worse outcome to serve through than a
    // temporarily-blocked read path," but the operator still needs to be
    // able to tell the two apart.
    // eslint-disable-next-line no-console
    console.error("wiki: LicenseStatusProvider.getStatus failed; refusing request", { tenantId: queryContext.tenantId });
    sendHtml(res, 402, renderLicenseRefusalHtml(undefined));
    return;
  }
  const bannerHtml = gateDecision.kind === "render_with_banner" ? renderLicenseBannerHtml(gateDecision.reason, gateDecision.disablesAt) : "";

  await routeAuthenticated(url, method, req, res, deps, queryContext, bannerHtml);
}

async function evaluateLicenseGate(deps: WikiServerDeps, tenantId: string): Promise<WikiLicenseGateDecision> {
  let status: LicenseStatus;
  try {
    status = await deps.licenseStatusProvider.getStatus(tenantId);
  } catch {
    return decideWikiLicenseGate({ ok: false });
  }
  return decideWikiLicenseGate({ ok: true, status });
}

/** Bundles the per-request values `routeJsonApi`/`routeDisplayApp` and their
 * own route handlers all need, so none of those functions has to take more
 * than a couple of parameters on top of it. */
interface AuthenticatedRequestContext {
  url: URL;
  method: string;
  req: IncomingMessage;
  res: ServerResponse;
  deps: WikiServerDeps;
  queryContext: Awaited<ReturnType<typeof resolveWikiRequest>>;
}

async function routeAuthenticated(
  url: URL,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  deps: WikiServerDeps,
  queryContext: Awaited<ReturnType<typeof resolveWikiRequest>>,
  bannerHtml: string,
): Promise<void> {
  // Only non-`undefined` for the query-param ingress scheme — see
  // `browserLinkCredentialParams`'s doc comment. Computed once per request
  // and threaded into every HTML response below so the reference display
  // app's own links/forms don't drop it on the next click.
  const credential = browserLinkCredentialParams(url);
  const ctx: AuthenticatedRequestContext = { url, method, req, res, deps, queryContext };

  // --- (1) JSON API — the actual stable contract. ---
  if (await routeJsonApi(ctx, credential)) {
    return;
  }

  // --- (2) Reference display app — a consumer of ONLY the json-api.ts
  // functions above (Key invariant 4), never of `WikiServerDeps` directly. ---
  if (await routeDisplayApp(ctx, bannerHtml, credential)) {
    return;
  }

  sendJson(res, 404, { error: "not_found" });
}

/** Matches and handles every `/wiki/api/*` route. Returns `true` iff a route
 * matched (and therefore a response was already sent) so the caller knows
 * not to fall through to the next route group. */
async function routeJsonApi(ctx: AuthenticatedRequestContext, credential: ReturnType<typeof browserLinkCredentialParams>): Promise<boolean> {
  const { url, method, deps, res, queryContext } = ctx;

  const apiPageMatch = /^\/wiki\/api\/page\/(.+)$/.exec(url.pathname);
  if (apiPageMatch && method === "GET") {
    await handleApiPage(ctx, apiPageMatch[1]!, credential);
    return true;
  }

  if (url.pathname === "/wiki/api/structure" && method === "GET") {
    sendJson(res, 200, await lookupStructureTree(deps, queryContext));
    return true;
  }

  if (url.pathname === "/wiki/api/search" && method === "POST") {
    await handleApiSearch(ctx);
    return true;
  }

  // WIKI_ANSWER_SYNTHESIS_ENABLED (Phase 3) — when off, this route simply
  // isn't matched at all, falling through to the same final 404 as any
  // unmatched /wiki/* path (indistinguishable from a route that doesn't
  // exist, mirroring accounts/'s own publicSignupEnabled kill-switch
  // convention).
  if (url.pathname === ANSWER_JSON_API_PATH && method === "POST" && deps.answerSynthesisEnabled) {
    await handleApiAnswer(ctx);
    return true;
  }

  return false;
}

async function handleApiPage(ctx: AuthenticatedRequestContext, encodedSlug: string, credential: ReturnType<typeof browserLinkCredentialParams>): Promise<void> {
  const { deps, res, queryContext } = ctx;
  const slug = decodeURIComponent(encodedSlug);
  const result = await lookupPage(deps, slug, queryContext);
  if (result.kind === "page") {
    sendJson(res, 200, result.page);
  } else if (result.kind === "redirect") {
    // Preserve the query-param credential (edge.ts's `extractIngressCredentialParts`
    // source 2 of 3, a first-class scheme, not just a display-app convenience) on the
    // redirect the same way `renderPageOrRedirect` already does below, so a
    // query-param-authenticated JSON API client following a retired-slug redirect
    // doesn't land on the new slug with no credential at all (code-review finding).
    res.writeHead(302, { location: `/wiki/api/page/${encodeURIComponent(result.newSlug)}${credentialQuerySuffix(credential)}` });
    res.end();
  } else {
    sendJson(res, 404, { error: "not_found" });
  }
}

async function handleApiSearch(ctx: AuthenticatedRequestContext): Promise<void> {
  const { req, res, deps, queryContext } = ctx;
  let body;
  try {
    body = parseSearchRequestBody(await readJsonBody(req));
  } catch {
    sendJson(res, 400, { error: "invalid_argument" });
    return;
  }
  // `runSearch` can throw `InvalidCursorError` for a caller-supplied
  // `cursor` (malformed, tampered, or minted under a different rerank
  // outcome than the current page — `search/domain/cursor.ts`'s
  // `assertRerankScaleConsistent`, reachable in healthy operation under
  // reranker contention, not just tampering). That's a client input
  // problem, not a server fault — mirrors mcp-server's own
  // `search-tool.ts` mapping the identical error to 400, not the generic
  // 500 this route would otherwise fall through to (code-review finding,
  // fixed 2026-08-13).
  let results;
  try {
    results = await runSearch(deps, body, queryContext);
  } catch (cause) {
    if (cause instanceof InvalidCursorError) {
      sendJson(res, 400, { error: "invalid_argument" });
      return;
    }
    throw cause;
  }
  sendJson(res, 200, results);
}

async function handleApiAnswer(ctx: AuthenticatedRequestContext): Promise<void> {
  const { req, res, deps, queryContext } = ctx;
  let body;
  try {
    body = parseAnswerRequestBody(await readJsonBody(req));
  } catch {
    sendJson(res, 400, { error: "invalid_argument" });
    return;
  }
  const result = await runAnswer(deps, body, queryContext);
  sendJson(res, 200, result);
}

/** Matches and handles every reference-display-app route. Returns `true` iff
 * a route matched (and therefore a response was already sent). */
async function routeDisplayApp(
  ctx: AuthenticatedRequestContext,
  bannerHtml: string,
  credential: ReturnType<typeof browserLinkCredentialParams>,
): Promise<boolean> {
  const { url, method, res, deps, queryContext } = ctx;

  const displayPageMatch = /^\/wiki\/page\/(.+)$/.exec(url.pathname);
  if (displayPageMatch && method === "GET") {
    const slug = decodeURIComponent(displayPageMatch[1]!);
    await renderPageOrRedirect(res, deps, slug, queryContext, bannerHtml, credential);
    return true;
  }

  if (url.pathname === "/wiki/structure" && method === "GET") {
    const tree = await lookupStructureTree(deps, queryContext);
    sendHtml(res, 200, renderStructureHtml(tree, bannerHtml, credential));
    return true;
  }

  if (url.pathname === "/wiki/search" && method === "GET") {
    await handleDisplaySearch(ctx, bannerHtml, credential);
    return true;
  }

  if (url.pathname === ANSWER_DISPLAY_PATH && method === "GET" && deps.answerSynthesisEnabled) {
    await handleDisplayAnswer(ctx, bannerHtml, credential);
    return true;
  }

  if ((url.pathname === "/wiki" || url.pathname === "/wiki/") && method === "GET") {
    await renderPageOrRedirect(res, deps, FRONT_DOOR_SLUG, queryContext, bannerHtml, credential);
    return true;
  }

  return false;
}

async function handleDisplaySearch(
  ctx: AuthenticatedRequestContext,
  bannerHtml: string,
  credential: ReturnType<typeof browserLinkCredentialParams>,
): Promise<void> {
  const { url, res, deps, queryContext } = ctx;
  const query = url.searchParams.get("q") ?? "";
  if (query.length === 0) {
    sendHtml(res, 200, renderSearchResultsHtml("", { results: [] }, bannerHtml, credential));
    return;
  }
  // Same cap POST /wiki/api/search's parseSearchRequestBody enforces
  // (json-api.ts's MAX_SEARCH_QUERY_LENGTH) — this display route calls the
  // exact same WikiContent.search/HyDE path underneath, so leaving it
  // uncapped would let an oversized query bypass the cost guard by simply
  // using this route instead of the JSON API.
  if (query.length > MAX_SEARCH_QUERY_LENGTH) {
    sendJson(res, 400, { error: "invalid_argument" });
    return;
  }
  const results = await runSearch(deps, { query }, queryContext);
  sendHtml(res, 200, renderSearchResultsHtml(query, results, bannerHtml, credential));
}

async function handleDisplayAnswer(
  ctx: AuthenticatedRequestContext,
  bannerHtml: string,
  credential: ReturnType<typeof browserLinkCredentialParams>,
): Promise<void> {
  const { url, res, deps, queryContext } = ctx;
  const query = url.searchParams.get("q") ?? "";
  if (query.length === 0) {
    sendHtml(res, 200, renderAnswerResultHtml("", { status: "no_results" }, bannerHtml, credential));
    return;
  }
  // Same cap POST /wiki/api/answer's parseAnswerRequestBody enforces
  // (json-api.ts's MAX_ANSWER_QUERY_LENGTH) — this display route calls the
  // exact same WikiContent.answer/LLM-synthesis path underneath, so
  // leaving it uncapped would let an oversized query bypass the cost
  // guard by simply using this route instead of the JSON API.
  if (query.length > MAX_ANSWER_QUERY_LENGTH) {
    sendJson(res, 400, { error: "invalid_argument" });
    return;
  }
  const result = await runAnswer(deps, { query }, queryContext);
  sendHtml(res, 200, renderAnswerResultHtml(query, result, bannerHtml, credential));
}

async function renderPageOrRedirect(
  res: ServerResponse,
  deps: WikiServerDeps,
  slug: string,
  queryContext: Awaited<ReturnType<typeof resolveWikiRequest>>,
  bannerHtml: string,
  credential: ReturnType<typeof browserLinkCredentialParams>,
): Promise<void> {
  const result = await lookupPage(deps, slug, queryContext);
  if (result.kind === "page") {
    sendHtml(res, 200, renderPageHtml(result.page, bannerHtml, credential));
  } else if (result.kind === "redirect") {
    res.writeHead(302, { location: `/wiki/page/${encodeURIComponent(result.newSlug)}${credentialQuerySuffix(credential)}` });
    res.end();
  } else {
    sendHtml(res, 404, renderNotFoundHtml(slug, bannerHtml, credential));
  }
}
