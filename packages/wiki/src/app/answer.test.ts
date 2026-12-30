// Unit tests for wiki/app's Answer (docs/plans/plan-complete-wiki.md Phase
// 3): delegates to search/app.SynthesizeAnswer, mapping its already-resolved
// AnswerCitation[] (citationKey/ref/title/quote/trustTier/epistemicStatus)
// straight to Citation[] — no second port call needed (see answer.ts's
// header comment for why SynthesizeAnswer resolves fact_context itself now).
import { describe, expect, it, vi } from "vitest";

import { Answer } from "./answer.js";
import type { AnswerQueryPort, QueryContext } from "./ports.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "tenant-a",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  includeSuperseded: false,
  includeExpired: false,
};

describe("Answer — delegates to search/app.SynthesizeAnswer", () => {
  it("returns no_results verbatim", async () => {
    const answerExecute = vi.fn(async () => ({ status: "no_results" as const }));
    const answer = new Answer({ answer: { execute: answerExecute } as unknown as AnswerQueryPort });

    const result = await answer.execute("pricing", QUERY_CONTEXT, { limit: 10 });

    expect(result).toEqual({ status: "no_results" });
    expect(answerExecute).toHaveBeenCalledWith("pricing", QUERY_CONTEXT, { limit: 10 });
  });

  // plan-memory-reflect.md D3: the wiki's SynthesizeAnswer call is viewer-less and never carries reflect options, so a note can never reach the wiki's model.
  it("calls SynthesizeAnswer with exactly (query, context, opts): no reflect options", async () => {
    const answerExecute = vi.fn(async () => ({ status: "no_results" as const }));
    await new Answer({ answer: { execute: answerExecute } as unknown as AnswerQueryPort }).execute("pricing", QUERY_CONTEXT, {});
    expect(answerExecute.mock.calls[0]).toHaveLength(3);
  });

  it("returns abstained with its reason verbatim", async () => {
    const answerExecute = vi.fn(async () => ({ status: "abstained" as const, reason: "insufficient_sources" }));
    const answer = new Answer({ answer: { execute: answerExecute } as unknown as AnswerQueryPort });

    const result = await answer.execute("pricing", QUERY_CONTEXT, {});

    expect(result).toEqual({ status: "abstained", reason: "insufficient_sources" });
  });

  it("on 'answered', maps each already-resolved AnswerCitation straight to Citation[], without any further port call", async () => {
    const answerExecute = vi.fn(async () => ({
      status: "answered" as const,
      answer: "Surge pricing raises rates during high demand.[^chunk:c1]",
      citations: [
        {
          citationKey: "chunk:c1",
          ref: { type: "chunk", id: "c1" },
          title: "Surge summary",
          quote: "raises rates during high demand",
          trustTier: 2 as const,
          epistemicStatus: "confirmed",
        },
      ],
    }));
    const answer = new Answer({ answer: { execute: answerExecute } as unknown as AnswerQueryPort });

    const result = await answer.execute("surge pricing", QUERY_CONTEXT, { limit: 5 });

    expect(result).toEqual({
      status: "answered",
      answer: "Surge pricing raises rates during high demand.[^chunk:c1]",
      citations: [
        {
          ref: { type: "chunk", id: "c1" },
          title: "Surge summary",
          url: null,
          quote: "raises rates during high demand",
          sourceType: null,
          trustTier: 2,
          epistemicStatus: "confirmed",
        },
      ],
    });
  });

  it("maps a null trustTier/epistemicStatus through as null, not fabricated", async () => {
    const answerExecute = vi.fn(async () => ({
      status: "answered" as const,
      answer: "An answer citing a source with no fact_context.[^chunk:c1]",
      citations: [
        {
          citationKey: "chunk:c1",
          ref: { type: "chunk", id: "c1" },
          title: "Title",
          quote: "quoted text",
          trustTier: null,
          epistemicStatus: null,
        },
      ],
    }));
    const answer = new Answer({ answer: { execute: answerExecute } as unknown as AnswerQueryPort });

    const result = await answer.execute("pricing", QUERY_CONTEXT, {});

    expect(result).toEqual({
      status: "answered",
      answer: "An answer citing a source with no fact_context.[^chunk:c1]",
      citations: [
        {
          ref: { type: "chunk", id: "c1" },
          title: "Title",
          url: null,
          quote: "quoted text",
          sourceType: null,
          trustTier: null,
          epistemicStatus: null,
        },
      ],
    });
  });
});
