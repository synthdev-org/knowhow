import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Badge } from "./badge";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Badge", () => {
  it("renders a span with the base badge classes by default", () => {
    const html = renderToStaticMarkup(createElement(Badge, null, "Neutral"));

    expect(html.startsWith("<span")).toBe(true);
    expect(html).toContain("rounded-full");
    expect(html).toContain("border");
  });

  it("applies no extra background override for the neutral tone", () => {
    const html = renderToStaticMarkup(createElement(Badge, { tone: "neutral" }, "Neutral"));

    expect(html).toContain("[background:var(--ds-color-semantic-surface)]");
    expect(html).not.toContain("[border-color:transparent]");
  });

  it("applies the primary tone class", () => {
    const html = renderToStaticMarkup(createElement(Badge, { tone: "primary" }, "Primary"));

    expect(html).toContain("[background:var(--ds-color-semantic-primary)]");
    expect(html).toContain("text-canvas");
  });

  it("applies the success tone class", () => {
    const html = renderToStaticMarkup(createElement(Badge, { tone: "success" }, "Success"));

    expect(html).toContain("[background:var(--ds-color-semantic-success)]");
    expect(html).not.toContain("[background:var(--ds-color-semantic-primary)]");
  });

  it("applies the danger tone class", () => {
    const html = renderToStaticMarkup(createElement(Badge, { tone: "danger" }, "Danger"));

    expect(html).toContain("[background:var(--ds-color-semantic-danger)]");
    expect(html).not.toContain("[background:var(--ds-color-semantic-success)]");
  });
});
