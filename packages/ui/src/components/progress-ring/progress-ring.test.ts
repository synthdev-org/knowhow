import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProgressRing, ProgressRingValue } from "./progress-ring";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("ProgressRing", () => {
  it("renders a div with the base ring shell classes by default", () => {
    const html = renderToStaticMarkup(createElement(ProgressRing));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("rounded-full");
  });

  it("falls back to the component's default 65% ring value when --ds-ring is not set", () => {
    const html = renderToStaticMarkup(createElement(ProgressRing));

    expect(html).toContain("var(--ds-ring,_65%)");
  });

  it("applies the --ds-ring custom property via inline style when provided", () => {
    const html = renderToStaticMarkup(createElement(ProgressRing, { style: { ["--ds-ring" as string]: "42%" } }));

    expect(html).toContain("--ds-ring:42%");
  });

  it("renders ProgressRingValue composed inside ProgressRing", () => {
    const html = renderToStaticMarkup(
      createElement(ProgressRing, null, createElement(ProgressRingValue, null, "65%"))
    );

    expect(html).toContain(">65%</div>");
    expect(html).toContain("[place-items:center]");
  });
});
