// Wiring-only tests: `LicenseScreen` owns fetch/loading/error state and
// delegates all rendering to `LicenseStatusPanel` (see LicenseStatusPanel.tsx
// and its own test file for full loading/error/valid/warning/disabled
// rendering coverage). These tests exist to prove the wiring itself — the
// right endpoint is called, loading/error/success state is tracked
// correctly, and retry re-issues the same request — not to re-assert every
// rendered detail LicenseStatusPanel.test.tsx already covers directly.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { LicenseScreen } from "./LicenseScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("LicenseScreen", () => {
  it("shows a loading skeleton while the request is in flight", () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));

    render(<LicenseScreen apiDeps={{ fetchImpl }} />);

    expect(screen.getByLabelText("Loading license status")).toBeInTheDocument();
  });

  it("fetches GET /api/accounts/license on mount and renders the resolved status", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { state: "valid" }));

    render(<LicenseScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("Valid")).toBeInTheDocument();

    const [url] = fetchImpl.mock.calls[0] as [string];
    expect(url).toBe("/api/accounts/license");
  });

  it("maps a failed fetch to a danger alert with a retry action", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(403, { error: "forbidden" }));

    render(<LicenseScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("You don't have permission to do that.");
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it("retry re-issues the same request and recovers on success", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(500, { error: "internal_error" }))
      .mockResolvedValueOnce(jsonResponse(200, { state: "valid" }));
    const user = userEvent.setup();

    render(<LicenseScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Valid")).toBeInTheDocument();
    const [url] = fetchImpl.mock.calls[1] as [string];
    expect(url).toBe("/api/accounts/license");
  });

  it("shows a network error message on a network failure", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("network down"));

    render(<LicenseScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/network error/i);
  });
});
