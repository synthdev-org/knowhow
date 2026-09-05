// The real HTTP client against GitHub's REST API (`/repos/{owner}/{repo}/
// issues` for the issue/PR listing, `/repos/{owner}/{repo}/issues/{number}/
// comments` for a single item's comments). This is the module's only piece
// of literal infrastructure (architecture rule 2 — infra depends on domain,
// domain never on infra): `../domain/*` holds every pure mapping/
// classification rule; this file's only job is making the HTTP call and
// handing the classification functions whatever they need.
//
// Uses the platform's global `fetch`/`Response` (Node >=20, this repo's
// pinned engine, same choice `confluence-api-client.ts` made) rather than
// adding an external HTTP client dependency. `fetchImpl` is still injected
// (not called as a bare global) so tests can substitute a scripted stub with
// no network I/O.
import { classifyHttpError, classifyNetworkError } from "../domain/classify-error.js";
import type { GitHubCommentApiPayload, GitHubIssueApiPayload, GitHubReviewApiPayload } from "../domain/map-issue.js";

export type FetchImpl = typeof fetch;

export interface ListIssuesOptions {
  /** `null` => no lower bound, i.e. a full/live enumeration (`fetchAll`);
   *  omitted from the request entirely rather than sent as a literal
   *  string "null". */
  readonly since: string | null;
  readonly page: number;
  readonly perPage: number;
}

export interface ListIssuesPage {
  readonly issues: readonly GitHubIssueApiPayload[];
  readonly hasMore: boolean;
}

/** GitHub's own `per_page` ceiling for this endpoint. */
export const GITHUB_MAX_PAGE_SIZE = 100;

export class GitHubApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiToken: string,
    private readonly fetchImpl: FetchImpl = fetch,
  ) {}

  /**
   * One page of `GET /repos/{repo}/issues`. `state=all` always — a closed
   * issue/PR stays part of the live set (only outright removal, caught by
   * the whole-source sweep, is a deletion); `sort=updated&direction=asc`
   * keeps `updated_at` monotonically non-decreasing across a page sequence,
   * which is what makes a hi-water-mark cursor valid the same way
   * Confluence's `order by lastModified asc` does.
   */
  async listIssuesPage(repoFullName: string, opts: ListIssuesOptions): Promise<ListIssuesPage> {
    const url = new URL(`${this.baseUrl}/repos/${repoFullName}/issues`);
    url.searchParams.set("state", "all");
    url.searchParams.set("sort", "updated");
    url.searchParams.set("direction", "asc");
    url.searchParams.set("page", String(opts.page));
    url.searchParams.set("per_page", String(opts.perPage));
    if (opts.since !== null) {
      url.searchParams.set("since", opts.since);
    }

    const response = await this.request(url);
    const issues = (await response.json()) as GitHubIssueApiPayload[];
    return { issues, hasMore: parseHasNext(response.headers.get("link")) };
  }

  /**
   * All comments for one issue/PR. JUDGMENT CALL (documented in this
   * stage's final report): fetched as a single page at the API's own
   * maximum `per_page` (100) rather than followed through its own Link-
   * header pagination — acceptable for v1 given typical issue-comment
   * volumes; a thread with more than 100 comments would only index its
   * first 100, a known v1 limitation, not a silent bug.
   */
  async listComments(repoFullName: string, issueNumber: number): Promise<readonly GitHubCommentApiPayload[]> {
    const url = new URL(`${this.baseUrl}/repos/${repoFullName}/issues/${issueNumber}/comments`);
    url.searchParams.set("per_page", String(GITHUB_MAX_PAGE_SIZE));

    const response = await this.request(url);
    return (await response.json()) as GitHubCommentApiPayload[];
  }

  /**
   * All inline diff (review) comments for one pull request. Same JUDGMENT
   * CALL as `listComments`: a single page at the API's own maximum
   * `per_page`, not followed through its own Link-header pagination.
   * `/issues/{number}/comments` (above) never includes these — GitHub keeps
   * PR review comments on a wholly separate endpoint.
   */
  async listReviewComments(repoFullName: string, pullNumber: number): Promise<readonly GitHubCommentApiPayload[]> {
    const url = new URL(`${this.baseUrl}/repos/${repoFullName}/pulls/${pullNumber}/comments`);
    url.searchParams.set("per_page", String(GITHUB_MAX_PAGE_SIZE));

    const response = await this.request(url);
    return (await response.json()) as GitHubCommentApiPayload[];
  }

  /**
   * All submitted reviews (approve/request-changes/comment verdicts, each
   * with its own optional body) for one pull request. Same single-page
   * JUDGMENT CALL as `listComments`/`listReviewComments`.
   */
  async listReviews(repoFullName: string, pullNumber: number): Promise<readonly GitHubReviewApiPayload[]> {
    const url = new URL(`${this.baseUrl}/repos/${repoFullName}/pulls/${pullNumber}/reviews`);
    url.searchParams.set("per_page", String(GITHUB_MAX_PAGE_SIZE));

    const response = await this.request(url);
    return (await response.json()) as GitHubReviewApiPayload[];
  }

  private async request(url: URL): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          Accept: "application/vnd.github+json",
        },
      });
    } catch (error) {
      throw classifyNetworkError(error);
    }

    if (!response.ok) {
      const body = await response.text().catch(() => undefined);
      throw classifyHttpError(
        response.status,
        {
          retryAfter: response.headers.get("retry-after"),
          rateLimitRemaining: response.headers.get("x-ratelimit-remaining"),
          rateLimitReset: response.headers.get("x-ratelimit-reset"),
        },
        body,
      );
    }

    return response;
  }
}

/** GitHub signals "more pages" via the `Link` response header
 *  (`<url>; rel="next", <url>; rel="last"`), never a body field — absent
 *  entirely on the terminal page. */
function parseHasNext(linkHeader: string | null): boolean {
  if (!linkHeader) return false;
  return linkHeader.split(",").some((part) => part.includes('rel="next"'));
}
