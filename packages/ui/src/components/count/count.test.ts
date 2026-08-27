import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Count } from "./count";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Count", () => {
  it("renders a div with the base classes by default", () => {
    const html = renderToStaticMarkup(createElement(Count, null, "3"));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("rounded-full");
    expect(html).not.toContain("bg-danger");
  });

  it("applies the dot classes when dot is true", () => {
    const html = renderToStaticMarkup(createElement(Count, { dot: true }));

    expect(html).toContain("bg-danger");
  });
});
