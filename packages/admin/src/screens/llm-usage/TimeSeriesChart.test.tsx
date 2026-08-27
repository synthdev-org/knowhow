import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { UsageSummaryRowDto } from "@knowhow/accounts/http-contract";

import type { SpikeFlag } from "./needs-attention";
import { resolveClickedDay, shapeTimeSeriesData, TimeSeriesChart } from "./TimeSeriesChart";

function row(overrides: Partial<UsageSummaryRowDto> = {}): UsageSummaryRowDto {
  return {
    groupKey: "2026-08-01",
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 1,
    callCount: 10,
    errorCount: 0,
    ...overrides,
  };
}

describe("shapeTimeSeriesData", () => {
  it("maps a row to its matching day's point, carrying the spike flag", () => {
    const rows = [row({ groupKey: "2026-08-01", costUsd: 5, callCount: 20 })];
    const flags: SpikeFlag[] = [{ day: "2026-08-01", isSpike: true }];

    expect(shapeTimeSeriesData(rows, flags)).toEqual([{ day: "2026-08-01", costUsd: 5, callCount: 20, isSpike: true }]);
  });

  it("fills a day with zero cost/calls when no row exists for it (the zero-rows case)", () => {
    const flags: SpikeFlag[] = [
      { day: "2026-08-01", isSpike: false },
      { day: "2026-08-02", isSpike: false },
    ];

    expect(shapeTimeSeriesData([], flags)).toEqual([
      { day: "2026-08-01", costUsd: 0, callCount: 0, isSpike: false },
      { day: "2026-08-02", costUsd: 0, callCount: 0, isSpike: false },
    ]);
  });

  it("treats a null costUsd on a present row as zero cost, not a missing point", () => {
    const rows = [row({ groupKey: "2026-08-01", costUsd: null, callCount: 3 })];
    const flags: SpikeFlag[] = [{ day: "2026-08-01", isSpike: false }];

    expect(shapeTimeSeriesData(rows, flags)).toEqual([{ day: "2026-08-01", costUsd: 0, callCount: 3, isSpike: false }]);
  });

  it("is empty when there are no visible days to render", () => {
    expect(shapeTimeSeriesData([row()], [])).toEqual([]);
  });
});

describe("resolveClickedDay", () => {
  it("returns the activeLabel when it is a string", () => {
    expect(resolveClickedDay({ activeLabel: "2026-08-01" })).toBe("2026-08-01");
  });

  it("returns undefined when activeLabel is missing", () => {
    expect(resolveClickedDay({})).toBeUndefined();
  });

  it("returns undefined for a null chart state (click outside the plotted area)", () => {
    expect(resolveClickedDay(null)).toBeUndefined();
  });

  it("returns undefined when activeLabel is not a string", () => {
    expect(resolveClickedDay({ activeLabel: 42 })).toBeUndefined();
  });
});

describe("TimeSeriesChart", () => {
  it("renders an SVG chart from fixture rows without crashing", () => {
    const rows = [row({ groupKey: "2026-08-01" }), row({ groupKey: "2026-08-02" })];
    const flags: SpikeFlag[] = [
      { day: "2026-08-01", isSpike: false },
      { day: "2026-08-02", isSpike: false },
    ];

    const { container } = render(<TimeSeriesChart rows={rows} spikeFlags={flags} />);

    expect(container.querySelector("svg")).toBeInTheDocument();
  });

  it("renders a spike marker with a text alternative only for the flagged day", () => {
    const rows = [row({ groupKey: "2026-08-01", costUsd: 1 }), row({ groupKey: "2026-08-02", costUsd: 20 })];
    const flags: SpikeFlag[] = [
      { day: "2026-08-01", isSpike: false },
      { day: "2026-08-02", isSpike: true },
    ];

    render(<TimeSeriesChart rows={rows} spikeFlags={flags} />);

    expect(screen.getByText("Spike: 2026-08-02")).toBeInTheDocument();
    expect(screen.queryByText("Spike: 2026-08-01")).not.toBeInTheDocument();
  });

  it("renders no spike markers when no day is flagged", () => {
    const rows = [row({ groupKey: "2026-08-01" })];
    const flags: SpikeFlag[] = [{ day: "2026-08-01", isSpike: false }];

    const { container } = render(<TimeSeriesChart rows={rows} spikeFlags={flags} />);

    expect(container.querySelector('[data-testid^="spike-marker-"]')).not.toBeInTheDocument();
  });
});
