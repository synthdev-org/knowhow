import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Stat, StatDelta, StatLabel, StatValue } from "./stat";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Stat", () => {
  it("renders a div by default", () => {
    const html = renderToStaticMarkup(createElement(Stat, null, "Content"));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
  });

  it("composes label, value and delta parts inside Stat", () => {
    const html = renderToStaticMarkup(
      createElement(
        Stat,
        null,
        createElement(StatLabel, null, "Revenue"),
        createElement(StatValue, null, "$42"),
        createElement(StatDelta, null, "+3%")
      )
    );

    expect(html).toContain("Revenue");
    expect(html).toContain("$42");
    expect(html).toContain("+3%");
  });

  it("applies the success tone class when tone is up", () => {
    const html = renderToStaticMarkup(createElement(StatDelta, { tone: "up" }, "+3%"));

    expect(html).toContain("text-success");
    expect(html).not.toContain("text-danger");
  });

  it("applies the danger tone class when tone is down", () => {
    const html = renderToStaticMarkup(createElement(StatDelta, { tone: "down" }, "-3%"));

    expect(html).toContain("text-danger");
    expect(html).not.toContain("text-success");
  });

  it("applies no tone class when tone is omitted", () => {
    const html = renderToStaticMarkup(createElement(StatDelta, null, "0%"));

    expect(html).not.toContain("text-success");
    expect(html).not.toContain("text-danger");
  });
});
