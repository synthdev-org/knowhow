import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Switch, SwitchThumb } from "./switch";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Switch", () => {
  it("renders a native checkbox input with role switch by default", () => {
    const html = renderToStaticMarkup(createElement(Switch, null));

    expect(html.startsWith("<input")).toBe(true);
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('role="switch"');
  });

  it("applies the on state class to the track when state is on", () => {
    const html = renderToStaticMarkup(createElement(Switch, { state: "on", checked: true, onChange: () => {} }));

    expect(html).toContain("bg-primary");
  });
});

describe("SwitchThumb", () => {
  it("renders a div by default", () => {
    const html = renderToStaticMarkup(createElement(SwitchThumb, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
  });

  it("applies the translateX transform class when state is on", () => {
    const html = renderToStaticMarkup(createElement(SwitchThumb, { state: "on" }));

    expect(html).toContain("translateX(20px)");
  });

  it("does not include a raw hex color in the rendered output", () => {
    const html = renderToStaticMarkup(createElement(SwitchThumb, { state: "on" }));

    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}/);
  });
});
