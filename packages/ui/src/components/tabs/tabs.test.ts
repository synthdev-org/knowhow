import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Tabs, TabsTrigger, TabsPanel } from "./tabs";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Tabs", () => {
  it("renders a div root with the base pill/track classes", () => {
    const html = renderToStaticMarkup(createElement(Tabs, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("inline-flex");
    expect(html).toContain("bg-overlay");
  });
});

describe("TabsTrigger", () => {
  it("applies the active surface classes and data-active when active is true", () => {
    const html = renderToStaticMarkup(createElement(TabsTrigger, { active: true }, "Overview"));

    expect(html).toContain("bg-surface");
    expect(html).toContain('data-active="true"');
  });

  it("omits the active surface classes and data-active attribute by default", () => {
    const html = renderToStaticMarkup(createElement(TabsTrigger, null, "Overview"));

    expect(html).not.toContain("bg-surface");
    expect(html).not.toContain("data-active");
  });
});

describe("TabsPanel", () => {
  it("renders a div with foreground text styling", () => {
    const html = renderToStaticMarkup(createElement(TabsPanel, null, "content"));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("text-foreground");
  });
});

describe("Tabs composition", () => {
  it("renders the active trigger, inactive trigger, and panel content together", () => {
    const html = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(
          Tabs,
          null,
          createElement(TabsTrigger, { active: true }, "Overview"),
          createElement(TabsTrigger, null, "Related"),
        ),
        createElement(TabsPanel, null, "Panel body"),
      ),
    );

    expect(html).toContain("Overview");
    expect(html).toContain("Related");
    expect(html).toContain("Panel body");
    expect(html).toContain("bg-surface");
  });
});
