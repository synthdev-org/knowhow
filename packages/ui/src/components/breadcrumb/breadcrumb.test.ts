import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Breadcrumb, BreadcrumbItem, BreadcrumbSeparator } from "./breadcrumb";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Breadcrumb", () => {
  it("renders a div with the base breadcrumb classes by default", () => {
    const html = renderToStaticMarkup(createElement(Breadcrumb, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("flex");
    expect(html).toContain("text-muted");
  });

  it("marks the current BreadcrumbItem with the standalone foreground text class", () => {
    const html = renderToStaticMarkup(createElement(BreadcrumbItem, { current: true }, "Pricing"));

    // "hover:text-foreground" is always present, so check for the standalone
    // "text-foreground" token added only when current, not substring containment.
    const classAttr = html.match(/class="([^"]*)"/)?.[1] ?? "";
    expect(classAttr.split(" ")).toContain("text-foreground");
  });

  it("does not apply the standalone current class to a non-current BreadcrumbItem", () => {
    const html = renderToStaticMarkup(createElement(BreadcrumbItem, null, "Engineering"));

    // "hover:text-foreground" is always present, so check for the standalone
    // "text-foreground" token (added only when current) rather than substring
    // containment, which would also match inside the hover-prefixed class.
    const classAttr = html.match(/class="([^"]*)"/)?.[1] ?? "";
    expect(classAttr.split(" ")).not.toContain("text-foreground");
    expect(html).toContain("text-muted");
  });

  it("composes Breadcrumb with items and a separator, preserving source order in the rendered markup", () => {
    const html = renderToStaticMarkup(
      createElement(
        Breadcrumb,
        null,
        createElement(BreadcrumbItem, null, "Knowledge base"),
        createElement(BreadcrumbSeparator, null, "/"),
        createElement(BreadcrumbItem, { current: true }, "Pricing")
      )
    );

    expect(html).toContain("Knowledge base");
    expect(html).toContain("text-faint");
    expect(html).toContain("Pricing");
    expect(html.indexOf("Knowledge base")).toBeLessThan(html.indexOf("Pricing"));
  });
});
