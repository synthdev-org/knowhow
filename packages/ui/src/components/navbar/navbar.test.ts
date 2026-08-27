import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Navbar, NavbarItem } from "./navbar";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Navbar", () => {
  it("renders a div shell with the base classes by default", () => {
    const html = renderToStaticMarkup(createElement(Navbar, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("flex");
  });

  it("renders a plain item without the active or locked classes by default", () => {
    const html = renderToStaticMarkup(createElement(NavbarItem, null, "Search"));

    expect(html).not.toContain("bg-surface");
    expect(html).not.toContain("cursor-not-allowed");
  });

  it("applies the active class to an item marked active", () => {
    const html = renderToStaticMarkup(createElement(NavbarItem, { active: true }, "Wiki"));

    expect(html).toContain("bg-surface");
  });

  it("applies the locked class to an item marked locked", () => {
    const html = renderToStaticMarkup(createElement(NavbarItem, { locked: true }, "Analytics (soon)"));

    expect(html).toContain("cursor-not-allowed");
  });

  it("renders active and locked items composed together inside the navbar", () => {
    const html = renderToStaticMarkup(
      createElement(
        Navbar,
        null,
        createElement(NavbarItem, { active: true }, "Wiki"),
        createElement(NavbarItem, null, "Search"),
        createElement(NavbarItem, { locked: true }, "Analytics (soon)"),
      ),
    );

    expect(html).toContain("Wiki");
    expect(html).toContain("Analytics (soon)");
    expect(html).toContain("bg-surface");
    expect(html).toContain("cursor-not-allowed");
  });
});
