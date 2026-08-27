import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Stack } from "./stack";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Stack", () => {
  it("renders a div by default", () => {
    const html = renderToStaticMarkup(createElement(Stack, null, "Content"));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
  });

  it("applies the gap class for the given gap size", () => {
    const html = renderToStaticMarkup(createElement(Stack, { gap: "lg" }, "Content"));

    expect(html).toContain("gap-lg");
  });

  it("applies the align class for the given align value", () => {
    const html = renderToStaticMarkup(createElement(Stack, { align: "center" }, "Content"));

    expect(html).toContain("items-center");
  });

  it("applies gap and align together without dropping either", () => {
    const html = renderToStaticMarkup(createElement(Stack, { gap: "xs", align: "end" }, "Content"));

    expect(html).toContain("gap-xs");
    expect(html).toContain("items-end");
  });
});
