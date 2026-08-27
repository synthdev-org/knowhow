import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Readout, ReadoutLabel, ReadoutValue } from "./readout";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Readout", () => {
  it("renders a div with the base column-stack classes by default", () => {
    const html = renderToStaticMarkup(createElement(Readout));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("inline-flex");
    expect(html).toContain("flex-col");
  });

  it("renders ReadoutValue and ReadoutLabel composed inside Readout", () => {
    const html = renderToStaticMarkup(
      createElement(
        Readout,
        null,
        createElement(ReadoutValue, null, "42s"),
        createElement(ReadoutLabel, null, "AVG RENDER")
      )
    );

    expect(html).toContain(">42s</div>");
    expect(html).toContain(">AVG RENDER</div>");
    expect(html).toContain("font-mono");
    expect(html).toContain("[text-transform:uppercase]");
  });
});
