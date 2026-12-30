// Shared scripted-`fetch` test helpers for this module's own test files
// (mirrors connectors/runtime's `app/test-support.ts` and confluence's
// `confluence-test-support.ts` naming/pattern). NOT exported from the
// barrel (`index.ts`) — this is a cross-test-file helper internal to the
// github module, not part of its public surface.
import type { GitHubCommentApiPayload, GitHubIssueApiPayload, GitHubReviewApiPayload } from "../domain/map-issue.js";
import type { FetchImpl } from "./github-api-client.js";

export interface ScriptedGitHubPage {
  readonly issues: readonly GitHubIssueApiPayload[];
  readonly hasNext: boolean;
}

/**
 * Keys a scripted `fetch` stub by the `page` query param (mirrors
 * confluence-test-support.ts's `scriptedFetch`, keyed there by Confluence's
 * own offset) — so a resumed request against a FRESH stub genuinely resumes
 * rather than replaying by call count. Also serves the per-issue comments
 * endpoint (keyed by issue number via `commentsByIssue`) and the per-PR
 * review-comments/reviews endpoints (keyed by PR number via
 * `reviewCommentsByPr`/`reviewsByPr`), since a single `GitHubConnector.fetch`
 * call can make any combination of these requests.
 */
const SUB_RESOURCE_PATTERNS: readonly [string, RegExp][] = [
  ["issues/comments", /\/issues\/(\d+)\/comments$/],
  ["pulls/comments", /\/pulls\/(\d+)\/comments$/],
  ["pulls/reviews", /\/pulls\/(\d+)\/reviews$/],
];

/** Payload list for a per-issue/PR sub-resource path, or undefined when the path is none of them. */
function subResource(pathname: string, byKind: Map<string, Record<number, readonly unknown[]>>): readonly unknown[] | undefined {
  for (const [kind, pattern] of SUB_RESOURCE_PATTERNS) {
    const match = pattern.exec(pathname);
    if (match) {
      return byKind.get(kind)?.[Number(match[1])] ?? [];
    }
  }
  return undefined;
}

export function scriptedFetch(
  pagesByPage: Record<number, ScriptedGitHubPage>,
  commentsByIssue: Record<number, readonly GitHubCommentApiPayload[]> = {},
  reviewCommentsByPr: Record<number, readonly GitHubCommentApiPayload[]> = {},
  reviewsByPr: Record<number, readonly GitHubReviewApiPayload[]> = {},
): FetchImpl {
  const fetchImpl: FetchImpl = async (input) => {
    const url = new URL(String(input));

    const sub = subResource(
      url.pathname,
      new Map<string, Record<number, readonly unknown[]>>([
        ["issues/comments", commentsByIssue],
        ["pulls/comments", reviewCommentsByPr],
        ["pulls/reviews", reviewsByPr],
      ]),
    );
    if (sub) {
      return new Response(JSON.stringify(sub), { status: 200, headers: { "content-type": "application/json" } });
    }

    const page = Number(url.searchParams.get("page") ?? "1");
    const scripted = pagesByPage[page];
    if (!scripted) {
      throw new Error(`scriptedFetch: no scripted page for page=${page} (url=${url.toString()})`);
    }

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (scripted.hasNext) {
      headers.link = `<${url.origin}${url.pathname}?page=${page + 1}>; rel="next"`;
    }

    return new Response(JSON.stringify(scripted.issues), { status: 200, headers });
  };
  return fetchImpl;
}

/** Same as `scriptedFetch`, but also records every requested URL so a test
 *  can assert on the query params a request actually sent. */
export function recordingScriptedFetch(
  pagesByPage: Record<number, ScriptedGitHubPage>,
  commentsByIssue: Record<number, readonly GitHubCommentApiPayload[]> = {},
  reviewCommentsByPr: Record<number, readonly GitHubCommentApiPayload[]> = {},
  reviewsByPr: Record<number, readonly GitHubReviewApiPayload[]> = {},
): { fetchImpl: FetchImpl; calls: URL[] } {
  const calls: URL[] = [];
  const inner = scriptedFetch(pagesByPage, commentsByIssue, reviewCommentsByPr, reviewsByPr);
  const fetchImpl: FetchImpl = async (input, init) => {
    calls.push(new URL(String(input)));
    return inner(input, init);
  };
  return { fetchImpl, calls };
}

export function errorFetch(status: number, headers: Record<string, string> = {}): FetchImpl {
  const fetchImpl: FetchImpl = async () => new Response("error", { status, headers });
  return fetchImpl;
}

export function networkErrorFetch(message: string): FetchImpl {
  const fetchImpl: FetchImpl = async () => {
    throw new Error(message);
  };
  return fetchImpl;
}

export function openIssue(overrides: Partial<GitHubIssueApiPayload> = {}): GitHubIssueApiPayload {
  return {
    number: 1,
    title: "Untitled issue",
    body: "issue body",
    html_url: "https://github.com/acme/widgets/issues/1",
    state: "open",
    updated_at: "2026-06-01T10:00:00.000Z",
    comments: 0,
    user: { login: "alice" },
    ...overrides,
  };
}

export function pullRequest(overrides: Partial<GitHubIssueApiPayload> = {}): GitHubIssueApiPayload {
  return {
    ...openIssue(overrides),
    pull_request: {},
    html_url: "https://github.com/acme/widgets/pull/1",
    ...overrides,
  };
}

export function comment(overrides: Partial<GitHubCommentApiPayload> = {}): GitHubCommentApiPayload {
  return {
    body: "comment body",
    created_at: "2026-06-01T10:01:00.000Z",
    user: { login: "bob" },
    ...overrides,
  };
}

export function review(overrides: Partial<GitHubReviewApiPayload> = {}): GitHubReviewApiPayload {
  return {
    body: "Looks good overall, one nit inline.",
    submitted_at: "2026-06-01T10:02:00.000Z",
    state: "APPROVED",
    user: { login: "carol" },
    ...overrides,
  };
}
