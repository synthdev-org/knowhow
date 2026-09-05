// Unit tests for the PageSynthesizer arm's prompt construction + response
// parsing (docs/plans/plan-phase-6.md "3a. enrichment/'s PageSynthesizer
// arm"). Covers: theme-based grouping overriding source/array order,
// CommonMark+GFM-only output validation, per-kind section skeleton
// differences, and the hub/front_door guard (documented decision: this port
// is never called for those two kinds).

import { describe, expect, it } from "vitest";

import type { PageSynthesisInput, PageSynthesisSource } from "../../domain/dtos.js";
import {
  buildPageSynthesisPrompt,
  PageSynthesisEmptySourcesError,
  PageSynthesisHtmlOutputError,
  PageSynthesisNotApplicableError,
  PageSynthesisResponseShapeError,
  parsePageSynthesisResponse,
} from "./page-synthesis.js";

function source(overrides: Partial<PageSynthesisSource> & Pick<PageSynthesisSource, "citationKey">): PageSynthesisSource {
  return {
    title: "Some Source",
    content: "Some content.",
    ...overrides,
  };
}

describe("buildPageSynthesisPrompt — theme grouping", () => {
  it("groups sources by theme, not by their array/source order", () => {
    // Array order is Zebra (index 0) then Alpha (index 1) — source order
    // would put Zebra's content first. Theme order (alphabetical) must put
    // Alpha before Zebra instead.
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "Some Entity",
      sources: [
        source({ citationKey: "chunk:zebra", theme: "Zebra topic", content: "Zebra content." }),
        source({ citationKey: "chunk:alpha", theme: "Alpha topic", content: "Alpha content." }),
      ],
    };

    const prompt = buildPageSynthesisPrompt(input);

    const alphaIndex = prompt.indexOf("Alpha topic");
    const zebraIndex = prompt.indexOf("Zebra topic");
    expect(alphaIndex).toBeGreaterThan(-1);
    expect(zebraIndex).toBeGreaterThan(-1);
    expect(alphaIndex).toBeLessThan(zebraIndex);
  });

  it("keeps sources sharing a theme together under one heading, regardless of interleaved array order", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "Some Entity",
      sources: [
        source({ citationKey: "chunk:1", theme: "Theme A", content: "First A content." }),
        source({ citationKey: "chunk:2", theme: "Theme B", content: "First B content." }),
        source({ citationKey: "chunk:3", theme: "Theme A", content: "Second A content." }),
      ],
    };

    const prompt = buildPageSynthesisPrompt(input);

    const themeAHeading = prompt.indexOf("### Theme A");
    const firstAContent = prompt.indexOf("First A content.");
    const secondAContent = prompt.indexOf("Second A content.");
    const themeBHeading = prompt.indexOf("### Theme B");

    // Both Theme A sources appear after the Theme A heading and before the
    // Theme B heading — i.e. they were not split apart by the interleaved
    // Theme B source between them in the original array.
    expect(themeAHeading).toBeGreaterThan(-1);
    expect(firstAContent).toBeGreaterThan(themeAHeading);
    expect(secondAContent).toBeGreaterThan(themeAHeading);
    expect(firstAContent).toBeLessThan(themeBHeading);
    expect(secondAContent).toBeLessThan(themeBHeading);
  });

  it("sorts untitled/unthemed sources into a trailing group, after every named theme", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "Some Entity",
      sources: [
        source({ citationKey: "chunk:untitled", content: "No theme content." }), // no `theme`
        source({ citationKey: "chunk:named", theme: "Named Theme", content: "Named content." }),
      ],
    };

    const prompt = buildPageSynthesisPrompt(input);

    const namedIndex = prompt.indexOf("### Named Theme");
    const generalIndex = prompt.indexOf("### General");
    expect(namedIndex).toBeGreaterThan(-1);
    expect(generalIndex).toBeGreaterThan(-1);
    expect(namedIndex).toBeLessThan(generalIndex);
  });
});

describe("buildPageSynthesisPrompt — CommonMark+GFM-only output constraint", () => {
  it("instructs the model to use CommonMark plus GFM tables/footnotes only, and to never emit raw HTML", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "Some Entity",
      sources: [source({ citationKey: "chunk:1" })],
    };

    const prompt = buildPageSynthesisPrompt(input);

    expect(prompt).toMatch(/CommonMark/i);
    expect(prompt).toMatch(/GFM/i);
    expect(prompt).toMatch(/no raw html/i);
  });

  it("instructs per-claim citation using the given citationKey, not an invented one", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "Some Entity",
      sources: [source({ citationKey: "chunk:abc123" })],
    };

    const prompt = buildPageSynthesisPrompt(input);

    expect(prompt).toContain("[^chunk:abc123]");
    expect(prompt).toMatch(/never invent a citation key/i);
  });

  it("asks for a JSON-wrapped page field, matching the other layers' response convention", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "Some Entity",
      sources: [source({ citationKey: "chunk:1" })],
    };

    const prompt = buildPageSynthesisPrompt(input);

    expect(prompt).toContain('"page"');
  });
});

describe("buildPageSynthesisPrompt — per-kind section skeleton", () => {
  it("uses a different section skeleton for kind 'entity' than for kind 'cluster'", () => {
    const sources = [source({ citationKey: "chunk:1" })];

    const entityPrompt = buildPageSynthesisPrompt({ kind: "entity", title: "T", sources });
    const clusterPrompt = buildPageSynthesisPrompt({ kind: "cluster", title: "T", sources });

    expect(entityPrompt).toContain("Known gotchas/invariants");
    expect(entityPrompt).not.toContain("How it fits into the wider system");

    expect(clusterPrompt).toContain("How it fits into the wider system");
    expect(clusterPrompt).not.toContain("Known gotchas/invariants");
  });

  it("uses the source_hierarchy skeleton, distinct from both entity and cluster", () => {
    const sources = [source({ citationKey: "chunk:1" })];

    const prompt = buildPageSynthesisPrompt({ kind: "source_hierarchy", title: "T", sources });

    expect(prompt).toContain("Contents");
    expect(prompt).not.toContain("Known gotchas/invariants");
    expect(prompt).not.toContain("How it fits into the wider system");
  });
});

describe("buildPageSynthesisPrompt — attribution instruction", () => {
  it("flags a non-stated/decided epistemic status for attribution, not assertion", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "T",
      sources: [source({ citationKey: "chunk:1", epistemicStatus: "opinion" })],
    };

    const prompt = buildPageSynthesisPrompt(input);

    expect(prompt).toMatch(/attribute this claim/i);
  });

  it("does not add an attribution note for a 'stated' source", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "T",
      sources: [source({ citationKey: "chunk:1", epistemicStatus: "stated" })],
    };

    const prompt = buildPageSynthesisPrompt(input);

    expect(prompt).not.toMatch(/attribute this claim/i);
  });

  it("does not add an attribution note for a 'decided' source", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "T",
      sources: [source({ citationKey: "chunk:1", epistemicStatus: "decided" })],
    };

    const prompt = buildPageSynthesisPrompt(input);

    expect(prompt).not.toMatch(/attribute this claim/i);
  });

  it("does not add an attribution note when epistemicStatus is omitted entirely", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "T",
      sources: [source({ citationKey: "chunk:1" })],
    };

    const prompt = buildPageSynthesisPrompt(input);

    expect(prompt).not.toMatch(/attribute this claim/i);
  });

  it("renders the source's title immediately followed by its content with no note text when no attribution is needed", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "T",
      sources: [source({ citationKey: "chunk:1", title: "Exact Title", content: "Exact content." })],
    };

    const prompt = buildPageSynthesisPrompt(input);

    expect(prompt).toContain("] Exact Title\nExact content.");
  });
});

describe("buildPageSynthesisPrompt — hub/front_door guard", () => {
  // Documented decision (see report): wiki/'s GetPage must never call
  // synthesizePage for these two kinds (spec-wiki.md "Page synthesis" ->
  // "Hub and front-door pages" — both are pure navigation, assembled
  // directly by wiki/app). This guard makes that a hard, loud failure rather
  // than a port that quietly no-ops or hallucinates a page for a kind that
  // was never supposed to reach it.
  it.each(["hub", "front_door"] as const)("throws PageSynthesisNotApplicableError for kind '%s'", (kind) => {
    const input: PageSynthesisInput = {
      kind,
      title: "T",
      sources: [source({ citationKey: "chunk:1" })],
    };

    expect(() => buildPageSynthesisPrompt(input)).toThrow(PageSynthesisNotApplicableError);
  });

  it("sets the exact error name and includes every message fragment naming the offending kind", () => {
    const input: PageSynthesisInput = { kind: "hub", title: "T", sources: [source({ citationKey: "chunk:1" })] };

    expect.assertions(5);
    try {
      buildPageSynthesisPrompt(input);
    } catch (err) {
      const e = err as PageSynthesisNotApplicableError;
      expect(e.name).toBe("PageSynthesisNotApplicableError");
      expect(e.message).toContain('synthesizePage must never be called for kind "hub" — hub and');
      expect(e.message).toContain(
        "front_door pages carry no member-entity claims and are assembled directly by wiki/app without",
      );
      expect(e.message).toContain('synthesis (spec-wiki.md "Page synthesis" -> "Hub and front-door pages"). This indicates a bug in');
      expect(e.message).toContain("the caller (wiki/'s GetPage), not a condition PageSynthesizer should degrade around.");
    }
  });
});

describe("buildPageSynthesisPrompt — empty sources guard", () => {
  it("throws PageSynthesisEmptySourcesError when sources is empty", () => {
    const input: PageSynthesisInput = { kind: "entity", title: "T", sources: [] };

    expect(() => buildPageSynthesisPrompt(input)).toThrow(PageSynthesisEmptySourcesError);
  });

  it("throws PageSynthesisEmptySourcesError with the exact message and name", () => {
    expect.assertions(2);
    try {
      buildPageSynthesisPrompt({ kind: "entity", title: "T", sources: [] });
    } catch (err) {
      const e = err as PageSynthesisEmptySourcesError;
      expect(e.name).toBe("PageSynthesisEmptySourcesError");
      expect(e.message).toBe(
        "enrichment/ Page synthesis: sources must be a non-empty array — nothing to synthesize a page from",
      );
    }
  });
});

describe("buildPageSynthesisPrompt — theme trimming and ordering", () => {
  it("trims whitespace around a theme so it merges with an untrimmed match under one heading", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "Some Entity",
      sources: [
        source({ citationKey: "chunk:1", theme: "Padded Theme", content: "First content." }),
        source({ citationKey: "chunk:2", theme: "  Padded Theme  ", content: "Second content." }),
      ],
    };

    const prompt = buildPageSynthesisPrompt(input);

    // Both sources share one theme once trimmed, so there must be exactly
    // ONE "### " heading in the whole sources block — if `.trim()` were not
    // applied, "Padded Theme" and "  Padded Theme  " would be treated as two
    // distinct Map keys and rendered as two separate headings instead.
    const headingCount = (prompt.match(/^### /gm) ?? []).length;
    expect(headingCount).toBe(1);
    expect(prompt).toContain("### Padded Theme\n\n[^chunk:1] Some Source\nFirst content.\n\n[^chunk:2] Some Source\nSecond content.");
  });

  it("sorts the unthemed group last even when it is not the first or last source in the input array", () => {
    // Untitled/unthemed source sits in the MIDDLE of the array (between Zeta
    // and Alpha), so it is also neither the first nor the last entry the
    // Map iterates — this exercises the comparator's a===UNTHEMED_GROUP
    // branch directly, not only the symmetric b===UNTHEMED_GROUP branch a
    // 2-group case would hit.
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "Some Entity",
      sources: [
        source({ citationKey: "chunk:zeta", theme: "Zeta topic", content: "Zeta content." }),
        source({ citationKey: "chunk:none", content: "Untitled content." }),
        source({ citationKey: "chunk:alpha", theme: "Alpha topic", content: "Alpha content." }),
      ],
    };

    const prompt = buildPageSynthesisPrompt(input);

    const alphaIndex = prompt.indexOf("### Alpha topic");
    const zetaIndex = prompt.indexOf("### Zeta topic");
    const generalIndex = prompt.indexOf("### General");
    expect(alphaIndex).toBeGreaterThan(-1);
    expect(zetaIndex).toBeGreaterThan(-1);
    expect(generalIndex).toBeGreaterThan(-1);
    expect(alphaIndex).toBeLessThan(zetaIndex);
    expect(zetaIndex).toBeLessThan(generalIndex);
  });
});

describe("buildPageSynthesisPrompt — source and group block separators", () => {
  it("separates two sources within the same theme with a blank line", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "Some Entity",
      sources: [
        source({ citationKey: "chunk:first", theme: "Shared theme", title: "First Title", content: "First body." }),
        source({ citationKey: "chunk:second", theme: "Shared theme", title: "Second Title", content: "Second body." }),
      ],
    };

    const prompt = buildPageSynthesisPrompt(input);

    expect(prompt).toContain("First body.\n\n[^chunk:second] Second Title");
  });

  it("separates two different theme groups with a blank line between the last source of one and the next heading", () => {
    const input: PageSynthesisInput = {
      kind: "entity",
      title: "Some Entity",
      sources: [
        source({ citationKey: "chunk:1", theme: "Theme A", content: "Theme A body." }),
        source({ citationKey: "chunk:2", theme: "Theme B", content: "Theme B body." }),
      ],
    };

    const prompt = buildPageSynthesisPrompt(input);

    expect(prompt).toContain("Theme A body.\n\n### Theme B");
  });
});

describe("buildPageSynthesisPrompt — candidate section list formatting", () => {
  it("puts each candidate section on its own line, separated by a single newline", () => {
    const input: PageSynthesisInput = { kind: "cluster", title: "T", sources: [source({ citationKey: "chunk:1" })] };

    const prompt = buildPageSynthesisPrompt(input);

    expect(prompt).toContain("- Overview\n- Current state\n- How it fits into the wider system\n- Related pages");
  });
});

describe("buildPageSynthesisPrompt — full section skeleton text per kind", () => {
  it("includes every entity section heading text verbatim", () => {
    const prompt = buildPageSynthesisPrompt({ kind: "entity", title: "T", sources: [source({ citationKey: "chunk:1" })] });

    expect(prompt).toContain("What it is (one line)");
    expect(prompt).toContain("Current behavior/role");
    expect(prompt).toContain("Why it's built this way (if sources carry rationale)");
    expect(prompt).toContain("Known gotchas/invariants");
    expect(prompt).toContain("Related entities");
  });

  it("includes every cluster section heading text verbatim", () => {
    const prompt = buildPageSynthesisPrompt({ kind: "cluster", title: "T", sources: [source({ citationKey: "chunk:1" })] });

    expect(prompt).toContain("Overview");
    expect(prompt).toContain("Current state");
    expect(prompt).toContain("How it fits into the wider system");
    expect(prompt).toContain("Related pages");
  });

  it("includes every source_hierarchy section heading text verbatim", () => {
    const prompt = buildPageSynthesisPrompt({
      kind: "source_hierarchy",
      title: "T",
      sources: [source({ citationKey: "chunk:1" })],
    });

    expect(prompt).toContain("Overview");
    expect(prompt).toContain("Contents");
    expect(prompt).toContain("Related pages");
  });
});

describe("parsePageSynthesisResponse", () => {
  it("returns the page string for a well-shaped CommonMark/GFM response", () => {
    const page = "## Overview\n\nSome prose[^chunk:1].\n\n[^chunk:1]: Some Source";

    const result = parsePageSynthesisResponse({ page });

    expect(result).toBe(page);
  });

  it.each([
    ["a non-object", "not an object"],
    ["null", null],
    ["an array", ["page"]],
  ])("throws PageSynthesisResponseShapeError when the response is %s", (_label, raw) => {
    expect(() => parsePageSynthesisResponse(raw)).toThrow(PageSynthesisResponseShapeError);
  });

  it("throws when page is missing", () => {
    expect(() => parsePageSynthesisResponse({})).toThrow(PageSynthesisResponseShapeError);
  });

  it("throws the exact shape-error name and message for a non-object, non-null response", () => {
    expect.assertions(2);
    try {
      parsePageSynthesisResponse("not an object");
    } catch (err) {
      const e = err as PageSynthesisResponseShapeError;
      expect(e.name).toBe("PageSynthesisResponseShapeError");
      expect(e.message).toBe("enrichment/ Page synthesis: model response did not match the expected shape — expected a JSON object");
    }
  });

  it("throws the exact shape-error name and message when page is missing from an otherwise valid object", () => {
    expect.assertions(2);
    try {
      parsePageSynthesisResponse({});
    } catch (err) {
      const e = err as PageSynthesisResponseShapeError;
      expect(e.name).toBe("PageSynthesisResponseShapeError");
      expect(e.message).toBe(
        'enrichment/ Page synthesis: model response did not match the expected shape — "page" must be a non-empty string',
      );
    }
  });

  it("throws (never returns a sentinel) when page is an empty string", () => {
    expect(() => parsePageSynthesisResponse({ page: "" })).toThrow(PageSynthesisResponseShapeError);
  });

  it("throws when page is whitespace-only", () => {
    expect(() => parsePageSynthesisResponse({ page: "   " })).toThrow(PageSynthesisResponseShapeError);
  });

  it("throws when page is not a string", () => {
    expect(() => parsePageSynthesisResponse({ page: 12345 })).toThrow(PageSynthesisResponseShapeError);
  });

  it("throws PageSynthesisHtmlOutputError when the page contains a raw HTML tag", () => {
    const page = "## Overview\n\nSome prose with a <div>raw html block</div> in it.";

    expect(() => parsePageSynthesisResponse({ page })).toThrow(PageSynthesisHtmlOutputError);
  });

  it("throws PageSynthesisHtmlOutputError with the exact message and name", () => {
    const page = "Some prose with a <div>raw html block</div> in it.";

    expect.assertions(2);
    try {
      parsePageSynthesisResponse({ page });
    } catch (err) {
      const e = err as PageSynthesisHtmlOutputError;
      expect(e.name).toBe("PageSynthesisHtmlOutputError");
      expect(e.message).toBe(
        "enrichment/ Page synthesis: model response contained what looks like raw HTML outside a fenced code " +
          'block — output must be CommonMark + GFM tables/footnotes only (spec-wiki.md "Pluggability", OQ11)',
      );
    }
  });

  it("throws for a single-letter opening tag with an attribute and no matching closing tag anywhere", () => {
    // A single-letter tag name forces the tag-name portion of the pattern to
    // its minimum (no backtracking room to "borrow" attribute characters
    // into what looks like a tag name), and the attribute text after the
    // required whitespace is ordinary prose (no literal < or >) — the
    // narrowest case that still must be recognized as an HTML tag opener.
    const page = 'plain text <a class="x"> more text, no closing tag anywhere';

    expect(() => parsePageSynthesisResponse({ page })).toThrow(PageSynthesisHtmlOutputError);
  });

  it("throws PageSynthesisHtmlOutputError for a self-closing void-element tag with no attributes (e.g. <br/>)", () => {
    const page = "## Overview\n\nThe service restarts automatically.<br/>No manual action is needed.";

    expect(() => parsePageSynthesisResponse({ page })).toThrow(PageSynthesisHtmlOutputError);
  });

  it("does not throw for a bare '<' immediately followed by '>' once an intervening fenced block is stripped", () => {
    // Once the fenced code block between `<` and `>` is stripped to nothing,
    // the page reads "text <> rest" — `<>` has no tag-name letter right
    // after `<`, so it must NOT be flagged as HTML output.
    const page = "text <```\ncode\n```> rest";

    const result = parsePageSynthesisResponse({ page });

    expect(result).toBe(page);
  });

  it("does not flag raw-HTML-looking text that is inside a fenced code block", () => {
    const page = "## Example\n\nHere is example markup:\n\n```html\n<div>example</div>\n```\n\nNo other HTML here.";

    const result = parsePageSynthesisResponse({ page });

    expect(result).toBe(page);
  });

  it("accepts GFM table syntax and footnote definitions without flagging them as HTML", () => {
    const page =
      "## Overview\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n\nA claim[^chunk:1].\n\n[^chunk:1]: Some Source";

    const result = parsePageSynthesisResponse({ page });

    expect(result).toBe(page);
  });
});

describe("parsePageSynthesisResponse — citation-marker injection guard", () => {
  // Finding: source.title/source.content are ingested, non-admin-authored
  // text embedded verbatim into the prompt next to a real
  // `[^citationKey]` marker. If that content contains a literal
  // footnote-reference-shaped substring, the model can echo it back into
  // the returned `page` body as a spoofed citation. This function's own
  // signature carries no externally-verified valid-key set, so the check
  // uses the page's own required footnote-DEFINITION section as ground
  // truth: any inline reference with no matching definition is rejected.
  it("rejects a page whose body contains an inline footnote reference with no matching footnote definition", () => {
    const page =
      "## Overview\n\nSome prose[^chunk:1].\n\nInjected content mentions [^chunk:evil-injected] here.\n\n[^chunk:1]: Some Source";

    expect(() => parsePageSynthesisResponse({ page })).toThrow(PageSynthesisResponseShapeError);
  });

  it("throws the exact message naming the offending inline reference key", () => {
    const page = "Some claim[^chunk:spoofed] with no definitions at all.";

    expect.assertions(2);
    try {
      parsePageSynthesisResponse({ page });
    } catch (err) {
      const e = err as PageSynthesisResponseShapeError;
      expect(e.name).toBe("PageSynthesisResponseShapeError");
      expect(e.message).toBe(
        'enrichment/ Page synthesis: model response did not match the expected shape — the page contains an ' +
          'inline footnote reference "[^chunk:spoofed]" with no matching footnote definition ' +
          '("[^chunk:spoofed]: ...") — every citation key used inline must be defined, per this arm\'s own output format',
      );
    }
  });

  it("parses successfully when every inline footnote reference has a matching footnote definition", () => {
    const page =
      "## Overview\n\nFirst claim[^chunk:1].\n\nSecond claim[^chunk:2].\n\n[^chunk:1]: First Source\n[^chunk:2]: Second Source";

    const result = parsePageSynthesisResponse({ page });

    expect(result).toBe(page);
  });

  it("does not mistake a legitimate footnote definition line for an unmatched reference (an orphan definition alone does not throw)", () => {
    const page = "## Overview\n\nSome prose[^chunk:1].\n\n[^chunk:1]: Some Source\n[^chunk:2]: Unused Source";

    const result = parsePageSynthesisResponse({ page });

    expect(result).toBe(page);
  });

  it("does not flag a footnote-reference-shaped example that is inside a fenced code block", () => {
    const page =
      "## Overview\n\nCite like this: ```\n[^chunk:example-not-real]\n```\n\nReal claim[^chunk:1].\n\n[^chunk:1]: Some Source";

    const result = parsePageSynthesisResponse({ page });

    expect(result).toBe(page);
  });
});
