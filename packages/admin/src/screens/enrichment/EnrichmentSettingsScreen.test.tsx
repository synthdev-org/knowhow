// Combined wiring + rendering coverage for EnrichmentSettingsScreen/
// EnrichmentSettingsPanel (docs/plans/plan-improve-code-indexing.md Phase 4
// — "Panel unit tests (mirroring SsoSettingsScreen.test.tsx/
// WikiExportSettingsScreen.test.tsx): loading/error/retry states; both
// switches render checked/unchecked from props; both disabled for a
// non-admin session; saving calls the mutation with the right payload; the
// Default/Custom badge reflects layer2IsDefault/layer4IsDefault") — no
// separate EnrichmentSettingsPanel.test.tsx, mirroring SsoSettingsScreen.
// test.tsx's own "one combined file" precedent.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { EnrichmentSettingsScreen } from "./EnrichmentSettingsScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function session(role: "admin" | "member" = "admin") {
  return { userId: "u1", tenantId: "t1", role };
}

function enrichmentLayerConfig(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    source: "code",
    layer2Enabled: false,
    layer4Enabled: false,
    layer2IsDefault: true,
    layer4IsDefault: true,
    ...overrides,
  };
}

describe("EnrichmentSettingsScreen", () => {
  it("shows a loading skeleton while the initial fetch is in flight", () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));

    render(<EnrichmentSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(screen.getByLabelText("Loading enrichment settings")).toBeInTheDocument();
  });

  it("fetches GET /api/accounts/session and GET /api/accounts/enrichment-config?source=code on mount and renders both switches from the response", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { enrichmentLayerConfig: enrichmentLayerConfig() }));

    render(<EnrichmentSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("switch", { name: "Extract detailed facts from code (propositions)" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Build a code entity/relationship graph (GraphRAG)" })).toBeInTheDocument();

    const urls = fetchImpl.mock.calls.map((call) => call[0] as string);
    expect(urls).toContain("/api/accounts/session");
    expect(urls).toContain("/api/accounts/enrichment-config?source=code");
  });

  it("maps a failed fetch to a danger alert with a retry action, and recovers on retry", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(503, { error: "unavailable" }))
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { enrichmentLayerConfig: enrichmentLayerConfig() }));
    const user = userEvent.setup();

    render(<EnrichmentSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("The server is temporarily unavailable. Try again shortly.");

    await user.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByRole("switch", { name: "Extract detailed facts from code (propositions)" })).toBeInTheDocument();
  });

  it("renders both switches unchecked when layer2Enabled/layer4Enabled are both false", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { enrichmentLayerConfig: enrichmentLayerConfig({ layer2Enabled: false, layer4Enabled: false }) }));

    render(<EnrichmentSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("switch", { name: "Extract detailed facts from code (propositions)" })).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "Build a code entity/relationship graph (GraphRAG)" })).not.toBeChecked();
  });

  it("renders both switches checked when layer2Enabled/layer4Enabled are both true", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { enrichmentLayerConfig: enrichmentLayerConfig({ layer2Enabled: true, layer4Enabled: true, layer2IsDefault: false, layer4IsDefault: false }) }));

    render(<EnrichmentSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("switch", { name: "Extract detailed facts from code (propositions)" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Build a code entity/relationship graph (GraphRAG)" })).toBeChecked();
  });

  it("renders both switches disabled (never hidden) for a member-role session", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("member")))
      .mockResolvedValueOnce(jsonResponse(200, { enrichmentLayerConfig: enrichmentLayerConfig() }));

    render(<EnrichmentSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("switch", { name: "Extract detailed facts from code (propositions)" })).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Build a code entity/relationship graph (GraphRAG)" })).toBeDisabled();
  });

  it("toggling the propositions switch calls PUT /enrichment-config with only layer2Enabled, shows a toast, and refreshes state in place", async () => {
    const updated = enrichmentLayerConfig({ layer2Enabled: true, layer2IsDefault: false });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { enrichmentLayerConfig: enrichmentLayerConfig() }))
      .mockResolvedValueOnce(jsonResponse(200, { enrichmentLayerConfig: updated }));
    const user = userEvent.setup();

    render(<EnrichmentSettingsScreen apiDeps={{ fetchImpl }} />);

    const layer2Switch = await screen.findByRole("switch", { name: "Extract detailed facts from code (propositions)" });
    await user.click(layer2Switch);

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/enrichment-config");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ source: "code", layer2Enabled: true });

    expect(await screen.findByRole("status")).toHaveTextContent("Indexing settings saved.");
    expect(screen.getByRole("switch", { name: "Extract detailed facts from code (propositions)" })).toBeChecked();
  });

  it("toggling the GraphRAG switch calls PUT /enrichment-config with only layer4Enabled", async () => {
    const updated = enrichmentLayerConfig({ layer4Enabled: true, layer4IsDefault: false });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { enrichmentLayerConfig: enrichmentLayerConfig() }))
      .mockResolvedValueOnce(jsonResponse(200, { enrichmentLayerConfig: updated }));
    const user = userEvent.setup();

    render(<EnrichmentSettingsScreen apiDeps={{ fetchImpl }} />);

    const layer4Switch = await screen.findByRole("switch", { name: "Build a code entity/relationship graph (GraphRAG)" });
    await user.click(layer4Switch);

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/enrichment-config");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ source: "code", layer4Enabled: true });
  });

  it("renders the GraphRAG layer's static-analysis hint text exactly", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { enrichmentLayerConfig: enrichmentLayerConfig() }));

    render(<EnrichmentSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByRole("switch", { name: "Build a code entity/relationship graph (GraphRAG)" });

    expect(
      screen.getByText(
        "Builds a code entity/relationship graph using real static analysis (parsing, not an LLM) for supported languages — free and deterministic. TypeScript/JavaScript, PHP, Go, and Python also get cross-file call resolution; other supported languages get file-local analysis only. Unsupported languages fall back to the older LLM-based extraction if you turn this on for them. Applies the next time a file is re-indexed — it does not re-process files already in the graph.",
      ),
    ).toBeInTheDocument();
  });

  it("shows the 'Default' badge for a layer with no saved override and 'Custom' once one exists", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { enrichmentLayerConfig: enrichmentLayerConfig({ layer2IsDefault: true, layer4IsDefault: false }) }));

    render(<EnrichmentSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByRole("switch", { name: "Extract detailed facts from code (propositions)" });

    expect(screen.getAllByText("Default")).toHaveLength(1);
    expect(screen.getAllByText("Custom")).toHaveLength(1);
  });
});
