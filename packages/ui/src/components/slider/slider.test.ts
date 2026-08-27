import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Slider } from "./slider";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Slider", () => {
  it("renders a native range input by default", () => {
    const html = renderToStaticMarkup(createElement(Slider, null));

    expect(html.startsWith("<input")).toBe(true);
    expect(html).toContain('type="range"');
  });

  it("renders a real disabled attribute when passed", () => {
    const html = renderToStaticMarkup(createElement(Slider, { disabled: true }));

    expect(html).toContain("disabled");
  });
});
