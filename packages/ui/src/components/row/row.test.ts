import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Row } from "./row";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Row", () => {
  it("renders a div with the base row/gap classes by default", () => {
    const html = renderToStaticMarkup(createElement(Row));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("flex-row");
    expect(html).toContain("gap-sm");
  });

  it("applies the requested gap class from the gap prop", () => {
    const html = renderToStaticMarkup(createElement(Row, { gap: "lg" }));

    expect(html).toContain("gap-lg");
  });

  it("applies the requested justify class from the justify prop", () => {
    const html = renderToStaticMarkup(createElement(Row, { justify: "between" }));

    expect(html).toContain("justify-between");
  });

  it("applies the requested align class from the align prop", () => {
    const html = renderToStaticMarkup(createElement(Row, { align: "end" }));

    expect(html).toContain("items-end");
  });
});
