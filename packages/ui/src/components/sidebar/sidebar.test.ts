import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Sidebar, SidebarItem } from "./sidebar";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Sidebar", () => {
  it("renders a div with the base navigation-rail classes by default", () => {
    const html = renderToStaticMarkup(createElement(Sidebar));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("flex-col");
    expect(html).toContain("bg-surface");
  });

  it("does not apply the active state classes to a SidebarItem by default", () => {
    const html = renderToStaticMarkup(createElement(SidebarItem, null, "Overview"));

    expect(html).not.toContain("bg-overlay text-primary");
  });

  it("applies the active state classes to a SidebarItem when active is passed", () => {
    const html = renderToStaticMarkup(createElement(SidebarItem, { active: true }, "Overview"));

    expect(html).toContain("bg-overlay text-primary");
  });

  it("renders SidebarItem composed inside Sidebar", () => {
    const html = renderToStaticMarkup(
      createElement(Sidebar, null, createElement(SidebarItem, { active: true }, "Overview"))
    );

    expect(html).toContain(">Overview</div>");
    expect(html).toContain("bg-overlay text-primary");
  });
});
