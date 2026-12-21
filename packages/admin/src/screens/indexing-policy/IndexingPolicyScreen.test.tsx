// Combined Screen+Panel coverage (EnrichmentSettingsScreen.test.tsx precedent):
// plan-container-indexing-policy.md Phase 4. The plan's Playwright e2e is not
// introduced (repo has none); admin-creates / member-sees-read-only is covered
// here against a fetch fake at the HTTP boundary.
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { IndexingPolicyScreen } from "./IndexingPolicyScreen";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const session = (role: "admin" | "member" = "admin") => ({ userId: "u1", tenantId: "t1", role });

function policy(over: Record<string, unknown> = {}) {
  return { source: "code", containerKey: "chaptered", llmEnrichment: false, layer2Enabled: null, layer4Enabled: null, updatedAt: "2026-11-24T00:00:00Z", matchedDocumentCount: 4, ...over };
}

interface Fixture {
  role?: "admin" | "member";
  policies?: unknown[];
  stamped?: unknown[];
  unstamped?: Record<string, number>;
  defaultOn?: boolean;
  health?: unknown;
}

/** Routes by method+path; `extra` handles mutations. */
function makeFetch(f: Fixture = {}, extra: (url: string, init: RequestInit) => Response | undefined = () => undefined) {
  return vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const custom = extra(url, init);
    if (custom) return custom;
    if (url === "/api/accounts/session") return json(200, session(f.role));
    if (url === "/api/accounts/indexing-policies" && (init.method ?? "GET") === "GET") {
      return json(200, { policies: f.policies ?? [], stampedContainers: f.stamped ?? [], unstampedDocumentCounts: f.unstamped ?? {} });
    }
    if (url === "/api/accounts/indexing-default" && (init.method ?? "GET") === "GET") return json(200, { llmEnrichmentDefault: f.defaultOn ?? true });
    if (url === "/api/accounts/connectors/health") return f.health === "fail" ? json(503, { error: "x" }) : json(200, f.health ?? { connectorHealth: [] });
    throw new Error(`unexpected ${init.method ?? "GET"} ${url}`);
  });
}

const calls = (fetchImpl: ReturnType<typeof vi.fn>, method: string) => fetchImpl.mock.calls.filter((c) => ((c[1] as RequestInit | undefined)?.method ?? "GET") === method);

describe("IndexingPolicyScreen", () => {
  it("shows a loading skeleton while fetching", () => {
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl: vi.fn(() => new Promise<Response>(() => {})) }} />);
    expect(screen.getByLabelText("Loading indexing policy")).toBeInTheDocument();
  });

  it("shows an error alert with retry that recovers, without ever retrying on its own", async () => {
    let fail = true;
    const fetchImpl = makeFetch({}, (url) => (fail && url === "/api/accounts/indexing-policies" ? json(503, { error: "x" }) : undefined));
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("The server is temporarily unavailable. Try again shortly.");
    expect(calls(fetchImpl, "GET").filter((c) => c[0] === "/api/accounts/indexing-policies")).toHaveLength(1);

    fail = false;
    await user.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByRole("heading", { name: "Container policies" })).toBeInTheDocument();
  });

  it("shows an empty state and still renders the plain-language copy", async () => {
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl: makeFetch() }} />);
    expect(await screen.findByText(/No container policies yet/)).toBeInTheDocument();
    expect(screen.getByText(/does not delete anything already derived/)).toBeInTheDocument();
    expect(screen.getByText(/AI-generated wiki answers and pages leave this content out of what is sent to the model/)).toBeInTheDocument();
    expect(screen.getByText(/Recommended OFF if the goal is to keep private code/)).toBeInTheDocument();
    expect(screen.getByText(/case-sensitive/)).toBeInTheDocument();
  });

  it("renders rows with text badges, match counts, and warns on a zero-match row only when the source has stamped documents", async () => {
    const fetchImpl = makeFetch({
      policies: [policy(), policy({ containerKey: "typo", matchedDocumentCount: 0 }), policy({ source: "slack", containerKey: "new", matchedDocumentCount: 0 })],
      stamped: [{ source: "code", containerKey: "chaptered", documentCount: 4 }],
    });
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("code / typo")).toBeInTheDocument();
    expect(screen.getByText("4 matching documents")).toBeInTheDocument();
    expect(screen.getAllByText("No documents matched. Check the container key.")).toHaveLength(1);
    expect(screen.getAllByText("LLM off").length).toBe(3);
  });

  it("warns about unstamped documents per source", async () => {
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl: makeFetch({ unstamped: { code: 12, slack: 0 } }) }} />);
    expect(await screen.findByText("code: 12 unstamped documents")).toBeInTheDocument();
    expect(screen.queryByText(/slack:/)).not.toBeInTheDocument();
  });

  it("disables layer 2/4 controls when the row's master is off, enables them when on", async () => {
    const fetchImpl = makeFetch({ policies: [policy(), policy({ containerKey: "open", llmEnrichment: true })] });
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    await screen.findByText("code / open");

    expect(screen.getByRole("combobox", { name: "Propositions for code / chaptered" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Entity graph for code / chaptered" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Propositions for code / open" })).toBeEnabled();
  });

  it("renders layer 2/4 inherit as Inherit (never Off), explicit values as On/Off, with the inherit copy", async () => {
    const fetchImpl = makeFetch({ policies: [policy({ llmEnrichment: true, layer2Enabled: null, layer4Enabled: false })] });
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    const l2 = await screen.findByRole("combobox", { name: "Propositions for code / chaptered" });
    const l4 = screen.getByRole("combobox", { name: "Entity graph for code / chaptered" });
    expect(l2).toHaveValue("inherit");
    expect(l4).toHaveValue("off");
    expect(l2).toHaveAccessibleDescription("Inherit follows the tenant/source default");
  });

  it("an inheriting row follows the tenant default", async () => {
    const fetchImpl = makeFetch({ policies: [policy({ llmEnrichment: null })], defaultOn: false });
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    expect(await screen.findByText("Inherits the default")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "LLM enrichment for code / chaptered" })).not.toBeChecked();
  });

  it("suggests container keys from stamped containers (current source) and connector health", async () => {
    const fetchImpl = makeFetch({
      stamped: [
        { source: "code", containerKey: "stamped-code", documentCount: 1 },
        { source: "slack", containerKey: "stamped-slack", documentCount: 1 },
      ],
      health: { connectorHealth: [{ containerKey: "health-key" }] },
    });
    const { container } = render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    await screen.findByRole("form", { name: "Add container policy" });
    const values = [...container.querySelectorAll("datalist option")].map((o) => o.getAttribute("value"));
    expect(values).toEqual(["stamped-code", "health-key"]);
  });

  it("says the suggestion list is capped when the server reports truncation", async () => {
    const base = makeFetch({});
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) =>
      String(input) === "/api/accounts/indexing-policies" && (init.method ?? "GET") === "GET"
        ? json(200, { policies: [], stampedContainers: [], stampedContainersTruncated: true, unstampedDocumentCounts: {} })
        : base(input, init),
    );
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    expect(await screen.findByText(/Suggestions list only the first 200 containers/)).toBeInTheDocument();
  });

  it("still loads when the connector-health fetch fails", async () => {
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl: makeFetch({ health: "fail" }) }} />);
    expect(await screen.findByRole("form", { name: "Add container policy" })).toBeInTheDocument();
  });

  it("admin adds a policy for a not-yet-existing container: trims the key, PUTs it, shows the row and an aria-live toast", async () => {
    const saved = policy({ containerKey: "newrepo", matchedDocumentCount: 0 });
    const fx: Fixture = { policies: [] };
    const fetchImpl = makeFetch(fx, (url, init) => {
      if (url === "/api/accounts/indexing-policies" && init.method === "PUT") {
        fx.policies = [saved];
        return json(200, { policy: saved, stampsPending: true });
      }
      return undefined;
    });
    const user = userEvent.setup();
    const { container } = render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    await screen.findByRole("form", { name: "Add container policy" });

    expect(screen.getByRole("button", { name: "Add policy" })).toBeDisabled();
    await user.type(screen.getByLabelText("Container key"), "  newrepo  ");
    await user.click(screen.getByRole("button", { name: "Add policy" }));

    expect(await screen.findByText("code / newrepo")).toBeInTheDocument();
    expect(JSON.parse(calls(fetchImpl, "PUT")[0]![1]!.body as string)).toEqual({ source: "code", containerKey: "newrepo", llmEnrichment: false });
    const live = container.querySelector("[aria-live='polite']")!;
    expect(within(live as HTMLElement).getByRole("status")).toHaveTextContent("Re-stamping is incomplete");
    expect(screen.getByLabelText("Container key")).toHaveValue("");
  });

  it("lists an already-indexed container with no policy and creates its policy from the switch", async () => {
    const created = policy({ containerKey: "seen", llmEnrichment: false });
    const fetchImpl = makeFetch({ stamped: [{ source: "code", containerKey: "seen", documentCount: 7 }], defaultOn: true }, (url, init) => (url === "/api/accounts/indexing-policies" && init.method === "PUT" ? json(200, { policy: created, stampsPending: false }) : undefined));
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("code / seen")).toBeInTheDocument();
    expect(screen.getByText("Follows the default")).toBeInTheDocument();
    await user.click(screen.getByRole("switch", { name: "LLM enrichment for code / seen" }));

    await waitFor(() => expect(calls(fetchImpl, "PUT")).toHaveLength(1));
    expect(JSON.parse(calls(fetchImpl, "PUT")[0]![1]!.body as string)).toEqual({ source: "code", containerKey: "seen", llmEnrichment: false });
  });

  it("adding a policy for an existing key sends ONLY llmEnrichment (the server merges, so layer 2/4 overrides are kept)", async () => {
    const existing = policy({ layer2Enabled: true, layer4Enabled: false, llmEnrichment: true });
    const fetchImpl = makeFetch({ policies: [existing] }, (url, init) => (url === "/api/accounts/indexing-policies" && init.method === "PUT" ? json(200, { policy: existing, stampsPending: false }) : undefined));
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    await screen.findByRole("form", { name: "Add container policy" });

    await user.type(screen.getByLabelText("Container key"), "chaptered");
    await user.click(screen.getByRole("button", { name: "Add policy" }));

    await waitFor(() => expect(calls(fetchImpl, "PUT")).toHaveLength(1));
    expect(JSON.parse(calls(fetchImpl, "PUT")[0]![1]!.body as string)).toEqual({ source: "code", containerKey: "chaptered", llmEnrichment: false });
  });

  it("a failed add keeps the typed key", async () => {
    const fetchImpl = makeFetch({}, (url, init) => (url === "/api/accounts/indexing-policies" && init.method === "PUT" ? json(503, { error: "x" }) : undefined));
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    await screen.findByRole("form", { name: "Add container policy" });

    await user.type(screen.getByLabelText("Container key"), "keepme");
    await user.click(screen.getByRole("button", { name: "Add policy" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("temporarily unavailable");
    expect(screen.getByLabelText("Container key")).toHaveValue("keepme");
  });

  it("toggling a row sends only the changed field and updates in place", async () => {
    const fx: Fixture = { policies: [policy({ llmEnrichment: true })] };
    const fetchImpl = makeFetch(fx, (url, init) => {
      if (url === "/api/accounts/indexing-policies" && init.method === "PUT") {
        fx.policies = [policy({ llmEnrichment: false })];
        return json(200, { policy: policy({ llmEnrichment: false }), stampsPending: false });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    const sw = await screen.findByRole("switch", { name: "LLM enrichment for code / chaptered" });
    await user.click(sw);

    await waitFor(() => expect(sw).not.toBeChecked());
    expect(JSON.parse(calls(fetchImpl, "PUT")[0]![1]!.body as string)).toEqual({ source: "code", containerKey: "chaptered", llmEnrichment: false });
  });

  it("removal needs a confirm step, then DELETEs with the encoded key", async () => {
    const fx: Fixture = { policies: [policy({ containerKey: "a b" })] };
    const fetchImpl = makeFetch(fx, (url, init) => {
      if (init.method === "DELETE") {
        fx.policies = [];
        return json(200, { stampsPending: false });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    await user.click(await screen.findByRole("button", { name: "Remove policy for code / a b" }));
    expect(calls(fetchImpl, "DELETE")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Confirm remove" }));

    await waitFor(() => expect(screen.queryByText("code / a b")).not.toBeInTheDocument());
    expect(calls(fetchImpl, "DELETE")[0]![0]).toBe("/api/accounts/indexing-policies?source=code&containerKey=a+b");
  });

  it("the tenant default switch PUTs and its copy recommends off", async () => {
    const fetchImpl = makeFetch({ defaultOn: true }, (url, init) => (url === "/api/accounts/indexing-default" && init.method === "PUT" ? json(200, { llmEnrichmentDefault: false, stampsPending: true }) : undefined));
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    const sw = await screen.findByRole("switch", { name: "LLM enrichment for containers without a policy" });
    expect(sw).toHaveAccessibleDescription(/Recommended OFF/);
    await user.click(sw);
    await waitFor(() => expect(sw).not.toBeChecked());
    expect(JSON.parse(calls(fetchImpl, "PUT")[0]![1]!.body as string)).toEqual({ llmEnrichmentDefault: false });
    expect(await screen.findByText(/Default saved\. Re-stamping is incomplete/)).toBeInTheDocument();
  });

  it("toggling layer 2 sends only layer2Enabled, never the other flags", async () => {
    const fetchImpl = makeFetch({ policies: [policy({ llmEnrichment: true })] }, (url, init) =>
      url === "/api/accounts/indexing-policies" && init.method === "PUT" ? json(200, { policy: policy({ llmEnrichment: true, layer2Enabled: true }), stampsPending: false }) : undefined,
    );
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    await user.selectOptions(await screen.findByRole("combobox", { name: "Propositions for code / chaptered" }), "on");
    await waitFor(() => expect(calls(fetchImpl, "PUT")).toHaveLength(1));
    expect(JSON.parse(calls(fetchImpl, "PUT")[0]![1]!.body as string)).toEqual({ source: "code", containerKey: "chaptered", layer2Enabled: true });
  });

  it("selecting Inherit sends an explicit null for that one field", async () => {
    const fetchImpl = makeFetch({ policies: [policy({ llmEnrichment: true, layer2Enabled: true })] }, (url, init) =>
      url === "/api/accounts/indexing-policies" && init.method === "PUT" ? json(200, { policy: policy({ llmEnrichment: true }), stampsPending: false }) : undefined,
    );
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    await user.selectOptions(await screen.findByRole("combobox", { name: "Propositions for code / chaptered" }), "inherit");
    await waitFor(() => expect(calls(fetchImpl, "PUT")).toHaveLength(1));
    expect(JSON.parse(calls(fetchImpl, "PUT")[0]![1]!.body as string)).toEqual({ source: "code", containerKey: "chaptered", layer2Enabled: null });
  });

  it("shows an explicit incomplete re-stamping state while stampsPending is true and clears it after a complete save", async () => {
    let pending = true;
    const fetchImpl = makeFetch({ policies: [policy({ llmEnrichment: true })] }, (url, init) =>
      url === "/api/accounts/indexing-policies" && init.method === "PUT" ? json(200, { policy: policy({ llmEnrichment: false }), stampsPending: pending }) : undefined,
    );
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    const sw = await screen.findByRole("switch", { name: "LLM enrichment for code / chaptered" });
    await user.click(sw);
    expect(await screen.findByText(/Re-stamping is incomplete: save again to continue\. Documents not yet updated/)).toBeInTheDocument();

    pending = false;
    await user.click(sw);
    await waitFor(() => expect(screen.queryByText(/Documents not yet updated/)).not.toBeInTheDocument());
  });

  it("removes the row when the server returns policy null (the merge left no override)", async () => {
    const fx: Fixture = { policies: [policy({ llmEnrichment: true })] };
    const fetchImpl = makeFetch(fx, (url, init) => {
      if (url === "/api/accounts/indexing-policies" && init.method === "PUT") {
        fx.policies = [];
        return json(200, { policy: null, stampsPending: false });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    await user.click(await screen.findByRole("switch", { name: "LLM enrichment for code / chaptered" }));
    await waitFor(() => expect(screen.queryByText("code / chaptered")).not.toBeInTheDocument());
  });

  it("refetches policies and counts after a save, so matched counts, stamped containers, unstamped warning and the no-match badge are fresh", async () => {
    const fx: Fixture = { policies: [policy({ llmEnrichment: true, matchedDocumentCount: 0 })], stamped: [{ source: "code", containerKey: "other", documentCount: 1 }], unstamped: { code: 5 } };
    const fetchImpl = makeFetch(fx, (url, init) => {
      if (url === "/api/accounts/indexing-policies" && init.method === "PUT") {
        fx.policies = [policy({ llmEnrichment: false, matchedDocumentCount: 9 })];
        fx.stamped = [{ source: "code", containerKey: "chaptered", documentCount: 9 }];
        fx.unstamped = { code: 0 };
        return json(200, { policy: policy({ llmEnrichment: false, matchedDocumentCount: 9 }), stampsPending: false });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    expect(await screen.findByText("No documents matched. Check the container key.")).toBeInTheDocument();
    expect(screen.getByText("code: 5 unstamped documents")).toBeInTheDocument();

    await user.click(screen.getByRole("switch", { name: "LLM enrichment for code / chaptered" }));

    expect(await screen.findByText("9 matching documents")).toBeInTheDocument();
    expect(screen.queryByText("No documents matched. Check the container key.")).not.toBeInTheDocument();
    expect(screen.queryByText(/unstamped document/)).not.toBeInTheDocument();
    expect(calls(fetchImpl, "PUT")).toHaveLength(1); // the refresh is a GET; no mutation is ever re-sent
  });

  it("a failed mutation shows an inline alert and is not retried", async () => {
    const fetchImpl = makeFetch({ policies: [policy({ llmEnrichment: true })] }, (url, init) => (init.method === "PUT" ? json(503, { error: "x" }) : undefined));
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    const sw = await screen.findByRole("switch", { name: "LLM enrichment for code / chaptered" });
    await user.click(sw);

    expect(await screen.findByRole("alert")).toHaveTextContent("temporarily unavailable");
    expect(calls(fetchImpl, "PUT")).toHaveLength(1);
    expect(sw).toBeChecked();
  });

  it("a member sees the policies but every control is disabled", async () => {
    const fetchImpl = makeFetch({ role: "member", policies: [policy({ llmEnrichment: true })] });
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    await screen.findByText("code / chaptered");

    for (const sw of screen.getAllByRole("switch")) expect(sw).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove policy for code / chaptered" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add policy" })).toBeDisabled();
    expect(screen.getByLabelText("Container key")).toBeDisabled();
  });

  it("is keyboard operable: Tab reaches the key field and Enter submits", async () => {
    const fx: Fixture = { policies: [] };
    const fetchImpl = makeFetch(fx, (url, init) => {
      if (init.method === "PUT") {
        fx.policies = [policy({ containerKey: "kb" })];
        return json(200, { policy: policy({ containerKey: "kb" }), stampsPending: false });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<IndexingPolicyScreen apiDeps={{ fetchImpl }} />);
    await screen.findByRole("form", { name: "Add container policy" });

    screen.getByLabelText("Source").focus();
    await user.tab();
    expect(screen.getByLabelText("Container key")).toHaveFocus();
    await user.keyboard("kb{Enter}");
    expect(await screen.findByText("code / kb")).toBeInTheDocument();
  });
});
