// The real HTTP client against Slack's Web API (`conversations.history`,
// `conversations.replies`, `users.info`). This is the module's only piece of
// literal infrastructure (architecture rule 2 — infra depends on domain,
// domain never on infra): `../domain/*` holds every pure mapping/
// classification rule; this file's only job is making the HTTP call and
// handing the classification function whatever it needs.
//
// Uses the platform's global `fetch` (mirrors confluence/'s
// `confluence-api-client.ts` — Node >=20, this repo's pinned engine — no
// third-party HTTP client dependency added). `fetchImpl` is still injected
// (not called as a bare global) so tests can substitute a scripted stub with
// no network I/O.
import { classifyNetworkError, classifySlackApiError, type SlackApiErrorBody } from "../domain/classify-error.js";
import type { SlackMessageApiPayload } from "../domain/slack-message.js";

export type FetchImpl = typeof fetch;

export interface SlackHistoryPage {
  readonly messages: readonly SlackMessageApiPayload[];
  readonly hasMore: boolean;
  /** `null` once `hasMore` is `false` — nothing left to page through. */
  readonly nextCursor: string | null;
}

interface SlackHistoryResponseBody extends SlackApiErrorBody {
  readonly messages?: readonly SlackMessageApiPayload[];
  readonly has_more?: boolean;
  readonly response_metadata?: { readonly next_cursor?: string };
}

interface SlackUserInfoResponseBody extends SlackApiErrorBody {
  readonly user?: {
    readonly real_name?: string;
    readonly profile?: { readonly display_name?: string; readonly real_name?: string };
  };
}

const SLACK_API_BASE_URL = "https://slack.com/api";

export class SlackApiClient {
  constructor(
    private readonly botToken: string,
    private readonly fetchImpl: FetchImpl = fetch,
  ) {}

  /** One page of `conversations.history` for a channel. `oldest`/`latest`
   *  bound the Slack `ts` range (both optional, Slack-`ts`-string form);
   *  `cursor` is Slack's own pagination token from a prior page. */
  async history(
    channel: string,
    opts: { readonly oldest?: string | null; readonly latest?: string | null; readonly cursor?: string | null; readonly limit: number },
  ): Promise<SlackHistoryPage> {
    return this.callPaged("conversations.history", {
      channel,
      oldest: opts.oldest ?? undefined,
      latest: opts.latest ?? undefined,
      cursor: opts.cursor ?? undefined,
      limit: opts.limit,
    });
  }

  /** One page of `conversations.replies` for one thread — includes the root
   *  message plus replies. Callers loop this to `hasMore: false` to assemble
   *  a COMPLETE thread before mapping it to a document. */
  async replies(channel: string, threadTs: string, cursor: string | null, limit: number): Promise<SlackHistoryPage> {
    return this.callPaged("conversations.replies", { channel, ts: threadTs, cursor: cursor ?? undefined, limit });
  }

  /** Resolves a display name for a Slack user id, or `null` if the lookup
   *  itself failed in a way that shouldn't abort the whole sync (an unknown/
   *  deactivated user, a missing scope, a rate limit on `users.info`, or a
   *  network blip all fall back to the raw id at the render-transcript
   *  layer, never a hard failure — a display name is cosmetic, not
   *  load-bearing content, so a `ConnectorError` here must be swallowed
   *  rather than propagated and abort the whole channel sync). */
  async userDisplayName(userId: string): Promise<string | null> {
    let body: SlackUserInfoResponseBody;
    try {
      body = await this.call<SlackUserInfoResponseBody>("users.info", { user: userId });
    } catch {
      return null;
    }
    return body.user?.profile?.display_name || body.user?.profile?.real_name || body.user?.real_name || null;
  }

  private async callPaged(
    method: string,
    params: Record<string, string | number | undefined>,
  ): Promise<SlackHistoryPage> {
    const body = await this.call<SlackHistoryResponseBody>(method, params);
    const hasMore = Boolean(body.has_more);
    return {
      messages: body.messages ?? [],
      hasMore,
      nextCursor: hasMore ? (body.response_metadata?.next_cursor ?? null) : null,
    };
  }

  private async call<TBody extends SlackApiErrorBody>(
    method: string,
    params: Record<string, string | number | undefined>,
  ): Promise<TBody> {
    const url = new URL(`${SLACK_API_BASE_URL}/${method}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: { Authorization: `Bearer ${this.botToken}` },
      });
    } catch (error) {
      throw classifyNetworkError(error);
    }

    const text = await response.text();
    let parsed: TBody;
    try {
      parsed = JSON.parse(text) as TBody;
    } catch {
      throw classifySlackApiError(response.status, response.headers.get("retry-after"));
    }

    if (!response.ok || !parsed.ok) {
      throw classifySlackApiError(response.status, response.headers.get("retry-after"), parsed);
    }

    return parsed;
  }
}
