import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Kicker } from "./kicker";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Kicker", () => {
  it("renders a div with the base classes by default", () => {
    const html = renderToStaticMarkup(createElement(Kicker, null, "01 · Overview"));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("uppercase");
  });

  it("applies the accent tone class when tone is accent", () => {
    const html = renderToStaticMarkup(createElement(Kicker, { tone: "accent" }, "01 · Overview"));

    expect(html).toContain("text-accent");
  });
});
