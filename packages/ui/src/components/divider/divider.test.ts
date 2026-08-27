import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Divider } from "./divider";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Divider", () => {
  it("renders an hr with the base classes by default", () => {
    const html = renderToStaticMarkup(createElement(Divider, null));

    expect(html.startsWith("<hr")).toBe(true);
    expect(html).toContain("bg-border");
  });

  it("applies the vertical orientation classes when orientation is vertical", () => {
    const html = renderToStaticMarkup(createElement(Divider, { orientation: "vertical" }));

    expect(html).toContain("[width:1px]");
  });
});
