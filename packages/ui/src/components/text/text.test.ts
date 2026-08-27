import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Text } from "./text";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Text", () => {
  it("renders a div by default with the base body-copy classes", () => {
    const html = renderToStaticMarkup(createElement(Text, null, "Body copy"));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("text-foreground");
    expect(html).toContain("text-base");
  });

  it("applies the size class for the requested size", () => {
    const html = renderToStaticMarkup(createElement(Text, { size: "lg" }, "Body copy"));

    expect(html).toContain("text-lg");
  });

  it("applies the tone class for the requested tone", () => {
    const html = renderToStaticMarkup(createElement(Text, { tone: "muted" }, "Body copy"));

    expect(html).toContain("text-muted");
  });

  it("renders as the requested tag, preserving real semantics (e.g. a paragraph or fine print) instead of always a div", () => {
    const paragraph = renderToStaticMarkup(createElement(Text, { as: "p" }, "Body copy"));
    const small = renderToStaticMarkup(createElement(Text, { as: "small" }, "Fine print"));
    const strong = renderToStaticMarkup(createElement(Text, { as: "strong" }, "Emphasis"));

    expect(paragraph.startsWith("<p")).toBe(true);
    expect(small.startsWith("<small")).toBe(true);
    expect(strong.startsWith("<strong")).toBe(true);
  });
});
