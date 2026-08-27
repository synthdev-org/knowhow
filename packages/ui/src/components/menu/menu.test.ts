import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Menu, MenuItem, MenuSeparator } from "./menu";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Menu", () => {
  it("renders a div shell with the base classes by default", () => {
    const html = renderToStaticMarkup(createElement(Menu, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("bg-raised");
  });

  it("renders a plain item without the danger tone class by default", () => {
    const html = renderToStaticMarkup(createElement(MenuItem, null, "View page"));

    expect(html).not.toContain("text-danger");
  });

  it("applies the danger tone class to an item marked tone=danger", () => {
    const html = renderToStaticMarkup(createElement(MenuItem, { tone: "danger" }, "Delete page"));

    expect(html).toContain("text-danger");
  });

  it("renders items and a separator composed together inside the menu", () => {
    const html = renderToStaticMarkup(
      createElement(
        Menu,
        null,
        createElement(MenuItem, null, "View page"),
        createElement(MenuSeparator, null),
        createElement(MenuItem, { tone: "danger" }, "Delete page"),
      ),
    );

    expect(html).toContain("View page");
    expect(html).toContain("Delete page");
    expect(html).toContain("bg-border");
  });
});
