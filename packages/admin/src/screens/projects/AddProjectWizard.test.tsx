// AddProjectWizard rendered directly: the local-folder form's optional fields, step 4's layer toggles, the review step,
// Back/Cancel, and the create failure path. The keyboard flow, discovery, GitHub picker and field-error mapping are in
// ProjectsScreen.test.tsx.
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { AddProjectWizard } from "./AddProjectWizard";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Opts { create?: () => Response; github?: unknown; repos?: Response; start?: () => Response }
function setup(opts: Opts | (() => Response) = {}, credentialedSources?: { confluence: boolean; slack: boolean; github: boolean }) {
  const o: Opts = typeof opts === "function" ? { create: opts } : opts;
  const create = o.create ?? (() => json(201, { project: { id: "p1", name: "Alpha" } }));
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "/api/accounts/project-repo-candidates") return o.repos ?? json(200, { repos: [], truncated: false });
    if (url === "/api/accounts/github/connections") return o.github ? json(200, o.github) : json(404, { error: "not_found" });
    if (url === "/api/accounts/github/connections/start") return o.start!();
    if (url === "/api/accounts/projects" && init.method === "POST") return create();
    throw new Error(`unexpected ${init.method ?? "GET"} ${url}`);
  });
  const onCreated = vi.fn();
  const onCancel = vi.fn();
  const user = userEvent.setup();
  render(<AddProjectWizard apiDeps={{ fetchImpl }} credentialedSources={credentialedSources} onCreated={onCreated} onCancel={onCancel} />);
  return { fetchImpl, user, onCreated, onCancel };
}
const posted = (f: ReturnType<typeof vi.fn>) => JSON.parse(String((f.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === "POST")![1] as RequestInit).body));

async function toStep3(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Project name"), "Alpha");
  await user.click(screen.getByRole("button", { name: "Next" }));
  await user.click(screen.getByLabelText("Code (a git repository)"));
  await user.click(screen.getByRole("button", { name: "Next" }));
}

describe("AddProjectWizard", () => {
  it("sends the optional folder fields, trust tier and sensitivity, and an LLM-on policy with only the ticked layers", async () => {
    const { fetchImpl, user, onCreated } = setup();
    await toStep3(user);
    await user.type(await screen.findByLabelText("Folder path"), "/r/alpha");
    await user.type(screen.getByLabelText(/^Branch/), "develop");
    await user.type(screen.getByLabelText(/^Include globs/), "src/**");
    await user.type(screen.getByLabelText(/^Exclude globs/), "dist/**");
    await user.type(screen.getByLabelText(/^Scopes/), "backend");
    await user.selectOptions(screen.getByLabelText("Trust tier"), "1");
    await user.selectOptions(screen.getByLabelText("Sensitivity"), "restricted");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByLabelText(/On - allow sending content/));
    expect(screen.getByLabelText(/Propositions/)).toBeTruthy();
    await user.click(screen.getByLabelText(/Entity graph/)); // toggle layer 4 off (default on)
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText(/Content WILL be sent to an LLM/)).toBeTruthy();
    expect(screen.getByText(/local folder \/r\/alpha \(branch develop\)/)).toBeTruthy();
    expect(screen.getByText(/Trust tier 1, sensitivity restricted/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create project" }));
    const body = posted(fetchImpl);
    expect(body.policy.llmEnrichment).toBe(true);
    expect(body.policy.layer4Enabled).toBe(false);
    expect(body.sources[0]).toMatchObject({ source: "code", trustTier: 1, sensitivity: "restricted", scopes: ["backend"], config: { path: "/r/alpha", branch: "develop" } });
    expect(onCreated).toHaveBeenCalled();
  });

  it("hides the layer toggles while LLM enrichment is off", async () => {
    const { user } = setup();
    await toStep3(user);
    await user.type(await screen.findByLabelText("Folder path"), "/r/x");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByLabelText(/Off - keep content on my server/));
    expect(screen.queryByLabelText(/Propositions/)).toBeNull();
    await user.click(screen.getByLabelText(/On - allow sending content/));
    await user.click(screen.getByLabelText(/Propositions/));
    await user.click(screen.getByLabelText(/Off - keep content on my server/));
    expect(screen.queryByLabelText(/Propositions/)).toBeNull();
  });

  it("Back returns to the previous step and keeps what was typed", async () => {
    const { user } = setup();
    await user.type(screen.getByLabelText("Project name"), "Alpha");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText(/Step 2 of 5/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect((screen.getByLabelText("Project name") as HTMLInputElement).value).toBe("Alpha");
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("Cancel leaves the wizard without calling the server", async () => {
    const { fetchImpl, user, onCancel } = setup();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalled();
    expect(fetchImpl.mock.calls.some((c) => (c[1] as RequestInit | undefined)?.method === "POST")).toBe(false);
  });

  it("will not leave step 1 without a name", async () => {
    const { user } = setup();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText(/Step 1 of 5/)).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("shows a server failure on create without losing the form", async () => {
    const { user, onCreated } = setup(() => json(503, { error: "unavailable" }));
    await toStep3(user);
    await user.type(await screen.findByLabelText("Folder path"), "/r/x");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByLabelText(/Off - keep content on my server/));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Create project" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Create project" })).toBeTruthy();
  });

  it("shows why discovery failed instead of an empty list", async () => {
    const { user } = setup({ repos: json(503, { error: "unavailable" }) });
    await toStep3(user);
    expect((await screen.findAllByRole("alert")).length).toBeGreaterThan(0);
  });

  describe("connecting GitHub", () => {
    const both = { appEnabled: true, patEnabled: true, connections: [] };
    async function toGithub(opts: Opts) {
      const ctx = setup({ github: both, ...opts });
      await toStep3(ctx.user);
      await vi.waitFor(() => expect((screen.getByLabelText(/^GitHub/) as HTMLInputElement).disabled).toBe(false));
      await ctx.user.click(screen.getByLabelText(/^GitHub/));
      return ctx;
    }

    it("switches between the App and the token path when both are enabled", async () => {
      const { user } = await toGithub({});
      expect(screen.getByLabelText("Account or organisation name")).toBeTruthy();
      await user.click(screen.getByLabelText("Fine-grained token", { selector: "input[type=radio]" }));
      expect(screen.getByLabelText("Repository (owner/name)")).toBeTruthy();
      expect(screen.queryByLabelText("Account or organisation name")).toBeNull();
    });

    it("registers the app by posting GitHub's one-time manifest form from the browser", async () => {
      const submit = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => undefined);
      const { user, fetchImpl } = await toGithub({ start: () => json(200, { step: "register", postUrl: "https://github.com/settings/apps/new", manifest: "{\"m\":1}", state: "s" }) });
      const connect = screen.getByRole("button", { name: "Connect on GitHub" }) as HTMLButtonElement;
      expect(connect.disabled).toBe(true);
      await user.type(screen.getByLabelText("Account or organisation name"), " acme ");
      await user.click(screen.getByLabelText(/personal account/));
      await user.click(connect);
      await vi.waitFor(() => expect(submit).toHaveBeenCalled());
      const form = submit.mock.contexts[0] as HTMLFormElement;
      expect(form.action).toBe("https://github.com/settings/apps/new");
      expect((form.elements.namedItem("manifest") as HTMLInputElement).value).toBe("{\"m\":1}");
      const start = fetchImpl.mock.calls.find((c) => String(c[0]).endsWith("/connections/start"))!;
      expect(JSON.parse(String((start[1] as RequestInit).body))).toEqual({ accountLogin: "acme", accountType: "user" });
      submit.mockRestore();
    });

    it("goes straight to the install page when the app is already registered", async () => {
      const assign = vi.fn();
      vi.stubGlobal("location", { ...window.location, assign });
      const { user } = await toGithub({ start: () => json(200, { step: "install", installUrl: "https://github.com/apps/x/installations/new" }) });
      await user.type(screen.getByLabelText("Account or organisation name"), "acme");
      await user.click(screen.getByRole("button", { name: "Connect on GitHub" }));
      await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("https://github.com/apps/x/installations/new"));
      vi.unstubAllGlobals();
    });

    it("shows the server's reason when connecting fails", async () => {
      const { user } = await toGithub({ start: () => json(502, { error: "github_unavailable" }) });
      await user.type(screen.getByLabelText("Account or organisation name"), "acme");
      await user.click(screen.getByRole("button", { name: "Connect on GitHub" }));
      expect((await screen.findAllByRole("alert")).length).toBeGreaterThan(0);
    });
  });
});

describe("AddProjectWizard credentialed sources", () => {
  it("keeps the types Coming soon and disabled when the server offers none", async () => {
    const { user } = setup();
    await user.type(screen.getByLabelText("Project name"), "Alpha");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect((screen.getByLabelText(/^Slack/) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getAllByText("Coming soon")).toHaveLength(3);
  });

  it("creates a Slack source, sending the pasted token once in a write-only password field", async () => {
    const { fetchImpl, user } = setup({}, { confluence: false, slack: true, github: false });
    await user.type(screen.getByLabelText("Project name"), "Alpha");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect((screen.getByLabelText(/^Confluence/) as HTMLInputElement).disabled).toBe(true);
    await user.click(screen.getByLabelText(/^Slack/));
    await user.click(screen.getByRole("button", { name: "Next" }));
    const token = screen.getByLabelText("Access token") as HTMLInputElement;
    expect(token.type).toBe("password");
    expect(token.autocomplete).toBe("off");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("alert").textContent).toMatch(/channel id/);
    await user.type(screen.getByLabelText("Channel id"), "C0123456789");
    await user.type(token, "xoxb-secret");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByLabelText(/Off - keep content/));
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(document.body.textContent).not.toContain("xoxb-secret");
    await user.click(screen.getByRole("button", { name: "Create project" }));
    expect(posted(fetchImpl).sources[0]).toMatchObject({ source: "slack", config: { channelId: "C0123456789", token: "xoxb-secret" } });
  });

  it("returns to the failing field when the server rejects the token", async () => {
    const { user } = setup(() => json(400, { error: "validation_failed", field: "token" }), { confluence: false, slack: false, github: true });
    await user.type(screen.getByLabelText("Project name"), "Alpha");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByLabelText(/GitHub issues/));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(screen.getByLabelText(/^Repository/), "acme/repo");
    await user.type(screen.getByLabelText("Access token"), "github_pat_x");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByLabelText(/Off - keep content/));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Create project" }));
    expect(await screen.findByText(/Step 3 of 5/)).toBeTruthy();
  });
});
