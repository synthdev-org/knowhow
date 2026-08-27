import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Leaderboard, LeaderboardRow, LeaderboardRank, LeaderboardName, LeaderboardScore } from "./leaderboard";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Leaderboard", () => {
  it("renders a div shell with the base classes by default", () => {
    const html = renderToStaticMarkup(createElement(Leaderboard, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("rounded-lg");
  });

  it("applies the leader tone class to a row marked place=leader", () => {
    const html = renderToStaticMarkup(createElement(LeaderboardRow, { place: "leader" }, "row"));

    expect(html).toContain("bg-warning");
  });

  it("does not apply the leader tone class to a row without place", () => {
    const html = renderToStaticMarkup(createElement(LeaderboardRow, null, "row"));

    expect(html).not.toContain("bg-warning");
  });

  it("renders row/rank/name/score parts composed together inside the leaderboard", () => {
    const html = renderToStaticMarkup(
      createElement(
        Leaderboard,
        null,
        createElement(
          LeaderboardRow,
          { place: "leader" },
          createElement(LeaderboardRank, null, "1"),
          createElement(LeaderboardName, null, "Priya"),
          createElement(LeaderboardScore, null, "1,204"),
        ),
      ),
    );

    expect(html).toContain("Priya");
    expect(html).toContain("1,204");
    expect(html).toContain("font-mono");
  });
});
