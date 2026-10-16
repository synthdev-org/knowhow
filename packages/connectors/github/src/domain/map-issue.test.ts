import { describe, expect, it } from "vitest";

import {
  githubItemType,
  mapGitHubIssueToSourceDocument,
  type GitHubCommentApiPayload,
  type GitHubIssueApiPayload,
  type GitHubReviewApiPayload,
} from "./map-issue.js";

function issue(overrides: Partial<GitHubIssueApiPayload> = {}): GitHubIssueApiPayload {
  return {
    number: 42,
    title: "Something is broken",
    body: "It broke.",
    html_url: "https://github.com/acme/widgets/issues/42",
    state: "open",
    updated_at: "2026-06-01T10:00:00.000Z",
    comments: 0,
    user: { login: "alice" },
    ...overrides,
  };
}

function comment(overrides: Partial<GitHubCommentApiPayload> = {}): GitHubCommentApiPayload {
  return {
    body: "Confirmed, reproduced.",
    created_at: "2026-06-01T11:00:00.000Z",
    user: { login: "bob" },
    ...overrides,
  };
}

function review(overrides: Partial<GitHubReviewApiPayload> = {}): GitHubReviewApiPayload {
  return {
    body: "Please extract this into a helper.",
    submitted_at: "2026-06-01T12:00:00.000Z",
    state: "CHANGES_REQUESTED",
    user: { login: "carol" },
    ...overrides,
  };
}

describe("githubItemType", () => {
  it("classifies an item with no pull_request key as 'issue'", () => {
    expect(githubItemType(issue())).toBe("issue");
  });

  it("classifies an item carrying a pull_request key (even an empty object) as 'pull'", () => {
    expect(githubItemType(issue({ pull_request: {} }))).toBe("pull");
  });
});

describe("mapGitHubIssueToSourceDocument", () => {
  it("qualifies sourceId with the repo full name and 'issue' type (repo#issue/number)", () => {
    const result = mapGitHubIssueToSourceDocument(issue({ number: 42 }), [], "acme/widgets");

    expect(result.sourceId).toBe("acme/widgets#issue/42");
  });

  it("qualifies sourceId with 'pull' type for a pull request", () => {
    const result = mapGitHubIssueToSourceDocument(issue({ number: 7, pull_request: {} }), [], "acme/widgets");

    expect(result.sourceId).toBe("acme/widgets#pull/7");
  });

  it("derives assertedAt from the item's own updated_at, not now()", () => {
    const result = mapGitHubIssueToSourceDocument(
      issue({ updated_at: "2026-05-15T08:00:00.000Z" }),
      [],
      "acme/widgets",
    );

    expect(result.assertedAt).toBe("2026-05-15T08:00:00.000Z");
  });

  it("always declares format 'markdown' (the handshake with indexing's Chunker)", () => {
    const result = mapGitHubIssueToSourceDocument(issue(), [], "acme/widgets");

    expect(result.format).toBe("markdown");
  });

  it("carries html_url as sourceUrl and title verbatim", () => {
    const result = mapGitHubIssueToSourceDocument(issue(), [], "acme/widgets");

    expect(result.sourceUrl).toBe("https://github.com/acme/widgets/issues/42");
    expect(result.title).toBe("Something is broken");
  });

  it("carries repo, type, number, state, and comment count in metadata, nothing load-bearing", () => {
    const result = mapGitHubIssueToSourceDocument(issue({ state: "closed", comments: 3 }), [], "acme/widgets");

    expect(result.metadata).toEqual({ repo: "acme/widgets", type: "issue", number: 42, state: "closed", commentCount: 3 });
  });

  it("renders the issue body and every comment into one speaker-attributed markdown transcript", () => {
    const result = mapGitHubIssueToSourceDocument(
      issue({ title: "Bug", body: "It broke." }),
      [comment({ user: { login: "bob" }, created_at: "2026-06-01T11:00:00.000Z", body: "Confirmed." })],
      "acme/widgets",
    );

    expect(result.content).toContain("# Bug");
    expect(result.content).toContain("**alice**");
    expect(result.content).toContain("It broke.");
    expect(result.content).toContain("**bob** (2026-06-01T11:00:00.000Z)");
    expect(result.content).toContain("Confirmed.");
  });

  it("preserves comment order in the rendered transcript", () => {
    const result = mapGitHubIssueToSourceDocument(
      issue(),
      [comment({ body: "first" }), comment({ body: "second" })],
      "acme/widgets",
    );

    expect(result.content.indexOf("first")).toBeLessThan(result.content.indexOf("second"));
  });

  it("falls back to placeholder text for a null issue body", () => {
    const result = mapGitHubIssueToSourceDocument(issue({ body: null }), [], "acme/widgets");

    expect(result.content).toContain("(no description)");
  });

  it("falls back to placeholder text for a null comment body", () => {
    const result = mapGitHubIssueToSourceDocument(issue(), [comment({ body: null })], "acme/widgets");

    expect(result.content).toContain("(empty comment)");
  });

  it("attributes an anonymous author/commenter as 'unknown' when the API omits the user", () => {
    const result = mapGitHubIssueToSourceDocument(issue({ user: null }), [comment({ user: null })], "acme/widgets");

    expect(result.content).toContain("**unknown**:");
    expect(result.content).toContain("**unknown** (");
  });

  it("includes PR review (inline diff) comments in the transcript, not just issue-style comments", () => {
    const result = mapGitHubIssueToSourceDocument(
      issue({ pull_request: {} }),
      [],
      "acme/widgets",
      [comment({ user: { login: "carol" }, body: "nit: rename this variable" })],
    );

    expect(result.content).toContain("**carol**");
    expect(result.content).toContain("nit: rename this variable");
  });

  it("includes a PR review's own body, labeled with its verdict state", () => {
    const result = mapGitHubIssueToSourceDocument(issue({ pull_request: {} }), [], "acme/widgets", [], [review()]);

    expect(result.content).toContain("**carol**");
    expect(result.content).toContain("CHANGES_REQUESTED");
    expect(result.content).toContain("Please extract this into a helper.");
  });

  it("omits a review with no body text (a bare approval carries no content worth indexing)", () => {
    const result = mapGitHubIssueToSourceDocument(
      issue({ pull_request: {} }),
      [],
      "acme/widgets",
      [],
      [review({ body: null }), review({ body: "" })],
    );

    expect(result.content).not.toContain("carol");
  });

  it("omits an unsubmitted (PENDING) review, which is never visible to anyone but its own author", () => {
    const result = mapGitHubIssueToSourceDocument(
      issue({ pull_request: {} }),
      [],
      "acme/widgets",
      [],
      [review({ submitted_at: null, state: "PENDING" })],
    );

    expect(result.content).not.toContain("carol");
  });

  it("merges issue comments, review comments, and reviews into one chronologically ordered transcript", () => {
    const result = mapGitHubIssueToSourceDocument(
      issue({ pull_request: {} }),
      [comment({ user: { login: "alice-commenter" }, created_at: "2026-06-01T13:00:00.000Z", body: "third" })],
      "acme/widgets",
      [comment({ user: { login: "dave" }, created_at: "2026-06-01T11:00:00.000Z", body: "first" })],
      [review({ submitted_at: "2026-06-01T12:00:00.000Z", body: "second" })],
    );

    const firstIdx = result.content.indexOf("first");
    const secondIdx = result.content.indexOf("second");
    const thirdIdx = result.content.indexOf("third");
    expect(firstIdx).toBeLessThan(secondIdx);
    expect(secondIdx).toBeLessThan(thirdIdx);
  });

  it("never fetches or renders review content for a plain issue (reviewComments/reviews default to empty)", () => {
    const result = mapGitHubIssueToSourceDocument(issue(), [], "acme/widgets");

    expect(result.content).not.toContain("review:");
  });
});

describe("mapGitHubIssueToSourceDocument determinism (WS7 skip-unchanged)", () => {
  it("maps the same issue twice to deep-equal title/sourceUrl/metadata", () => {
    const i = issue();
    const c = [comment()];
    const a = mapGitHubIssueToSourceDocument(i, c, "acme/widgets");
    const b = mapGitHubIssueToSourceDocument(structuredClone(i), structuredClone(c), "acme/widgets");

    expect({ title: a.title, sourceUrl: a.sourceUrl, metadata: a.metadata }).toEqual({
      title: b.title,
      sourceUrl: b.sourceUrl,
      metadata: b.metadata,
    });
  });
});
