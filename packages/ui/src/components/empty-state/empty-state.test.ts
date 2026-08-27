import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EmptyState, EmptyStateIcon, EmptyStateTitle, EmptyStateDescription } from "./empty-state";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("EmptyState", () => {
  it("renders a div with the base classes by default", () => {
    const html = renderToStaticMarkup(createElement(EmptyState, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("flex-col");
  });

  it("renders icon, title, and description parts nested together as a well-formed composition", () => {
    const html = renderToStaticMarkup(
      createElement(
        EmptyState,
        null,
        createElement(EmptyStateIcon, null, "?"),
        createElement(EmptyStateTitle, null, "No pages yet"),
        createElement(EmptyStateDescription, null, "This tenant has not gone live.")
      )
    );

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("No pages yet");
    expect(html).toContain("This tenant has not gone live.");
    expect((html.match(/<div/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });
});
