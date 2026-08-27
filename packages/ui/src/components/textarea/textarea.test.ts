import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Textarea } from "./textarea";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Textarea", () => {
  it("renders a textarea element with the base field classes", () => {
    const html = renderToStaticMarkup(createElement(Textarea, null));

    expect(html.startsWith("<textarea")).toBe(true);
    expect(html).toContain("rounded-md");
    expect(html).toContain("bg-surface");
  });

  it("renders the disabled attribute when passed", () => {
    const html = renderToStaticMarkup(createElement(Textarea, { disabled: true }));

    expect(html).toContain("disabled");
  });
});
