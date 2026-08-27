import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Heading } from "./heading";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Heading", () => {
  it("renders a div by default, preserving existing callers' behavior", () => {
    const html = renderToStaticMarkup(createElement(Heading, null, "Title"));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
  });

  it("renders the tag passed via the as prop", () => {
    const html = renderToStaticMarkup(createElement(Heading, { as: "h1" }, "Title"));

    expect(html.startsWith("<h1")).toBe(true);
    expect(html.endsWith("</h1>")).toBe(true);
  });

  it("still applies the size class when rendered as a semantic heading tag", () => {
    const html = renderToStaticMarkup(createElement(Heading, { as: "h1", size: "display" }, "Title"));

    expect(html).toContain("text-display");
  });
});
