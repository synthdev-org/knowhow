import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { XpBar, XpBarLabel, XpBarTrack, XpBarFill } from "./xp-bar";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("XpBar", () => {
  it("renders a div by default with the base layout classes", () => {
    const html = renderToStaticMarkup(createElement(XpBar, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("flex-col");
  });
});

describe("XpBarFill", () => {
  it("falls back to the default 60% width when no --ds-xp value is supplied", () => {
    const html = renderToStaticMarkup(createElement(XpBarFill, null));

    expect(html).toContain("var(--ds-xp,_60%)");
  });

  it("renders a supplied --ds-xp custom property value via inline style", () => {
    const html = renderToStaticMarkup(createElement(XpBarFill, { style: { ["--ds-xp" as string]: "62%" } }));

    expect(html).toContain("--ds-xp:62%");
  });

  it("renders a different supplied --ds-xp custom property value via inline style", () => {
    const html = renderToStaticMarkup(createElement(XpBarFill, { style: { ["--ds-xp" as string]: "30%" } }));

    expect(html).toContain("--ds-xp:30%");
  });
});

describe("XpBar composition", () => {
  it("renders label, track, and fill content together when composed", () => {
    const html = renderToStaticMarkup(
      createElement(
        XpBar,
        null,
        createElement(XpBarLabel, null, "Level 4"),
        createElement(XpBarTrack, null, createElement(XpBarFill, { style: { ["--ds-xp" as string]: "62%" } })),
      ),
    );

    expect(html).toContain("Level 4");
    expect(html).toContain("--ds-xp:62%");
  });
});
