import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Radio } from "./radio";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Radio", () => {
  it("renders a native input with type radio by default", () => {
    const html = renderToStaticMarkup(createElement(Radio));

    expect(html.startsWith("<input")).toBe(true);
    expect(html).toContain('type="radio"');
  });

  it("applies the accent-color base class that ties the control to the DS primary color", () => {
    const html = renderToStaticMarkup(createElement(Radio));

    expect(html).toContain("[accent-color:var(--ds-color-semantic-primary)]");
  });

  it("renders the disabled attribute when the disabled prop is passed", () => {
    const html = renderToStaticMarkup(createElement(Radio, { disabled: true }));

    expect(html).toContain("disabled=\"\"");
  });
});
