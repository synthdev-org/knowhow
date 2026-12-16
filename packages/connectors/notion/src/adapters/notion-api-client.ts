// The HTTP side: auth, the pinned API version, pacing and error typing.
import { classifyHttpError, classifyNetworkError } from "../domain/classify-error.js";

export type FetchImpl = typeof fetch;

export interface Timing {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const SYSTEM_TIMING: Timing = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const NOTION_VERSION = "2026-03-11";
const BASE_URL = "https://api.notion.com";
const TIMEOUT_MS = 30_000;
/** About 171 requests a minute, under Notion's limit of 180. */
const REQUEST_INTERVAL_MS = 350;

/** Spaces request starts. One per token, because Notion limits per connection. */
export class Pacer {
  private next = 0;

  constructor(private readonly timing: Timing) {}

  async wait(): Promise<void> {
    const now = this.timing.now();
    const at = Math.max(now, this.next);
    this.next = at + REQUEST_INTERVAL_MS;
    if (at > now) await this.timing.sleep(at - now);
  }
}

export class NotionApiClient {
  constructor(
    private readonly apiToken: string,
    private readonly pacer: Pacer,
    private readonly fetchImpl: FetchImpl = fetch,
  ) {}

  /** GET, or POST when there is a body (only data source queries have one).
   *  `undefined` means 404; every other failure throws a `ConnectorError`. */
  async request<T>(path: string, body?: unknown): Promise<T | undefined> {
    await this.pacer.wait();

    let response: Response;
    try {
      response = await this.fetchImpl(`${BASE_URL}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          "Notion-Version": NOTION_VERSION,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw classifyNetworkError(error, path);
    }

    if (response.status === 404) return undefined;
    if (!response.ok) throw classifyHttpError(response.status, response.headers.get("retry-after"), path);

    try {
      return (await response.json()) as T;
    } catch (error) {
      throw classifyNetworkError(error, path);
    }
  }
}
