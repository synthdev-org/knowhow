import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Sheet, SheetOverlay, SheetPanel } from "./sheet";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Sheet", () => {
  it("renders a div with the fixed full-screen flex shell by default", () => {
    const html = renderToStaticMarkup(createElement(Sheet));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("fixed");
    expect(html).toContain("[inset:0]");
  });

  it("docks the panel to the right by default", () => {
    const html = renderToStaticMarkup(createElement(SheetPanel));

    expect(html).toContain("[margin-left:auto]");
    expect(html).toContain("[border-left:1px_solid_var(--ds-color-semantic-border)]");
    expect(html).not.toContain("[margin-right:auto]");
  });

  it("docks the panel to the right when side is 'right'", () => {
    const html = renderToStaticMarkup(createElement(SheetPanel, { side: "right" }));

    expect(html).toContain("[margin-left:auto]");
    expect(html).not.toContain("[margin-right:auto]");
  });

  it("docks the panel to the left when side is 'left'", () => {
    const html = renderToStaticMarkup(createElement(SheetPanel, { side: "left" }));

    expect(html).toContain("[margin-right:auto]");
    expect(html).toContain("[border-right:1px_solid_var(--ds-color-semantic-border)]");
    // Exactly one margin/border-side utility must be present - a competing
    // margin-left utility from the base would win or lose purely on stylesheet
    // emission order. (Regexes, not class-literal strings, so Tailwind's source
    // scanner doesn't emit dead utilities from this file.)
    expect(html).not.toMatch(/margin-left:/);
    expect(html).not.toMatch(/border-left:/);
  });

  it("renders SheetOverlay and SheetPanel composed inside Sheet", () => {
    const html = renderToStaticMarkup(
      createElement(
        Sheet,
        null,
        createElement(SheetOverlay),
        createElement(SheetPanel, null, "Page details")
      )
    );

    expect(html).toContain("bg-scrim");
    expect(html).toContain("bg-raised");
    expect(html).toContain(">Page details</div>");
  });
});
