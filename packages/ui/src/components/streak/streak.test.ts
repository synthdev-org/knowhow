import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Streak, StreakCount, StreakLabel } from "./streak";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Streak", () => {
  it("renders a div by default", () => {
    const html = renderToStaticMarkup(createElement(Streak, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
  });

  it("composes count and label parts inside Streak", () => {
    const html = renderToStaticMarkup(
      createElement(Streak, null, createElement(StreakCount, null, "12"), createElement(StreakLabel, null, "day streak"))
    );

    expect(html).toContain("12");
    expect(html).toContain("day streak");
  });
});
