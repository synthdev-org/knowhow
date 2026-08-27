import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BadgeLevel } from "./badge-level";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("BadgeLevel", () => {
  it("renders a div with the base badge-level classes by default", () => {
    const html = renderToStaticMarkup(createElement(BadgeLevel, null, "Level 12"));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("rounded-md");
    expect(html).toContain("text-canvas");
  });

  it("applies the bronze tier class", () => {
    const html = renderToStaticMarkup(createElement(BadgeLevel, { tier: "bronze" }, "Bronze"));

    expect(html).toContain("[background:var(--ds-color-semantic-warning)]");
  });

  it("applies the silver tier class", () => {
    const html = renderToStaticMarkup(createElement(BadgeLevel, { tier: "silver" }, "Silver"));

    expect(html).toContain("[background:var(--ds-color-semantic-muted)]");
    expect(html).not.toContain("[background:var(--ds-color-semantic-warning)]");
  });

  it("applies the gold tier class", () => {
    const html = renderToStaticMarkup(createElement(BadgeLevel, { tier: "gold" }, "Gold"));

    expect(html).toContain("[background:var(--ds-color-semantic-accent)]");
    expect(html).not.toContain("[background:var(--ds-color-semantic-warning)]");
  });
});
