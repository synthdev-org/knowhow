import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { AgentKeysScreen } from "./AgentKeysScreen";

const NOW = new Date("2026-12-23T00:00:00.000Z");

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function agentKey(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "a1",
    userId: "u1",
    displayName: "Ada",
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2027-03-01T00:00:00.000Z",
    lastUsedAt: null,
    memoryWrite: false,
    ...overrides,
  };
}

describe("AgentKeysScreen", () => {
  it("lists keys and states the visibility floor", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { agentKeys: [agentKey()] }));
    render(<AgentKeysScreen apiDeps={{ fetchImpl }} now={() => NOW} />);

    expect(await screen.findByText("Ada")).toBeInTheDocument();
    expect(screen.getByText(/internal.*visibility floor/i)).toBeInTheDocument();
    expect(screen.getByText("Never")).toBeInTheDocument();
    expect((fetchImpl.mock.calls[0] as [string])[0]).toBe("/api/accounts/agent-keys");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows a read-only or read-and-write badge per key", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse(200, { agentKeys: [agentKey(), agentKey({ id: "a2", displayName: "Bob", memoryWrite: true })] }),
    );
    render(<AgentKeysScreen apiDeps={{ fetchImpl }} now={() => NOW} />);
    expect(await screen.findByText("Read-only")).toBeInTheDocument();
    expect(screen.getByText("Read and write")).toBeInTheDocument();
    expect(screen.getByText(/private to you/i)).toBeInTheDocument();
  });

  it("sends memoryWrite true when 'Can write memories' is checked", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { agentKeys: [] }))
      .mockResolvedValueOnce(jsonResponse(201, { id: "a2", token: "knk_x", displayName: "Ada", expiresAt: "2027-03-01T00:00:00.000Z", memoryWrite: true }));
    render(<AgentKeysScreen apiDeps={{ fetchImpl }} now={() => NOW} />);
    await userEvent.click(await screen.findByRole("button", { name: "Issue new key" }));
    const box = screen.getByRole("checkbox", { name: /can write memories/i });
    expect(box).not.toBeChecked();
    await userEvent.click(box);
    await userEvent.click(screen.getByRole("button", { name: "Issue key" }));
    await screen.findByTestId("issued-agent-key-token");
    expect(JSON.parse((fetchImpl.mock.calls[1] as [string, RequestInit])[1].body as string)).toEqual({ memoryWrite: true });
  });

  it("renders the empty state", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { agentKeys: [] }));
    render(<AgentKeysScreen apiDeps={{ fetchImpl }} now={() => NOW} />);
    expect(await screen.findByText(/no agent keys yet/i)).toBeInTheDocument();
  });

  it("renders an error state with a Retry that refetches", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(500, { error: "boom" }))
      .mockResolvedValueOnce(jsonResponse(200, { agentKeys: [agentKey()] }));
    render(<AgentKeysScreen apiDeps={{ fetchImpl }} now={() => NOW} />);

    await screen.findByRole("alert");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Ada")).toBeInTheDocument();
  });

  it("warns about an active key expiring within 14 days, not about later, past or revoked ones", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse(200, {
        agentKeys: [
          agentKey({ id: "soon", displayName: "Soon", expiresAt: "2026-12-30T00:00:00.000Z" }),
          agentKey({ id: "late", displayName: "Late", expiresAt: "2027-02-01T00:00:00.000Z" }),
          agentKey({ id: "rev", displayName: "Revoked", status: "revoked", expiresAt: "2026-12-25T00:00:00.000Z" }),
          agentKey({ id: "old", displayName: "Old", expiresAt: "2026-12-01T00:00:00.000Z" }),
        ],
      }),
    );
    render(<AgentKeysScreen apiDeps={{ fetchImpl }} now={() => NOW} />);

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent('"Soon" expires within 14 days');
    expect(notice).not.toHaveTextContent("Late");
    expect(notice).not.toHaveTextContent("Revoked");
    expect(notice).not.toHaveTextContent("Old");
  });

  it("issues a key, shows the secret once, and refetches without the secret after Done", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { agentKeys: [] }))
      .mockResolvedValueOnce(
        jsonResponse(201, { id: "a2", token: "knk_secret123", displayName: "Bob", expiresAt: "2027-03-01T00:00:00.000Z" }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { agentKeys: [agentKey({ id: "a2", displayName: "Bob" })] }));
    render(<AgentKeysScreen apiDeps={{ fetchImpl }} now={() => NOW} />);

    await userEvent.click(await screen.findByRole("button", { name: "Issue new key" }));
    await userEvent.type(screen.getByLabelText(/name/i), "Bob");
    await userEvent.click(screen.getByRole("button", { name: "Issue key" }));

    expect(await screen.findByTestId("issued-agent-key-token")).toHaveTextContent("knk_secret123");
    const [url, init] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/accounts/agent-keys");
    expect(JSON.parse(init.body as string)).toEqual({ displayName: "Bob", memoryWrite: false });

    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Bob")).toBeInTheDocument();
    expect(screen.queryByText("knk_secret123")).not.toBeInTheDocument();
  });

  it("shows an issue error with Retry and sends no displayName when blank", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { agentKeys: [] }))
      .mockResolvedValueOnce(jsonResponse(409, { error: "limit" }))
      .mockResolvedValueOnce(jsonResponse(201, { id: "a2", token: "knk_x", displayName: "Ada", expiresAt: "2027-03-01T00:00:00.000Z" }));
    render(<AgentKeysScreen apiDeps={{ fetchImpl }} now={() => NOW} />);

    await userEvent.click(await screen.findByRole("button", { name: "Issue new key" }));
    await userEvent.click(screen.getByRole("button", { name: "Issue key" }));
    const alert = await screen.findByRole("alert");
    expect(JSON.parse((fetchImpl.mock.calls[1] as [string, RequestInit])[1].body as string)).toEqual({ memoryWrite: false });

    await userEvent.click(alert.querySelector("button")!);
    expect(await screen.findByTestId("issued-agent-key-token")).toBeInTheDocument();
  });

  it("revokes a key after confirmation", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { agentKeys: [agentKey()] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    render(<AgentKeysScreen apiDeps={{ fetchImpl }} now={() => NOW} />);

    await userEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm revoke" }));

    await waitFor(() => expect(screen.getByText("revoked")).toBeInTheDocument());
    const [url, init] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/accounts/agent-keys/a1");
    expect(init.method).toBe("DELETE");
  });
});
