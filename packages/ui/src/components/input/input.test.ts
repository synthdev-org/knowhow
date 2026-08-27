import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Input } from "./input";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Input", () => {
  it("renders an input element with the base classes", () => {
    const html = renderToStaticMarkup(createElement(Input, null));

    expect(html.startsWith("<input")).toBe(true);
    expect(html).toContain("rounded-md");
  });

  it("renders the disabled attribute when passed", () => {
    const html = renderToStaticMarkup(createElement(Input, { disabled: true }));

    expect(html).toContain("disabled");
  });
});
