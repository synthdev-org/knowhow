import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Skeleton } from "./skeleton";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Skeleton", () => {
  it("renders a div with the expected base placeholder classes", () => {
    const html = renderToStaticMarkup(createElement(Skeleton));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("block");
    expect(html).toContain("w-full");
    expect(html).toContain("h-4");
    expect(html).toContain("rounded-sm");
    expect(html).toContain("bg-overlay");
  });
});
