// The real HTTP client against Confluence's CQL content-search REST
// endpoint. This is the module's only piece of literal infrastructure
// (architecture rule 2 — infra depends on domain, domain never on infra):
// `../domain/*` holds every pure mapping/classification rule; this file's
// only job is making the HTTP call and handing the classification functions
// whatever they need.
//
// Uses the platform's global `fetch`/`Response` (Node >=20, this repo's
// pinned engine — see package.json) rather than adding an external HTTP
// client dependency. JUDGMENT CALL (documented in this stage's final
// report): a real HTTP client requirement is satisfied by the runtime's own
// built-in fetch implementation, so no third-party dependency is added to
// this package. `fetchImpl` is still injected (not called as a bare global)
// so tests can substitute a scripted stub without any network I/O.
import { classifyHttpError, classifyNetworkError } from "../domain/classify-error.js";
import type { ConfluencePageApiPayload } from "../domain/map-page.js";

export interface ConfluenceSearchResponse {
  readonly results: readonly ConfluencePageApiPayload[];
  readonly size: number;
  readonly start: number;
  readonly limit: number;
  readonly _links?: {
    readonly next?: string;
  };
}

export type FetchImpl = typeof fetch;

export class ConfluenceApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiToken: string,
    private readonly fetchImpl: FetchImpl = fetch,
    // Atlassian Cloud (`*.atlassian.net`) API tokens authenticate via HTTP
    // Basic auth over the account email + token, never a bare Bearer token
    // (that shape is Confluence Data Center/Server's PAT auth only) — a
    // Cloud token sent as Bearer is rejected with a 403. `email` is the
    // discriminator: present -> Basic (Cloud), absent -> Bearer (Data
    // Center/Server), so existing Data Center configs are unaffected.
    private readonly email?: string,
  ) {}

  /**
   * One page of `/rest/api/content/search`. Throws a classified
   * `ConnectorError` — never a raw `Error`/fetch rejection — on any
   * non-2xx response or network failure, per spec-connectors.md's error
   * contract.
   */
  async searchContent(cql: string, start: number, limit: number): Promise<ConfluenceSearchResponse> {
    const url = new URL(`${this.baseUrl}/rest/api/content/search`);
    url.searchParams.set("cql", cql);
    url.searchParams.set("start", String(start));
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("expand", "body.storage,version,space");

    const authorization =
      this.email === undefined ? `Bearer ${this.apiToken}` : `Basic ${Buffer.from(`${this.email}:${this.apiToken}`).toString("base64")}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          Authorization: authorization,
          Accept: "application/json",
        },
      });
    } catch (error) {
      throw classifyNetworkError(error);
    }

    if (!response.ok) {
      const body = await response.text().catch(() => undefined);
      throw classifyHttpError(response.status, response.headers.get("retry-after"), body);
    }

    return (await response.json()) as ConfluenceSearchResponse;
  }
}
