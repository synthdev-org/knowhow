import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { UsageSummaryRowDto } from "@knowhow/accounts/http-contract";

import { CallSiteBreakdownChart, resolveClickedCategory, shapeBreakdownData } from "./CallSiteBreakdownChart";

function row(overrides: Partial<UsageSummaryRowDto> = {}): UsageSummaryRowDto {
  return {
    groupKey: "layer1_prefix_fusion",
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 1,
    callCount: 10,
    errorCount: 0,
    ...overrides,
  };
}

describe("shapeBreakdownData", () => {
  it("sorts rows descending by cost", () => {
    const rows = [row({ groupKey: "a", costUsd: 1 }), row({ groupKey: "b", costUsd: 5 }), row({ groupKey: "c", costUsd: 3 })];

    expect(shapeBreakdownData(rows).map((point) => point.key)).toEqual(["b", "c", "a"]);
  });

  it("sums input and output tokens into a single tokens field", () => {
    const rows = [row({ groupKey: "a", inputTokens: 100, outputTokens: 50 })];

    expect(shapeBreakdownData(rows)[0]).toMatchObject({ key: "a", tokens: 150 });
  });

  it("treats a null costUsd as zero cost, not a missing/NaN point", () => {
    const rows = [row({ groupKey: "a", costUsd: null })];

    expect(shapeBreakdownData(rows)[0]).toMatchObject({ key: "a", costUsd: 0 });
  });

  it("is empty for the zero-rows case", () => {
    expect(shapeBreakdownData([])).toEqual([]);
  });
});

describe("resolveClickedCategory", () => {
  it("returns the activeLabel when it is a string", () => {
    expect(resolveClickedCategory({ activeLabel: "wiki_page_synthesis" })).toBe("wiki_page_synthesis");
  });

  it("returns undefined when activeLabel is missing", () => {
    expect(resolveClickedCategory({})).toBeUndefined();
  });

  it("returns undefined for a null chart state (click outside the plotted area)", () => {
    expect(resolveClickedCategory(null)).toBeUndefined();
  });

  it("returns undefined when activeLabel is not a string", () => {
    expect(resolveClickedCategory({ activeLabel: 42 })).toBeUndefined();
  });
});

describe("CallSiteBreakdownChart", () => {
  it("renders an SVG chart from fixture rows without crashing", () => {
    const rows = [row({ groupKey: "layer1_prefix_fusion" }), row({ groupKey: "wiki_page_synthesis", costUsd: 5 })];

    const { container } = render(<CallSiteBreakdownChart rows={rows} />);

    expect(container.querySelector("svg")).toBeInTheDocument();
  });

  it("renders without crashing for the zero-rows case", () => {
    const { container } = render(<CallSiteBreakdownChart rows={[]} />);

    expect(container.querySelector("svg")).toBeInTheDocument();
  });
});
