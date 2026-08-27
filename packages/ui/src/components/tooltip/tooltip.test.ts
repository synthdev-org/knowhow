import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Tooltip } from "./tooltip";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Tooltip", () => {
  it("renders a div by default containing its content", () => {
    const html = renderToStaticMarkup(createElement(Tooltip, null, "Rendered from search/app, not cached."));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("Rendered from search/app, not cached.");
  });

  it("uses the inverted foreground/canvas surface pairing rather than the normal surface pairing", () => {
    const html = renderToStaticMarkup(createElement(Tooltip, null, "content"));

    expect(html).toContain("bg-foreground");
    expect(html).toContain("text-canvas");
    expect(html).not.toContain("bg-surface");
  });
});
