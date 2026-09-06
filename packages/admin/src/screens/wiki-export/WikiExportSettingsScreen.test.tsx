// Combined wiring + rendering coverage for WikiExportSettingsScreen/
// WikiExportSettingsPanel (docs/plans/plan-complete-wiki.md Phase 4 — "a
// unit test for the new packages/admin/src/screens/wiki-export/ settings
// form component (mirroring SsoSettingsScreen.test.tsx's own coverage...):
// submitting with apiToken blank leaves it unchanged, the write-only field
// never round-trips a previously-saved value into the form, and the status
// toggle/save path calls the expected API client method") — no separate
// WikiExportSettingsPanel.test.tsx, mirroring SsoSettingsScreen.test.tsx's
// own "one combined file" precedent.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { WikiExportSettingsScreen } from "./WikiExportSettingsScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function emptyResponse(status: number): Response {
  return new Response(null, { status });
}

function session(role: "admin" | "member" = "admin") {
  return { userId: "u1", tenantId: "t1", role };
}

function confluenceExportConfig(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    baseUrl: "https://example.atlassian.net/wiki",
    spaceKey: "KB",
    rootPageId: "12345",
    status: "active",
    hasApiToken: true,
    lastExportAt: null,
    lastExportError: null,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    // Shipped default (7 days) — most tests below don't exercise the
    // staleness badge, so this just needs to be a valid number. The
    // dedicated badge test overrides it with a deliberately non-default
    // value to prove the panel reads this field instead of a hardcoded
    // constant.
    exportIntervalMs: 7 * 24 * 60 * 60 * 1000,
    ...overrides,
  };
}

describe("WikiExportSettingsScreen", () => {
  it("shows a loading skeleton while the initial fetch is in flight", () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(screen.getByLabelText("Loading Confluence export settings")).toBeInTheDocument();
  });

  it("fetches GET /api/accounts/session on mount and renders the empty state (no GET config route exists in this phase)", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, session("admin")));

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.")).toBeInTheDocument();
    expect(screen.getByLabelText("Base URL")).toHaveValue("");
    expect(screen.getByLabelText("API token")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("/api/accounts/session");
  });

  it("maps a failed session fetch to a danger alert with a retry action, and recovers on retry", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(503, { error: "unavailable" }))
      .mockResolvedValueOnce(jsonResponse(200, session("admin")));
    const user = userEvent.setup();

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("The server is temporarily unavailable. Try again shortly.");

    await user.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.")).toBeInTheDocument();
  });

  it("a successful save creates the config (POST), shows a confirmation toast, and blanks the API token field back out", async () => {
    const created = confluenceExportConfig();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(201, { confluenceExportConfig: created }));
    const user = userEvent.setup();

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.");

    await user.type(screen.getByLabelText("Base URL"), "https://example.atlassian.net/wiki");
    await user.type(screen.getByLabelText("Space key"), "KB");
    await user.type(screen.getByLabelText("Root page ID"), "12345");
    await user.type(screen.getByLabelText("API token"), "a-sixteen-char-token");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const [url, init] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/accounts/wiki/confluence-export-config");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      baseUrl: "https://example.atlassian.net/wiki",
      spaceKey: "KB",
      rootPageId: "12345",
      apiToken: "a-sixteen-char-token",
    });

    expect(await screen.findByRole("status")).toHaveTextContent("Confluence export settings saved.");
    // Write-only field: never redisplays what was just saved, even
    // immediately after a successful save (same convention
    // SsoSettingsPanel's client secret field follows).
    expect(screen.getByLabelText("API token")).toHaveValue("");
    expect(screen.getByLabelText("Base URL")).toHaveValue("https://example.atlassian.net/wiki");
  });

  // Unavoidable in this phase (no GET route for this singleton-per-tenant
  // config — this file's own "fetches GET /session ... renders the empty
  // state" test above): a returning admin who already configured Confluence
  // export in an earlier session always starts from the empty-state form and
  // submits a create, which the server rejects with 409 already_exists
  // (packages/accounts/src/adapters/http/wiki-export-handlers.ts's
  // ConfluenceExportConfigAlreadyExistsError mapping). This must surface as
  // the specific, actionable message below, not the generic
  // describeApiError fallback for an unrecognized status.
  it("maps a 409 already_exists save failure to a specific, actionable message", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(409, { error: "already_exists" }));
    const user = userEvent.setup();

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.");

    await user.type(screen.getByLabelText("Base URL"), "https://example.atlassian.net/wiki");
    await user.type(screen.getByLabelText("Space key"), "KB");
    await user.type(screen.getByLabelText("Root page ID"), "12345");
    await user.type(screen.getByLabelText("API token"), "a-sixteen-char-token");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This tenant already has a Confluence export configuration. Reload the page to see the latest version.",
    );
  });

  it("submitting again with a blank API token updates (PUT) the existing config, leaving the credential unchanged", async () => {
    const created = confluenceExportConfig();
    const updated = confluenceExportConfig({ baseUrl: "https://new.atlassian.net/wiki" });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(201, { confluenceExportConfig: created }))
      .mockResolvedValueOnce(jsonResponse(200, { confluenceExportConfig: updated }));
    const user = userEvent.setup();

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.");
    await user.type(screen.getByLabelText("Base URL"), "https://example.atlassian.net/wiki");
    await user.type(screen.getByLabelText("Space key"), "KB");
    await user.type(screen.getByLabelText("Root page ID"), "12345");
    await user.type(screen.getByLabelText("API token"), "a-sixteen-char-token");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));

    // The token field is confirmed blank (previous test's own assertion) —
    // here, leave it blank and change only the base URL, then save again.
    await user.clear(screen.getByLabelText("Base URL"));
    await user.type(screen.getByLabelText("Base URL"), "https://new.atlassian.net/wiki");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/wiki/confluence-export-config");
    expect(init.method).toBe("PUT");
    const body = JSON.parse(init.body as string);
    expect(body).toEqual({
      baseUrl: "https://new.atlassian.net/wiki",
      spaceKey: "KB",
      rootPageId: "12345",
    });
    expect(body).not.toHaveProperty("apiToken");

    expect(await screen.findByLabelText("Base URL")).toHaveValue("https://new.atlassian.net/wiki");
    expect(screen.getByLabelText("API token")).toHaveValue("");
  });

  // Regression test for a bug where the API token field failed to blank
  // out after a save that rotated ONLY the token — the realistic case a
  // token-only rotation feature exists for. The panel's effect used to key
  // off `config?.baseUrl`/`.spaceKey`/`.rootPageId`/`.status` individually;
  // when a save leaves every one of those fields unchanged (as a pure
  // token rotation does), that field-keyed dependency array saw no change
  // and skipped resetting the field, leaving the just-typed plaintext
  // token sitting in state/the DOM despite the "ALWAYS redisplays empty,
  // even immediately after a successful save" contract.
  it("blanks the API token field after a save that rotates ONLY the token (every other field unchanged)", async () => {
    const created = confluenceExportConfig();
    // Deliberately identical to `created` in every field the old
    // dependency array checked — only a real backend would actually accept
    // a token-only PUT, but the DTO it returns back is indistinguishable
    // from the pre-save config in every field this panel renders.
    const rotated = confluenceExportConfig();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(201, { confluenceExportConfig: created }))
      .mockResolvedValueOnce(jsonResponse(200, { confluenceExportConfig: rotated }));
    const user = userEvent.setup();

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.");
    await user.type(screen.getByLabelText("Base URL"), "https://example.atlassian.net/wiki");
    await user.type(screen.getByLabelText("Space key"), "KB");
    await user.type(screen.getByLabelText("Root page ID"), "12345");
    await user.type(screen.getByLabelText("API token"), "a-sixteen-char-token");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText("API token")).toHaveValue("");

    await user.type(screen.getByLabelText("API token"), "a-brand-new-token");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect(await screen.findByRole("status")).toHaveTextContent("Confluence export settings saved.");
    expect(screen.getByLabelText("API token")).toHaveValue("");
  });

  it("toggling the 'Export enabled' switch off arms a confirm step without calling the disable endpoint, and only 'Confirm disable' calls it", async () => {
    const created = confluenceExportConfig();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(201, { confluenceExportConfig: created }))
      .mockResolvedValueOnce(emptyResponse(204));
    const user = userEvent.setup();

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.");
    await user.type(screen.getByLabelText("Base URL"), "https://example.atlassian.net/wiki");
    await user.type(screen.getByLabelText("Space key"), "KB");
    await user.type(screen.getByLabelText("Root page ID"), "12345");
    await user.type(screen.getByLabelText("API token"), "a-sixteen-char-token");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));

    const toggle = await screen.findByRole("switch", { name: "Export enabled" });
    expect(toggle).not.toBeDisabled();
    await user.click(toggle);

    // Regression: the switch's own onChange used to call the disable
    // endpoint directly. Clicking it must only arm a confirm step — no
    // third request yet, and the switch itself must still read "Enabled"
    // (it is not an optimistic toggle; it only reflects the config once the
    // disable actually succeeds).
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole("button", { name: "Confirm disable" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Export enabled" })).toBeChecked();

    await user.click(screen.getByRole("button", { name: "Confirm disable" }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/wiki/confluence-export-config/disable");
    expect(init.method).toBe("POST");

    expect(await screen.findByRole("status")).toHaveTextContent("Confluence export disabled.");
    expect(screen.getByRole("switch", { name: "Export enabled" })).toBeDisabled();
    expect(screen.getByText("Enter a new API token and save to re-enable exports.")).toBeInTheDocument();
  });

  // Regression test for a bug where a failed disable shared the same
  // `saveError` state (and the save form's own "Retry" button) as a failed
  // save: a failed disable's "Retry" must re-issue the disable request, not
  // silently fire an unrelated (and, with the token field always blank
  // here, no-op) save/update — see WikiExportSettingsScreen.tsx's
  // `disableError` state and WikiExportSettingsPanel.tsx's `WikiExportPause
  // Switch`.
  it("a failed disable surfaces its own error next to 'Confirm disable', and its Retry re-issues the disable (not a save)", async () => {
    const created = confluenceExportConfig();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(201, { confluenceExportConfig: created }))
      .mockResolvedValueOnce(jsonResponse(503, { error: "unavailable" }))
      .mockResolvedValueOnce(emptyResponse(204));
    const user = userEvent.setup();

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.");
    await user.type(screen.getByLabelText("Base URL"), "https://example.atlassian.net/wiki");
    await user.type(screen.getByLabelText("Space key"), "KB");
    await user.type(screen.getByLabelText("Root page ID"), "12345");
    await user.type(screen.getByLabelText("API token"), "a-sixteen-char-token");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));

    await user.click(await screen.findByRole("switch", { name: "Export enabled" }));
    await user.click(await screen.findByRole("button", { name: "Confirm disable" }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect(await screen.findByText("The server is temporarily unavailable. Try again shortly.")).toBeInTheDocument();
    // The switch is still armed/checked — the disable never succeeded.
    expect(screen.getByRole("switch", { name: "Export enabled" })).toBeChecked();

    await user.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
    const [url, init] = fetchImpl.mock.calls[3] as [string, RequestInit];
    expect(url).toBe("/api/accounts/wiki/confluence-export-config/disable");
    expect(init.method).toBe("POST");
    expect(await screen.findByRole("status")).toHaveTextContent("Confluence export disabled.");
  });

  it("clicking 'Cancel' on the disable confirm step never calls the disable endpoint", async () => {
    const created = confluenceExportConfig();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(201, { confluenceExportConfig: created }));
    const user = userEvent.setup();

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.");
    await user.type(screen.getByLabelText("Base URL"), "https://example.atlassian.net/wiki");
    await user.type(screen.getByLabelText("Space key"), "KB");
    await user.type(screen.getByLabelText("Root page ID"), "12345");
    await user.type(screen.getByLabelText("API token"), "a-sixteen-char-token");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));

    await user.click(await screen.findByRole("switch", { name: "Export enabled" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("button", { name: "Confirm disable" })).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Export enabled" })).not.toBeDisabled();
    expect(screen.getByRole("switch", { name: "Export enabled" })).toBeChecked();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  // Closes the gap where the badge could only ever compare against a
  // hardcoded frontend default: uses a 1-HOUR configured interval (nowhere
  // near the shipped 7-day default) so the badge's verdict can only be
  // correct if it reads `exportIntervalMs` off the fetched config DTO. A
  // last export 3 hours ago is well past "stalled" for a 1-hour interval,
  // but would NOT trip the old hardcoded weekly default at all.
  it("shows the needs-attention badge using the server's configured exportIntervalMs, not a hardcoded default", async () => {
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const created = confluenceExportConfig({ lastExportAt: threeHoursAgo, exportIntervalMs: 60 * 60 * 1000 });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(201, { confluenceExportConfig: created }));
    const user = userEvent.setup();

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.");
    await user.type(screen.getByLabelText("Base URL"), "https://example.atlassian.net/wiki");
    await user.type(screen.getByLabelText("Space key"), "KB");
    await user.type(screen.getByLabelText("Root page ID"), "12345");
    await user.type(screen.getByLabelText("API token"), "a-sixteen-char-token");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByLabelText("Confluence export needs attention")).toHaveTextContent("Needs attention — export appears stalled");
  });

  it("renders a non-null lastExportAt as a formatted date/time, not the raw ISO string", async () => {
    const created = confluenceExportConfig({ lastExportAt: "2026-09-01T12:34:00.000Z" });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(201, { confluenceExportConfig: created }));
    const user = userEvent.setup();

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.");
    await user.type(screen.getByLabelText("Base URL"), "https://example.atlassian.net/wiki");
    await user.type(screen.getByLabelText("Space key"), "KB");
    await user.type(screen.getByLabelText("Root page ID"), "12345");
    await user.type(screen.getByLabelText("API token"), "a-sixteen-char-token");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(/^Sep 1, 2026, \d{2}:\d{2} (AM|PM)$/)).toBeInTheDocument();
    expect(screen.queryByText("2026-09-01T12:34:00.000Z")).not.toBeInTheDocument();
  });

  it("renders every mutating control disabled (never hidden) for a member-role session", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, session("member")));

    render(<WikiExportSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("No Confluence export configured yet. Fill in the form below to connect a destination space.");

    expect(screen.getByLabelText("Base URL")).toBeDisabled();
    expect(screen.getByLabelText("Space key")).toBeDisabled();
    expect(screen.getByLabelText("Root page ID")).toBeDisabled();
    expect(screen.getByLabelText("API token")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});
