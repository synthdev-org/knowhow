import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Button } from "./button";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Button", () => {
  it("renders a native button with type=button by default", () => {
    const html = renderToStaticMarkup(createElement(Button, null, "Button"));

    expect(html.startsWith("<button")).toBe(true);
    expect(html).toContain('type="button"');
  });

  it("applies the ghost intent class", () => {
    const html = renderToStaticMarkup(createElement(Button, { intent: "ghost" }, "Ghost"));

    expect(html).toContain("[background:transparent]");
  });

  it("applies the primary intent class", () => {
    const html = renderToStaticMarkup(createElement(Button, { intent: "primary" }, "Primary"));

    expect(html).toContain("[background:var(--ds-color-semantic-primary)]");
    expect(html).toContain("text-canvas");
  });

  it("applies the secondary intent class", () => {
    const html = renderToStaticMarkup(createElement(Button, { intent: "secondary" }, "Secondary"));

    expect(html).toContain("[background:var(--ds-color-semantic-surface)]");
    expect(html).not.toContain("[background:var(--ds-color-semantic-primary)]");
  });

  it("renders the disabled attribute when disabled is passed", () => {
    const html = renderToStaticMarkup(
      createElement(Button, { intent: "primary", disabled: true }, "Disabled")
    );

    expect(html).toContain("disabled");
  });
});
