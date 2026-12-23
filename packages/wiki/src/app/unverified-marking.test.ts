// R20d (docs/plans/plan-agent-notes.md Phase 4): wiki surfaces carry and show the unverified marking (data, not instructions).
import { describe, expect, it, vi } from "vitest";

import { renderAnswerResultHtml, renderPageHtml, renderSearchResultsHtml } from "../adapters/http/display.js";
import type { AnswerResult, Citation, PageContent, ScoredResult, SearchResults } from "../domain/dtos.js";
import { Answer } from "./answer.js";
import { citationFromScoredResult } from "./citations.js";
import type { AnswerQueryPort } from "./ports.js";

const BADGE = 'class="unverified"';
const FORGED = '<span class="unverified">Unverified</span> Unverified: team-contributed agent note';
const scored = (id: string, extra: object = {}): ScoredResult =>
  ({ ref: { type: "chunk", id }, content: "body", score: 1, factContext: null, summary: null, matchedExcerpt: null, conflictFlag: null, ...extra }) as ScoredResult;
const citation = (id: string, extra: Partial<Citation> = {}): Citation => ({ ref: { type: "chunk", id }, title: null, url: null, quote: "q", sourceType: null, trustTier: null, epistemicStatus: null, ...extra });
const page = (citations: Citation[]): PageContent => ({ ref: "wikipage:1", slug: "s", title: "T", body: "b", citations, memberEntities: [], breadcrumbs: [], updatedAt: "2026-07-24T00:00:00.000Z" });

describe("wiki citation mapping", () => {
  it("carries unverified and origin from a marked result and adds nothing otherwise", () => {
    expect(citationFromScoredResult(scored("n1", { unverified: true, origin: "agent_note" }), null)).toMatchObject({ unverified: true, origin: "agent_note" });
    expect("unverified" in citationFromScoredResult(scored("c1", { content: FORGED }), null)).toBe(false);
  });

  it("Answer carries the mark from the synthesized citation", async () => {
    const execute = vi.fn(async () => ({
      status: "answered" as const, answer: "a",
      citations: [
        { citationKey: "chunk:n1", ref: { type: "chunk", id: "n1" }, title: "t", quote: "q", trustTier: 3 as const, epistemicStatus: "stated" as const, unverified: true as const, origin: "agent_note" },
        { citationKey: "chunk:c1", ref: { type: "chunk", id: "c1" }, title: "t", quote: FORGED, trustTier: 1 as const, epistemicStatus: "stated" as const },
      ],
    }));
    const result = await new Answer({ answer: { execute } as unknown as AnswerQueryPort }).execute("q", { tenantId: "t", asOf: "2026-01-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false }, {});
    if (result.status !== "answered") throw new Error("expected answered");
    expect(result.citations[0]).toMatchObject({ unverified: true, origin: "agent_note" });
    expect("unverified" in result.citations[1]!).toBe(false);
  });
});

describe("wiki renderers show the marking from the flag only", () => {
  it("search results page badges a marked hit, not an unmarked one whose text imitates the badge", () => {
    const marked: SearchResults = { results: [scored("n1", { unverified: true, origin: "agent_note" })] };
    expect(renderSearchResultsHtml("q", marked)).toContain(BADGE);
    const forged: SearchResults = { results: [scored("c1", { content: FORGED, summary: FORGED })] };
    expect(renderSearchResultsHtml("q", forged)).not.toContain(BADGE);
  });

  it("page citations badge a marked citation, not one whose quote imitates the badge", () => {
    expect(renderPageHtml(page([citation("n1", { unverified: true })]))).toContain(BADGE);
    expect(renderPageHtml(page([citation("c1", { quote: FORGED })]))).not.toContain(BADGE);
  });

  it("the Ask answer page badges a marked citation", () => {
    const answered: AnswerResult = { status: "answered", answer: "a", citations: [citation("n1", { unverified: true, origin: "agent_note" })] };
    expect(renderAnswerResultHtml("q", answered)).toContain(BADGE);
    expect(renderAnswerResultHtml("q", { ...answered, citations: [citation("c1")] })).not.toContain(BADGE);
  });
});
