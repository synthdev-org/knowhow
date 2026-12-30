// The real HTTP client against Confluence's write-shaped REST content API
// (docs/plans/plan-complete-wiki.md Phase 5). Mirrors `ConfluenceApiClient`'s
// `FetchImpl`-injection pattern (packages/connectors/confluence/src/
// adapters/confluence-api-client.ts) but is write-shaped, not reused
// directly — the ingestion client is single-method/read-only-shaped.
//
// A future phase's `ConfluenceWriteClient` domain port (docs/plans/
// plan-complete-wiki.md Phase 5's own "New domain ports" — deliberately NOT
// built this phase) will describe this class's public shape as an
// interface `RunConfluenceExport` depends on; this class already implements
// exactly that shape structurally so wiring it up later is additive.
//
// SSRF (docs/plans/plan-complete-wiki.md "Security review" / Phase 5,
// blocking findings):
//   - `deps.isAllowedBaseUrl` (see confluence-base-url-guard.ts) is
//     RE-CHECKED before every outbound call this class makes, never cached
//     from a prior check — mirrors `HttpOidcClient`'s own
//     `isAllowedIssuerHost` re-check discipline exactly, for the identical
//     reason: a validated-at-config-time host could point elsewhere by a
//     later call.
//   - `redirect: "manual"` on every `fetch` call, treating any 3xx/
//     `opaqueredirect` response as a hard failure — WITHOUT this, a
//     same-host redirect could steer the real request somewhere the
//     pre-connect `isAllowedBaseUrl` check never validated. The first draft
//     of this plan claimed to mirror `issuer-host-guard.ts`'s mitigation
//     but omitted this half of it; fixed here.
//
// Timeout: an `AbortController`-based request timeout on every call,
// mirroring the EXACT pattern `packages/accounts/src/adapters/http/
// oidc-client-http.ts` and `packages/licensing/src/adapters/http/
// http-license-check-client.ts` already both use (an established,
// twice-precedented convention in this codebase). Necessary here so one
// tenant's hung Confluence call can never block every other tenant's
// scheduled export for the same tick indefinitely (docs/plans/
// plan-complete-wiki.md Phase 5's own reasoning, re: Phase 6's
// per-tenant-serialized scheduler).
//
// NEVER LOGS THE TOKEN (docs/plans/plan-complete-wiki.md "Security review",
// a `plan-review` finding, pass 2): every classified failure's message
// excludes the `Authorization` header, the raw bearer token, and any raw
// upstream response body. This class never reads a failed response's body
// at all (classify-confluence-write-error.ts's own header comment: the
// classifiers accept only `status`/`retryAfterHeader`), and the
// `Authorization` header value is never interpolated into any thrown
// message or log line anywhere in this file —
// `confluence-write-client.test.ts`'s "never logs the token" case asserts
// this directly against a simulated 401/403 failure.
import { classifyConfluenceWriteHttpError, classifyConfluenceWriteNetworkError, ConfluenceWriteError } from "../../../domain/classify-confluence-write-error.js";
import type { IsAllowedConfluenceBaseUrl } from "./confluence-base-url-guard.js";

export interface ConfluencePageRef {
  readonly id: string;
  readonly version: number;
}

export type FetchImpl = typeof fetch;

export interface ConfluenceWriteClientDeps {
  readonly baseUrl: string;
  readonly apiToken: string;
  /** Re-checked before every call — see this file's header comment. */
  readonly isAllowedBaseUrl: IsAllowedConfluenceBaseUrl;
  /** Milliseconds before an outbound call is aborted (see this file's
   *  header comment for the precedent this mirrors). */
  readonly timeoutMs: number;
  /** Defaults to the platform global `fetch`; injected so tests can
   *  substitute a scripted stub without any network I/O (mirrors
   *  `ConfluenceApiClient`'s own `fetchImpl` convention). */
  readonly fetchImpl?: FetchImpl;
}

interface ConfluenceContentApiPayload {
  readonly id: string;
  readonly version?: { readonly number?: number };
}

interface ConfluenceSearchApiPayload {
  readonly results: readonly ConfluenceContentApiPayload[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toPageRef(payload: unknown): ConfluencePageRef {
  if (!isRecord(payload) || typeof payload.id !== "string" || !isRecord(payload.version) || typeof payload.version.number !== "number") {
    throw new ConfluenceWriteError("permanent", "Confluence write request failed: malformed response body");
  }
  return { id: payload.id, version: payload.version.number };
}

export class ConfluenceWriteClient {
  constructor(private readonly deps: ConfluenceWriteClientDeps) {}

  async findPageByTitle(spaceKey: string, title: string): Promise<ConfluencePageRef | null> {
    const url = await this.authorizedUrl("/rest/api/content");
    url.searchParams.set("spaceKey", spaceKey);
    url.searchParams.set("title", title);
    url.searchParams.set("expand", "version");

    const response = await this.request(url, { method: "GET" });
    const body = (await this.parseJson(response)) as ConfluenceSearchApiPayload;
    if (!isRecord(body) || !Array.isArray((body as { results?: unknown }).results)) {
      throw new ConfluenceWriteError("permanent", "Confluence write request failed: malformed search response body");
    }
    const [first] = body.results;
    return first === undefined ? null : toPageRef(first);
  }

  async createPage(spaceKey: string, parentId: string, title: string, storageHtml: string): Promise<ConfluencePageRef> {
    const url = await this.authorizedUrl("/rest/api/content");
    const response = await this.request(url, {
      method: "POST",
      body: JSON.stringify({
        type: "page",
        title,
        space: { key: spaceKey },
        ancestors: [{ id: parentId }],
        body: { storage: { value: storageHtml, representation: "storage" } },
      }),
    });
    return toPageRef(await this.parseJson(response));
  }

  async updatePage(pageId: string, title: string, storageHtml: string, version: number): Promise<ConfluencePageRef> {
    const url = await this.authorizedUrl(`/rest/api/content/${encodeURIComponent(pageId)}`);
    const response = await this.request(url, {
      method: "PUT",
      body: JSON.stringify({
        id: pageId,
        type: "page",
        title,
        version: { number: version },
        body: { storage: { value: storageHtml, representation: "storage" } },
      }),
    });
    return toPageRef(await this.parseJson(response));
  }

  /** Parses `deps.baseUrl` + `path`, re-checks `isAllowedBaseUrl` against
   *  it (never cached — see this file's header comment), and throws a
   *  classified error rather than an invalid-URL exception if `baseUrl`
   *  itself is malformed.
   *
   *  `path` is APPENDED to `base`'s existing pathname, never resolved
   *  against it as an absolute-path reference: `new URL(path, base)` with a
   *  leading-slash `path` (which every call site here passes) replaces
   *  `base`'s entire pathname per the WHATWG URL spec rather than extending
   *  it — silently dropping any context path a real Confluence Cloud base
   *  URL includes (e.g. `https://acme.atlassian.net/wiki`, the base URL an
   *  admin would actually copy from their browser) and sending every write
   *  request to the wrong host path (bug found by iteration-9 bug-hunting,
   *  2026-09-05). */
  private async authorizedUrl(path: string): Promise<URL> {
    let base: URL;
    try {
      base = new URL(this.deps.baseUrl);
    } catch {
      throw new ConfluenceWriteError("permanent", "Confluence write request blocked: baseUrl is not a valid URL");
    }
    if (!(await this.deps.isAllowedBaseUrl(base))) {
      throw new ConfluenceWriteError("permanent", "Confluence write request blocked: baseUrl not allowed");
    }
    const joinedPath = `${base.pathname.replace(/\/$/, "")}${path}`;
    // Concatenated, not resolved against base: a path starting "//" would be read as another host.
    return new URL(base.origin + joinedPath);
  }

  private async request(url: URL, init: { method: string; body?: string }): Promise<Response> {
    const fetchImpl = this.deps.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.deps.timeoutMs);

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: init.method,
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${this.deps.apiToken}`,
          Accept: "application/json",
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: init.body,
        signal: controller.signal,
      });
    } catch (error) {
      // Network error, DNS failure, or AbortController firing on timeout —
      // never left hanging past deps.timeoutMs.
      throw classifyConfluenceWriteNetworkError(error);
    } finally {
      clearTimeout(timer);
    }

    // `redirect: "manual"` — Node's fetch (undici) surfaces a same- or
    // cross-origin redirect as either an opaque `"opaqueredirect"` response
    // type OR a literal 3xx status, depending on context; treat BOTH as a
    // hard failure, never follow (see this file's header comment).
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      throw new ConfluenceWriteError("permanent", "Confluence write request blocked: unexpected redirect response");
    }

    if (!response.ok) {
      // Deliberately never reads the response body here — see this file's
      // header comment ("never logs the token" / never echoes raw upstream
      // response body either).
      throw classifyConfluenceWriteHttpError(response.status, response.headers.get("retry-after"));
    }

    return response;
  }

  private async parseJson(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw new ConfluenceWriteError("permanent", "Confluence write request failed: response body was not valid JSON");
    }
  }
}
