import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Topbar } from "./topbar";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Topbar", () => {
  it("renders a div by default with the base bar classes", () => {
    const html = renderToStaticMarkup(createElement(Topbar, null, "content"));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("justify-between");
    expect(html).toContain("bg-canvas");
  });
});
