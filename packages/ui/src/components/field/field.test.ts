import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Field, FieldLabel, FieldHint, FieldError } from "./field";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Field", () => {
  it("renders a div with the base classes by default", () => {
    const html = renderToStaticMarkup(createElement(Field, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("flex-col");
  });

  it("renders label, hint, and error parts nested together as a well-formed composition", () => {
    const html = renderToStaticMarkup(
      createElement(
        Field,
        null,
        createElement(FieldLabel, null, "Tenant slug"),
        createElement(FieldHint, null, "Used in the wiki subdomain."),
        createElement(FieldError, null, "Slugs can only contain letters, numbers, and hyphens.")
      )
    );

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("Tenant slug");
    expect(html).toContain("Used in the wiki subdomain.");
    expect(html).toContain("Slugs can only contain letters, numbers, and hyphens.");
    expect((html.match(/<div/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });
});
