import { describe, expect, it } from "vitest";

import { SETUP_SNIPPET, setupSnippet } from "./setup-snippet.js";

describe("setupSnippet — R7.1 ready-to-paste CLAUDE.md/AGENTS.md snippet", () => {
  it("is non-empty", () => {
    expect(setupSnippet().length).toBeGreaterThan(0);
  });

  it("is stable across calls", () => {
    expect(setupSnippet()).toBe(setupSnippet());
    expect(setupSnippet()).toBe(SETUP_SNIPPET);
  });

  it("mentions all three subcommands (search/fetch/related)", () => {
    const snippet = setupSnippet();
    expect(snippet).toContain("knowhow-axi search");
    expect(snippet).toContain("knowhow-axi fetch");
    expect(snippet).toContain("knowhow-axi related");
  });

  it("mentions the doc:/chunk:/prop:/entity: ref-prefix disambiguation scheme", () => {
    const snippet = setupSnippet();
    expect(snippet).toMatch(/doc:/);
    expect(snippet).toMatch(/chunk:/);
    expect(snippet).toMatch(/prop:/);
    expect(snippet).toMatch(/entity:/);
  });

  it("instructs preferring knowhow-axi over raw MCP tool calls", () => {
    expect(setupSnippet()).toMatch(/prefer.*knowhow-axi/i);
  });
});
