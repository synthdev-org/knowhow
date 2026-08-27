import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { LicenseStatusResponse } from "../../api/client";
import { LicenseStatusPanel } from "./LicenseStatusPanel";

describe("LicenseStatusPanel", () => {
  it("shows a loading skeleton and nothing else while loading", () => {
    render(<LicenseStatusPanel loading error={null} status={null} onRetry={vi.fn()} />);

    expect(screen.getByLabelText("Loading license status")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("renders a positive confirmation for a valid license", () => {
    const status: LicenseStatusResponse = { state: "valid" };

    render(<LicenseStatusPanel loading={false} error={null} status={status} onRetry={vi.fn()} />);

    expect(screen.getByText("Valid")).toBeInTheDocument();
    expect(screen.getByText(/all features are available/i)).toBeInTheDocument();
  });

  it("renders a warning with reason, disablesAt date, and self-hosted remediation", () => {
    const status: LicenseStatusResponse = {
      state: "warning",
      reason: "expired",
      notValidSince: "2026-07-01T00:00:00.000Z",
      disablesAt: "2026-07-31T00:00:00.000Z",
    };

    render(<LicenseStatusPanel loading={false} error={null} status={status} onRetry={vi.fn()} />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(/license token expired/i)).toBeInTheDocument();
    expect(screen.getByText(/july 31, 2026/i)).toBeInTheDocument();
    expect(screen.getByText(/contact your vendor to renew your license/i)).toBeInTheDocument();
  });

  it("renders a warning with managed-mode billing remediation", () => {
    const status: LicenseStatusResponse = {
      state: "warning",
      reason: "subscription_lapsed",
      notValidSince: "2026-07-01T00:00:00.000Z",
      disablesAt: "2026-07-31T00:00:00.000Z",
    };

    render(<LicenseStatusPanel loading={false} error={null} status={status} onRetry={vi.fn()} />);

    expect(screen.getByText(/update your billing details/i)).toBeInTheDocument();
  });

  it("renders a disabled state framed as blocking query-time functionality, distinct from warning", () => {
    const status: LicenseStatusResponse = {
      state: "disabled",
      reason: "trial_expired",
      notValidSince: "2026-06-01T00:00:00.000Z",
    };

    render(<LicenseStatusPanel loading={false} error={null} status={status} onRetry={vi.fn()} />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(/trial period ended/i)).toBeInTheDocument();
    expect(screen.getByText(/search and other query-time functionality are currently blocked/i)).toBeInTheDocument();
    // Distinguished from "warning" by more than color: heading text differs.
    expect(screen.getByRole("heading", { name: /license disabled/i })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /license warning/i })).not.toBeInTheDocument();
  });

  it("shows a danger alert with a retry action when there is an error, and nothing else", () => {
    render(
      <LicenseStatusPanel
        loading={false}
        error="You don't have permission to do that."
        status={null}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("You don't have permission to do that.");
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
    expect(screen.queryByLabelText("Loading license status")).not.toBeInTheDocument();
  });

  it("calls onRetry when the retry button is clicked", async () => {
    const onRetry = vi.fn();
    const user = userEvent.setup();

    render(<LicenseStatusPanel loading={false} error="Something went wrong. Try again." status={null} onRetry={onRetry} />);

    await user.click(screen.getByRole("button", { name: /retry/i }));

    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders nothing but the heading when there is no status, no error, and loading is done", () => {
    render(<LicenseStatusPanel loading={false} error={null} status={null} onRetry={vi.fn()} />);

    expect(screen.getByRole("heading", { name: "License" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Loading license status")).not.toBeInTheDocument();
  });
});
