import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Pagination, PaginationItem } from "./pagination";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Pagination", () => {
  it("renders a div shell with the base classes by default", () => {
    const html = renderToStaticMarkup(createElement(Pagination, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("inline-flex");
  });

  it("renders a plain item without the active class by default", () => {
    const html = renderToStaticMarkup(createElement(PaginationItem, null, "1"));

    expect(html).not.toContain("bg-primary");
  });

  it("applies the active class to an item marked active", () => {
    const html = renderToStaticMarkup(createElement(PaginationItem, { active: true }, "2"));

    expect(html).toContain("bg-primary");
  });

  it("renders active and inactive items composed together inside the pagination", () => {
    const html = renderToStaticMarkup(
      createElement(
        Pagination,
        null,
        createElement(PaginationItem, null, "1"),
        createElement(PaginationItem, { active: true }, "2"),
        createElement(PaginationItem, null, "3"),
      ),
    );

    expect(html).toContain(">1<");
    expect(html).toContain(">2<");
    expect(html).toContain(">3<");
    expect(html).toContain("bg-primary");
  });
});
