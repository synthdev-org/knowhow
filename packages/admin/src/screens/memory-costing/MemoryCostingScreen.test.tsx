// Screen + panel coverage for the memory costing screen (plan-agent-memory.md Phase 4, P4-9), one combined file per the
// EnrichmentSettingsScreen precedent.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { MemoryCostingScreen } from "./MemoryCostingScreen";

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const session = (role: "admin" | "member" = "admin") => ({ userId: "u1", tenantId: "t1", role });

function costing(overrides: Record<string, unknown> = {}) {
  return {
    observationsEnabled: false,
    captureAllowed: true,
    spendLimitMicroUsd: 5_000_000,
    period: "monthly",
    perRunTokenCap: null,
    modelTier: "general",
    groupingModelTier: null,
    beliefModelTier: null,
    clusterSizeCap: 20,
    minIntervalMinutes: 60,
    defaultTtlDays: null,
    llmConcurrency: 2,
    alertPct: null,
    reflectEnabled: false,
    reflectSpendLimitMicroUsd: null,
    reflectMemberRatePerMin: 6,
    isDefault: true,
    lastRunAt: null,
    lastStopReason: null,
    lastRunNotesProcessed: null,
    ...overrides,
  };
}
function spend(overrides: Record<string, unknown> = {}) {
  return { period: "monthly", periodStart: "2026-12-01", spendUsd: 1.25, unpriced: false, inputTokens: 1, outputTokens: 1, callCount: 1, lastRunAt: "2026-12-26T10:00:00Z", lastStopReason: "budget_exhausted", lastRunNotesProcessed: 7, reflect: { spendUsd: 0.5, unpriced: false, inputTokens: 1, outputTokens: 1, callCount: 3 }, ...overrides };
}
/** Routes by URL and method, not call order: reordering or parallelising the three loads does not matter. */
function routed(opts: { role?: "admin" | "member"; c?: unknown; s?: unknown; puts?: Response[]; getCosting?: Response } = {}) {
  const puts = [...(opts.puts ?? [])];
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/accounts/session") return json(200, session(opts.role ?? "admin"));
    if (url === "/api/accounts/memory-costing/spend") return json(200, { spend: opts.s ?? spend() });
    if (url === "/api/accounts/memory-costing" && init?.method === "PUT") return puts.shift() ?? json(200, { memoryCosting: costing({ isDefault: false }) });
    if (url === "/api/accounts/memory-costing") return opts.getCosting?.clone() ?? json(200, { memoryCosting: opts.c ?? costing() });
    throw new Error(`unexpected ${init?.method ?? "GET"} ${url}`);
  });
}
const happy = (role: "admin" | "member" = "admin", c: unknown = costing(), s: unknown = spend()) => routed({ role, c, s });
const putBodies = (f: ReturnType<typeof routed>) => f.mock.calls.filter(([, init]) => init?.method === "PUT").map(([, init]) => JSON.parse(init!.body as string));

describe("MemoryCostingScreen", () => {
  it("shows a loading skeleton while the fetch is in flight", () => {
    render(<MemoryCostingScreen apiDeps={{ fetchImpl: vi.fn(() => new Promise<Response>(() => {})) }} />);
    expect(screen.getByLabelText("Loading memory costing settings")).toBeInTheDocument();
  });

  it("fetches session, settings and spend and renders the readout", async () => {
    const fetchImpl = happy();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("$1.2500")).toBeInTheDocument();
    expect(screen.getByText("$5.00")).toBeInTheDocument();
    expect(screen.getByText("budget_exhausted")).toBeInTheDocument();
    expect(screen.getByText("7")).toBeInTheDocument();
    const urls = fetchImpl.mock.calls.map((c) => c[0] as string);
    expect(urls).toEqual(expect.arrayContaining(["/api/accounts/session", "/api/accounts/memory-costing", "/api/accounts/memory-costing/spend"]));
  });

  it("maps a failed fetch to an alert with retry, and recovers", async () => {
    let fail = true;
    const ok = routed();
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => (fail && String(url) === "/api/accounts/memory-costing" ? json(503, { error: "unavailable" }) : ok(url, init)));
    const user = userEvent.setup();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("The server is temporarily unavailable. Try again shortly.");
    fail = false;
    await user.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByRole("switch", { name: "Build observations from agent notes" })).toBeInTheDocument();
  });

  it("disables (not hides) every control for a member", async () => {
    render(<MemoryCostingScreen apiDeps={{ fetchImpl: happy("member") }} />);

    expect(await screen.findByRole("switch", { name: "Build observations from agent notes" })).toBeDisabled();
    expect(screen.getByLabelText("Spend limit (USD)")).toBeDisabled();
    expect(screen.getByLabelText("Model tier")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("shows Default/Custom badge from isDefault", async () => {
    const { unmount } = render(<MemoryCostingScreen apiDeps={{ fetchImpl: happy() }} />);
    expect(await screen.findByText("Default")).toBeInTheDocument();
    unmount();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl: happy("admin", costing({ isDefault: false })) }} />);
    expect(await screen.findByText("Custom")).toBeInTheDocument();
  });

  it("shows 'unpriced' when cost is unknown", async () => {
    render(<MemoryCostingScreen apiDeps={{ fetchImpl: happy("admin", costing(), spend({ unpriced: true, spendUsd: 0 })) }} />);
    expect(await screen.findByText("unpriced")).toBeInTheDocument();
  });

  it("PUTs only the changed fields (USD converted to micro-USD), applies the response and toasts", async () => {
    const fetchImpl = routed({ puts: [json(200, { memoryCosting: costing({ spendLimitMicroUsd: 7_500_000, isDefault: false }) })] });
    const user = userEvent.setup();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl }} />);

    const limit = await screen.findByLabelText("Spend limit (USD)");
    await user.clear(limit);
    await user.type(limit, "7.5");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Memory costing settings saved.");
    expect(putBodies(fetchImpl)).toEqual([{ spendLimitMicroUsd: 7_500_000 }]);
    expect(await screen.findByText("Custom")).toBeInTheDocument();
  });

  it("sends null when an optional field is cleared, and the enabled flag when toggled", async () => {
    const fetchImpl = routed({ c: costing({ defaultTtlDays: 30 }) });
    const user = userEvent.setup();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl }} />);

    await user.clear(await screen.findByLabelText("Default note lifetime (days)"));
    await user.click(screen.getByRole("switch", { name: "Build observations from agent notes" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(putBodies(fetchImpl)).toHaveLength(1));
    expect(putBodies(fetchImpl)[0]).toEqual({ defaultTtlDays: null, observationsEnabled: true });
  });

  it("the capture switch shows the saved state and sends only captureAllowed when toggled off", async () => {
    const fetchImpl = routed({ c: costing() });
    const user = userEvent.setup();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl }} />);

    const sw = await screen.findByRole("switch", { name: "Allow capture notes" });
    expect(sw).toBeChecked();
    await user.click(sw);
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(putBodies(fetchImpl)).toHaveLength(1));
    expect(putBodies(fetchImpl)[0]).toEqual({ captureAllowed: false });
  });

  it("shows the server's 400 and the TTL-rejection copy, without retrying", async () => {
    const fetchImpl = routed({ puts: [json(400, { error: "validation_failed", field: "defaultTtlDays" })] });
    const user = userEvent.setup();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl }} />);

    await user.type(await screen.findByLabelText("Default note lifetime (days)"), "10");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Note expiry is not enabled on this server");
    expect(putBodies(fetchImpl)).toHaveLength(1);
  });

  it("names the offending field for any other 400", async () => {
    const fetchImpl = routed({ puts: [json(400, { error: "validation_failed", field: "clusterSizeCap" })] });
    const user = userEvent.setup();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl }} />);

    const cap = await screen.findByLabelText("Cluster size cap");
    await user.clear(cap);
    await user.type(cap, "0");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent('"clusterSizeCap"');
  });

  it("Save is disabled and nothing is sent while the form is unchanged", async () => {
    const fetchImpl = routed();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl }} />);
    const save = await screen.findByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    await userEvent.setup().click(save);
    expect(putBodies(fetchImpl)).toEqual([]);
  });

  it.each([
    ["Limit period", "daily", { period: "daily" }],
    ["Model tier", "indexing", { modelTier: "indexing" }],
    ["Grouping model (optional)", "indexing", { groupingModelTier: "indexing" }],
    ["Belief writing model (optional)", "general", { beliefModelTier: "general" }],
  ] as const)("changing the %s select sends exactly that field", async (label, value, expected) => {
    const fetchImpl = routed();
    const user = userEvent.setup();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl }} />);
    await user.selectOptions(await screen.findByLabelText(label), value);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(putBodies(fetchImpl)).toHaveLength(1));
    expect(putBodies(fetchImpl)[0]).toEqual(expected);
  });

  it.each([
    ["Per-run token cap", "5000", { perRunTokenCap: 5000 }],
    ["Cluster size cap", "12", { clusterSizeCap: 12 }],
    ["Minimum interval (minutes)", "30", { minIntervalMinutes: 30 }],
    ["Default note lifetime (days)", "14", { defaultTtlDays: 14 }],
    ["LLM concurrency", "4", { llmConcurrency: 4 }],
    ["Alert at percent of limit", "80", { alertPct: 80 }],
    ["Reflect spend limit (USD)", "2.5", { reflectSpendLimitMicroUsd: 2_500_000 }],
    ["Reflect calls per member per minute", "12", { reflectMemberRatePerMin: 12 }],
  ] as const)("changing %s sends exactly that field as a number", async (label, typed, expected) => {
    const fetchImpl = routed();
    const user = userEvent.setup();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl }} />);
    const input = await screen.findByLabelText(label);
    await user.clear(input);
    await user.type(input, typed);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(putBodies(fetchImpl)).toHaveLength(1));
    expect(putBodies(fetchImpl)[0]).toEqual(expected);
  });

  it("shows reflect's own spend readout and the consent toggle sends reflectEnabled", async () => {
    const fetchImpl = routed();
    const user = userEvent.setup();
    render(<MemoryCostingScreen apiDeps={{ fetchImpl }} />);
    expect(await screen.findByText("$0.5000")).toBeInTheDocument();
    await user.click(await screen.findByLabelText(/Allow members to reflect on memory/));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(putBodies(fetchImpl)).toEqual([{ reflectEnabled: true }]));
  });

  it("shows the never-run readout when the job has not run yet", async () => {
    render(<MemoryCostingScreen apiDeps={{ fetchImpl: routed({ s: spend({ lastRunAt: null, lastStopReason: null, lastRunNotesProcessed: null }) }) }} />);
    expect(await screen.findByText("Never")).toBeInTheDocument();
    expect(screen.getAllByText("None")).toHaveLength(2);
  });
});
