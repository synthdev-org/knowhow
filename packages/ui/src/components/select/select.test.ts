import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Select } from "./select";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Select", () => {
  it("renders a native select element by default", () => {
    const html = renderToStaticMarkup(createElement(Select, null, createElement("option", null, "Internal")));

    expect(html.startsWith("<select")).toBe(true);
  });

  it("applies the appearance-none class to strip native browser chrome", () => {
    const html = renderToStaticMarkup(createElement(Select));

    expect(html).toContain("[appearance:none]");
  });

  it("renders the disabled attribute when the disabled prop is passed", () => {
    const html = renderToStaticMarkup(createElement(Select, { disabled: true }));

    expect(html).toContain("disabled=\"\"");
  });
});
