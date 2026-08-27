import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Card, CardBody, CardDescription, CardFooter, CardHeader, CardTitle } from "./card";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Card", () => {
  it("renders a div with the base card classes by default", () => {
    const html = renderToStaticMarkup(createElement(Card, null, "Content"));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("rounded-lg");
    expect(html).toContain("border-border");
  });

  it("applies the none padding class when padding is set to none", () => {
    const html = renderToStaticMarkup(createElement(Card, { padding: "none" }, "Content"));

    expect(html).toContain("[padding:0]");
    expect(html).toContain("[gap:0]");
  });

  it("composes Card with its header/title/description/body/footer parts in order", () => {
    const html = renderToStaticMarkup(
      createElement(
        Card,
        null,
        createElement(
          CardHeader,
          null,
          createElement(CardTitle, null, "Pricing engine"),
          createElement(CardDescription, null, "Sourced from Confluence")
        ),
        createElement(CardBody, null, "Body text"),
        createElement(CardFooter, null, "Footer text")
      )
    );

    expect(html).toContain("rounded-lg");
    expect(html).toContain("font-display");
    expect(html).toContain("text-sm text-muted");
    expect(html).toContain("[flex:1]");
    expect(html).toContain("bg-canvas");
    expect(html).toContain("Pricing engine");
    expect(html).toContain("Footer text");
    expect(html.indexOf("Pricing engine")).toBeLessThan(html.indexOf("Footer text"));
  });
});
