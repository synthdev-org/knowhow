import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Progress, ProgressFill } from "./progress";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Progress", () => {
  it("renders a div track with the base classes by default", () => {
    const html = renderToStaticMarkup(createElement(Progress, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("rounded-full");
  });

  it("renders the fill part inside the track when composed together", () => {
    const html = renderToStaticMarkup(
      createElement(Progress, null, createElement(ProgressFill, { style: { width: "65%" } })),
    );

    expect(html).toContain("bg-primary");
    expect(html).toContain("width:65%");
  });
});
