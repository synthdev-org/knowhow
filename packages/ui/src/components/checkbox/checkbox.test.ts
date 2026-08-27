import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Checkbox } from "./checkbox";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Checkbox", () => {
  it("renders a native checkbox input with the base classes", () => {
    const html = renderToStaticMarkup(createElement(Checkbox, null));

    expect(html.startsWith("<input")).toBe(true);
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("cursor-pointer");
  });

  it("renders the native disabled attribute when disabled is passed", () => {
    const html = renderToStaticMarkup(createElement(Checkbox, { disabled: true }));

    expect(html).toContain("disabled");
  });
});
