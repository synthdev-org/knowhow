import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ApiKeysScreen } from "./ApiKeysScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function apiKey(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "k1",
    accessLevel: "internal",
    subject: "ci-pipeline",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: null,
    ...overrides,
  };
}

describe("ApiKeysScreen", () => {
  it("renders key summaries from the list response", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse(200, {
        apiKeys: [
          apiKey({ id: "k1", subject: "ci-pipeline", accessLevel: "internal" }),
          apiKey({ id: "k2", subject: "reporting-bot", accessLevel: "restricted", status: "revoked" }),
        ],
      }),
    );

    render(<ApiKeysScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("ci-pipeline")).toBeInTheDocument();
    expect(screen.getByText("reporting-bot")).toBeInTheDocument();
    expect(screen.getByText("internal")).toBeInTheDocument();
    expect(screen.getByText("restricted")).toBeInTheDocument();

    const [url] = fetchImpl.mock.calls[0] as [string];
    expect(url).toBe("/api/accounts/api-keys");
  });

  it("renders a non-null lastUsedAt as a formatted date/time, not the raw ISO string", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse(200, {
        apiKeys: [apiKey({ id: "k1", subject: "ci-pipeline", lastUsedAt: "2026-09-01T12:34:00.000Z" })],
      }),
    );

    render(<ApiKeysScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("ci-pipeline");
    expect(screen.getByText(/^Sep 1, 2026, \d{2}:\d{2} (AM|PM)$/)).toBeInTheDocument();
    expect(screen.queryByText("2026-09-01T12:34:00.000Z")).not.toBeInTheDocument();
  });

  it("renders an empty state, not a bare table with only headers, when the tenant has no API keys", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { apiKeys: [] }));

    render(<ApiKeysScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText(/no api keys yet/i)).toBeInTheDocument();
    expect(screen.queryByText("Subject")).not.toBeInTheDocument();
  });

  it("never renders tenantId or hash material even if the server response happened to include it", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse(200, {
        apiKeys: [
          {
            ...apiKey({ id: "k1", subject: "ci-pipeline" }),
            // Simulates a server-side leak — the contract's ApiKeyDto never
            // declares these fields, but nothing stops a raw JSON payload
            // from carrying them; the screen must not render them anyway.
            tenantId: "tenant-should-not-render-9f3a",
            keyHash: "hash-should-not-render-9f3a",
          },
        ],
      }),
    );

    render(<ApiKeysScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("ci-pipeline");

    expect(screen.queryByText(/tenant-should-not-render-9f3a/)).not.toBeInTheDocument();
    expect(screen.queryByText(/hash-should-not-render-9f3a/)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("tenant-should-not-render-9f3a");
    expect(document.body.textContent).not.toContain("hash-should-not-render-9f3a");
  });

  it("renders the raw token from the issue response exactly once, and it is gone after the modal closes", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { apiKeys: [] }))
      .mockResolvedValueOnce(
        jsonResponse(201, {
          id: "k2",
          token: "kh_live_rawtoken_9f3a8b7c",
          accessLevel: "internal",
          subject: "new-service",
        }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { apiKeys: [apiKey({ id: "k2", subject: "new-service" })] }));
    const user = userEvent.setup();

    render(<ApiKeysScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /issue new key/i }));
    await user.type(screen.getByLabelText("Subject"), "new-service");
    await user.click(screen.getByRole("button", { name: /^issue key$/i }));

    // Shown exactly once.
    const tokenNodes = await screen.findAllByText("kh_live_rawtoken_9f3a8b7c");
    expect(tokenNodes).toHaveLength(1);
    expect(screen.getByText(/will not/i, { exact: false })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /done/i }));

    // Gone after the modal closes — never persisted anywhere in the DOM.
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect(screen.queryByText("kh_live_rawtoken_9f3a8b7c")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("kh_live_rawtoken_9f3a8b7c");
  });

  it("copies the raw token to the clipboard when the copy button is clicked", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { apiKeys: [] }))
      .mockResolvedValueOnce(
        jsonResponse(201, {
          id: "k3",
          token: "kh_live_copytoken_1a2b3c",
          accessLevel: "public",
          subject: "copy-target",
        }),
      );
    // userEvent.setup() installs jsdom's (otherwise absent) Clipboard stub
    // on `navigator.clipboard` — a real read/write implementation, not a
    // vi.fn() spy, so this is asserted by reading the value back rather
    // than inspecting call args.
    const user = userEvent.setup();

    render(<ApiKeysScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /issue new key/i }));
    await user.type(screen.getByLabelText("Subject"), "copy-target");
    await user.click(screen.getByRole("button", { name: /^issue key$/i }));

    await screen.findByText("kh_live_copytoken_1a2b3c");
    await user.click(screen.getByRole("button", { name: /^copy$/i }));

    await waitFor(async () => {
      expect(await window.navigator.clipboard.readText()).toBe("kh_live_copytoken_1a2b3c");
    });
    expect(await screen.findByRole("button", { name: /^copied$/i })).toBeInTheDocument();
  });

  it("calls the api client to revoke a key after confirmation", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { apiKeys: [apiKey({ id: "k1", subject: "ci-pipeline" })] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const user = userEvent.setup();

    render(<ApiKeysScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("ci-pipeline");
    await user.click(screen.getByRole("button", { name: /^revoke$/i }));
    await user.click(screen.getByRole("button", { name: /confirm revoke/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const [url, init] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/accounts/api-keys/k1");
    expect(init.method).toBe("DELETE");
  });

  it("does not auto-retry a failed revoke — it offers an explicit retry instead", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { apiKeys: [apiKey({ id: "k1", subject: "ci-pipeline" })] }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "internal_error" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const user = userEvent.setup();

    render(<ApiKeysScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("ci-pipeline");
    await user.click(screen.getByRole("button", { name: /^revoke$/i }));
    await user.click(screen.getByRole("button", { name: /confirm revoke/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent("internal_error");
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/api-keys/k1");
    expect(init.method).toBe("DELETE");
  });

  it("does not auto-retry a failed issue — it offers an explicit retry that re-issues the same request", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { apiKeys: [] }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "internal_error" }))
      .mockResolvedValueOnce(
        jsonResponse(201, {
          id: "k4",
          token: "kh_live_retrytoken_5d6e7f",
          accessLevel: "internal",
          subject: "retry-target",
        }),
      );
    const user = userEvent.setup();

    render(<ApiKeysScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /issue new key/i }));
    await user.type(screen.getByLabelText("Subject"), "retry-target");
    await user.click(screen.getByRole("button", { name: /^issue key$/i }));

    // Failure surfaces inline in the modal — no auto-retry.
    expect(await screen.findByRole("alert")).toHaveTextContent("internal_error");
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole("button", { name: /retry/i }));

    // Exactly one more POST fires, with the same submitted body.
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [firstUrl, firstInit] = fetchImpl.mock.calls[1] as [string, RequestInit];
    const [retryUrl, retryInit] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(retryUrl).toBe("/api/accounts/api-keys");
    expect(retryUrl).toBe(firstUrl);
    expect(retryInit.method).toBe("POST");
    expect(retryInit.body).toBe(firstInit.body);
    expect(JSON.parse(retryInit.body as string)).toEqual({ accessLevel: "internal", subject: "retry-target" });

    // Success renders the raw token after the retried attempt.
    expect(await screen.findByText("kh_live_retrytoken_5d6e7f")).toBeInTheDocument();
  });

  it("Escape closes the issue-key modal and returns focus to the triggering button, same as Cancel", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { apiKeys: [] }));
    const user = userEvent.setup();

    render(<ApiKeysScreen apiDeps={{ fetchImpl }} />);

    const triggerButton = await screen.findByRole("button", { name: /issue new key/i });
    await user.click(triggerButton);
    await screen.findByRole("dialog");

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(triggerButton).toHaveFocus();
  });

  it("Escape on the issued-key view acknowledges it (same as Done) instead of bypassing the copy-it-now warning", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { apiKeys: [] }))
      .mockResolvedValueOnce(
        jsonResponse(201, {
          id: "k5",
          token: "kh_live_escapetoken_2c3d4e",
          accessLevel: "internal",
          subject: "escape-target",
        }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { apiKeys: [apiKey({ id: "k5", subject: "escape-target" })] }));
    const user = userEvent.setup();

    render(<ApiKeysScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /issue new key/i }));
    await user.type(screen.getByLabelText("Subject"), "escape-target");
    await user.click(screen.getByRole("button", { name: /^issue key$/i }));

    await screen.findByText("kh_live_escapetoken_2c3d4e");

    await user.keyboard("{Escape}");

    // Same end state as clicking "Done": modal closes, list is re-fetched,
    // and the raw token is gone from the DOM rather than left dangling
    // behind an un-trapped dialog.
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText("kh_live_escapetoken_2c3d4e")).not.toBeInTheDocument();
  });
});
