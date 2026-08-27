import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Chip, ChipRemove } from "./chip";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Chip", () => {
  it("renders a div with the base classes and no disabled state by default", () => {
    const html = renderToStaticMarkup(createElement(Chip, null, "engineering"));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("rounded-full");
    expect(html).not.toContain("aria-disabled");
  });

  it("applies the active classes when active is true", () => {
    const html = renderToStaticMarkup(createElement(Chip, { active: true }, "engineering"));

    expect(html).toContain("bg-surface");
    expect(html).toContain("border-primary");
  });

  it("applies the disabled classes and aria-disabled attribute when disabled is true", () => {
    const html = renderToStaticMarkup(createElement(Chip, { disabled: true }, "engineering"));

    expect(html).toContain("[cursor:not-allowed]");
    expect(html).toContain('aria-disabled="true"');
  });

  it("renders ChipRemove nested inside Chip as a well-formed composition", () => {
    const html = renderToStaticMarkup(
      createElement(Chip, null, "pricing", createElement(ChipRemove, null, "×"))
    );

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("pricing");
    expect(html).toContain("×");
    expect((html.match(/<div/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });
});
