// GitHub issue/PR API JSON -> SourceDocument mapping (spec-connectors.md "The
// four v1 connectors" table; task brief's per-source decisions: "Document =
// issue/PR/discussion + its comments", `sourceId = repo#type/number`,
// `asserted_at = item's updated_at`, `format = 'markdown'`). Pure function,
// no I/O — unit-tested directly against recorded issue/comment payloads.
//
// `SourceDocument` is imported from `@knowhow/connectors-runtime` (never
// redeclared — the same reuse-not-redeclare rule the SPI's own
// `DocumentFormat` re-export follows), since this module has a module-graph
// edge only to connectors-runtime, never to indexing directly.
//
// JUDGMENT CALL (documented in this stage's final report): GitHub's REST
// `issues` endpoint returns BOTH issues and pull requests (a PR carries a
// `pull_request` key; a plain issue omits it) — this module treats both
// uniformly, distinguishing them only via `githubItemType`, which is what
// lets one mapping function (and one connector) cover both rows of the
// per-source decisions table without a second code path. GitHub
// "discussions" (a separate GraphQL-only API, distinct from the REST
// issues/PRs endpoint this connector uses) are NOT implemented in this v1
// slice — see this stage's final report for why that's a scoping call, not
// an oversight.
import type { SourceDocument } from "@knowhow/connectors-runtime";

export interface GitHubUserApiPayload {
  readonly login: string;
}

/** The subset of GitHub's `GET /repos/{owner}/{repo}/issues` response shape
 *  this connector actually reads. Other fields the real API returns
 *  (labels, assignees, milestone, reactions, ...) are ignored — deliberately
 *  narrow, not a full API client model. */
export interface GitHubIssueApiPayload {
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  readonly html_url: string;
  /** `'open' | 'closed'` — closed items stay part of the live set (GitHub
   *  never reports them as deleted); only actual removal is a deletion,
   *  caught by the whole-source sweep, never by this field. */
  readonly state: string;
  /** The item's own last-modified timestamp — becomes `assertedAt`
   *  (task brief: "asserted_at = item's updated_at"), never `now()`. */
  readonly updated_at: string;
  /** Comment COUNT, not the comments themselves — GitHub's issues-listing
   *  endpoint never inlines comment bodies; a separate request per issue
   *  fetches them (see `github-api-client.ts`). */
  readonly comments: number;
  readonly user?: GitHubUserApiPayload | null;
  /** Presence (any shape, including `{}`) means this item is a pull
   *  request, not a plain issue — GitHub's own convention for this
   *  endpoint. */
  readonly pull_request?: unknown;
}

export interface GitHubCommentApiPayload {
  readonly body: string | null;
  readonly created_at: string;
  readonly user?: GitHubUserApiPayload | null;
}

export type GitHubItemType = "issue" | "pull";

export function githubItemType(issue: GitHubIssueApiPayload): GitHubItemType {
  return issue.pull_request ? "pull" : "issue";
}

export function mapGitHubIssueToSourceDocument(
  issue: GitHubIssueApiPayload,
  comments: readonly GitHubCommentApiPayload[],
  repoFullName: string,
): SourceDocument {
  const type = githubItemType(issue);

  return {
    // BARE per-repo-qualified id — see spi.ts's `SourceDocument.sourceId`
    // doc: bare means "not instance-qualified" (the runtime does that with
    // `connector_instance`), but repo qualification lives HERE, in the
    // connector, because github issue/PR NUMBERS restart per repository —
    // two repos in the same instance would otherwise collide on "#issue/1".
    sourceId: `${repoFullName}#${type}/${issue.number}`,
    sourceUrl: issue.html_url,
    title: issue.title,
    content: renderTranscript(issue, comments),
    format: "markdown",
    assertedAt: issue.updated_at,
    metadata: {
      repo: repoFullName,
      type,
      number: issue.number,
      state: issue.state,
      commentCount: issue.comments,
    },
  };
}

/** Renders the issue/PR body plus every comment as one speaker-attributed
 *  markdown transcript — this connector's only normalization job (no
 *  chunking, no enrichment; those belong to indexing/enrichment). Mirrors
 *  the shape spec-connectors.md prescribes for Slack's thread transcripts,
 *  applied here to a GitHub conversation instead. */
function renderTranscript(issue: GitHubIssueApiPayload, comments: readonly GitHubCommentApiPayload[]): string {
  const author = issue.user?.login ?? "unknown";
  const sections = [`# ${issue.title}\n\n**${author}**:\n\n${issue.body ?? "_(no description)_"}`];

  for (const comment of comments) {
    const commentAuthor = comment.user?.login ?? "unknown";
    sections.push(`---\n\n**${commentAuthor}** (${comment.created_at}):\n\n${comment.body ?? "_(empty comment)_"}`);
  }

  return sections.join("\n\n");
}
