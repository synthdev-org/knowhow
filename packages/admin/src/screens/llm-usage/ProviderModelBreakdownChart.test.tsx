import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { UsageSummaryRowDto } from "@knowhow/accounts/http-contract";

import { ProviderModelBreakdownChart } from "./ProviderModelBreakdownChart";

function row(overrides: Partial<UsageSummaryRowDto> = {}): UsageSummaryRowDto {
  return {
    groupKey: "openai",
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 1,
    callCount: 10,
    errorCount: 0,
    ...overrides,
  };
}

describe("ProviderModelBreakdownChart", () => {
  it("renders a labeled panel for each of the two dimensions", () => {
    render(<ProviderModelBreakdownChart providerRows={[row({ groupKey: "openai" })]} modelRows={[row({ groupKey: "gpt-4o" })]} />);

    expect(screen.getByText("By provider")).toBeInTheDocument();
    expect(screen.getByText("By model")).toBeInTheDocument();
  });

  it("renders two independent charts without crashing", () => {
    const { container } = render(<ProviderModelBreakdownChart providerRows={[row({ groupKey: "openai" })]} modelRows={[row({ groupKey: "gpt-4o" }), row({ groupKey: "gpt-4o-mini", costUsd: 0.5 })]} />);

    expect(container.querySelectorAll("svg").length).toBe(2);
  });

  it("renders without crashing for the zero-rows case on both dimensions", () => {
    const { container } = render(<ProviderModelBreakdownChart providerRows={[]} modelRows={[]} />);

    expect(container.querySelectorAll("svg").length).toBe(2);
  });
});
