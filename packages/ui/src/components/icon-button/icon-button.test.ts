import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { IconButton } from "./icon-button";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("IconButton", () => {
  it("renders a native button with type=button and the base classes", () => {
    const html = renderToStaticMarkup(createElement(IconButton, null));

    expect(html.startsWith("<button")).toBe(true);
    expect(html.endsWith("</button>")).toBe(true);
    expect(html).toContain('type="button"');
    expect(html).toContain("rounded-md");
  });

  it("renders the native disabled attribute when disabled is passed", () => {
    const html = renderToStaticMarkup(createElement(IconButton, { disabled: true }));

    expect(html).toContain("disabled");
  });
});
