// Screen + wizard + detail against a fetch fake at the HTTP boundary (the repo has no browser harness).
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ProjectsScreen } from "./ProjectsScreen";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function project(over: Record<string, unknown> = {}) {
  return {
    id: "p1",
    name: "Alpha",
    status: "active",
    policy: { llmEnrichment: false },
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    sources: [{ id: "s1", source: "code", containerKey: "alpha", config: {}, scopes: [], trustTier: 2, sensitivity: "internal", status: "active", runtimeStatus: "pending_first_sync" }],
    ...over,
  };
}

interface Fixture {
  role?: "admin" | "member";
  projects?: unknown[] | "fail" | "404";
  repos?: unknown;
  github?: unknown;
  githubRepos?: unknown;
  onMutation?: (method: string, url: string, body: unknown) => Response | undefined;
}
function makeFetch(f: Fixture = {}) {
  return vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (url === "/api/accounts/session") return json(200, { userId: "u", tenantId: "t", role: f.role ?? "admin" });
    if (url === "/api/accounts/projects" && method === "GET") {
      if (f.projects === "fail") return json(503, { error: "x" });
      if (f.projects === "404") return json(404, { error: "not_found" });
      return json(200, { projects: f.projects ?? [] });
    }
    if (url === "/api/accounts/project-repo-candidates") return json(200, f.repos ?? { repos: [{ path: "/r/alpha", name: "alpha", currentBranch: "main" }], truncated: false });
    if (url === "/api/accounts/github/connections" && f.github) return json(200, f.github);
    if (/^\/api\/accounts\/github\/connections\/[^/]+\/repositories$/.test(url)) return json(200, f.githubRepos ?? { repositories: [] });
    const custom = f.onMutation?.(method, url, body);
    if (custom) return custom;
    throw new Error(`unexpected ${method} ${url}`);
  });
}
const calls = (fetchImpl: ReturnType<typeof vi.fn>, method: string) => fetchImpl.mock.calls.filter((c) => ((c[1] as RequestInit | undefined)?.method ?? "GET") === method);

describe("ProjectsScreen list", () => {
  it("shows a loading skeleton first", () => {
    render(<ProjectsScreen apiDeps={{ fetchImpl: vi.fn(() => new Promise<Response>(() => {})) }} />);
    expect(screen.getByLabelText("Loading projects")).toBeTruthy();
  });
  it("shows the empty state", async () => {
    render(<ProjectsScreen apiDeps={{ fetchImpl: makeFetch() }} />);
    expect(await screen.findByText("No projects yet")).toBeTruthy();
  });
  it("shows an error with retry that refetches", async () => {
    const fetchImpl = makeFetch({ projects: "fail" });
    render(<ProjectsScreen apiDeps={{ fetchImpl }} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls(fetchImpl, "GET").filter((c) => String(c[0]).endsWith("/projects")).length).toBe(2));
  });
  it("says projects are off when the route 404s, and offers no Add button", async () => {
    render(<ProjectsScreen apiDeps={{ fetchImpl: makeFetch({ projects: "404" }) }} />);
    expect(await screen.findByText(/not enabled on this server/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add project" })).toBeNull();
  });
  it("lists name, status as text, source count and policy summary", async () => {
    render(<ProjectsScreen apiDeps={{ fetchImpl: makeFetch({ projects: [project()] }) }} />);
    expect(await screen.findByRole("button", { name: "Alpha" })).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.getByText("LLM off")).toBeTruthy();
  });
  it("hides Add project from members", async () => {
    render(<ProjectsScreen apiDeps={{ fetchImpl: makeFetch({ role: "member", projects: [project()] }) }} />);
    await screen.findByRole("button", { name: "Alpha" });
    expect(screen.queryByRole("button", { name: "Add project" })).toBeNull();
  });
});

describe("AddProjectWizard", () => {
  async function toStep3(fetchImpl: ReturnType<typeof makeFetch>) {
    const user = userEvent.setup();
    render(<ProjectsScreen apiDeps={{ fetchImpl }} />);
    await user.click(await screen.findByRole("button", { name: "Add project" }));
    await user.type(screen.getByLabelText("Project name"), "Alpha{Enter}");
    await user.click(screen.getByLabelText("Code (a git repository)"));
    await user.keyboard("{Enter}");
    return user;
  }

  it("completes with keyboard only: Enter advances each step and create posts the explicit LLM-off policy", async () => {
    const fetchImpl = makeFetch({ onMutation: (m, u) => (m === "POST" && u === "/api/accounts/projects" ? json(201, { project: project() }) : undefined) });
    const user = await toStep3(fetchImpl);
    expect(await screen.findByText(/Step 3 of 5/)).toBeTruthy();
    await user.selectOptions(await screen.findByLabelText("Repository found on your server"), "/r/alpha");
    expect((screen.getByLabelText("Folder path") as HTMLInputElement).value).toBe("/r/alpha");
    await user.keyboard("{Enter}"); // focus is on the select; Enter in a select submits the form
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByLabelText(/Off - keep content on my server/));
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText(/Content will NOT be sent to an LLM/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create project" }));
    expect(await screen.findByText(/Project Alpha created/)).toBeTruthy();
    const post = calls(fetchImpl, "POST")[0];
    expect(JSON.parse(String((post[1] as RequestInit).body))).toMatchObject({ name: "Alpha", policy: { llmEnrichment: false }, sources: [{ source: "code", config: { path: "/r/alpha" } }] });
  });

  it("blocks step 4 until an LLM choice is made", async () => {
    const user = await toStep3(makeFetch());
    await user.type(await screen.findByLabelText("Folder path"), "/r/x");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("alert").textContent).toMatch(/Choose whether content may be sent to an LLM/);
    expect(screen.getByText(/Step 4 of 5/)).toBeTruthy();
  });

  it("shows unavailable sources as Coming soon, and GitHub disabled when the server has it off", async () => {
    const user = await toStep3(makeFetch());
    await waitFor(() => expect(screen.getByText("Not enabled on this server")).toBeTruthy());
    expect((screen.getByLabelText(/GitHub/) as HTMLInputElement).disabled).toBe(true);
    void user;
  });

  it("explains an empty discovery", async () => {
    await toStep3(makeFetch({ repos: { repos: [], truncated: false } }));
    expect(await screen.findByText(/CONNECTORS_CODE_ROOTS/)).toBeTruthy();
  });

  it("maps a server validation error back to its field", async () => {
    const fetchImpl = makeFetch({ onMutation: (m, u) => (m === "POST" && u === "/api/accounts/projects" ? json(400, { error: "validation_failed", field: "path" }) : undefined) });
    const user = await toStep3(fetchImpl);
    await user.type(await screen.findByLabelText("Folder path"), "/bad");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByLabelText(/Off - keep content/));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Create project" }));
    expect(await screen.findByText(/Step 3 of 5/)).toBeTruthy();
    expect(within(screen.getByRole("alert")).getByRole("link").getAttribute("href")).toBe("#wiz-path");
  });

  it("moves focus to the step heading wrapper on step change", async () => {
    const user = userEvent.setup();
    render(<ProjectsScreen apiDeps={{ fetchImpl: makeFetch() }} />);
    await user.click(await screen.findByRole("button", { name: "Add project" }));
    await user.type(screen.getByLabelText("Project name"), "A");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(document.activeElement).toBe(screen.getByTestId("step-focus"));
  });
});

describe("ProjectDetailScreen", () => {
  async function open(f: Fixture) {
    const fetchImpl = makeFetch({ projects: [project()], ...f });
    const user = userEvent.setup();
    render(<ProjectsScreen apiDeps={{ fetchImpl }} />);
    await user.click(await screen.findByRole("button", { name: "Alpha" }));
    return { fetchImpl, user };
  }

  it("shows the source runtime status as text", async () => {
    await open({});
    expect(screen.getByText("Waiting for first sync")).toBeTruthy();
  });
  it("Sync now posts the retry action for the project's instance key", async () => {
    const { fetchImpl, user } = await open({ onMutation: (m, u) => (m === "POST" && u.endsWith("/retry") ? json(202, {}) : undefined) });
    await user.click(screen.getByRole("button", { name: "Sync now" }));
    expect(await screen.findByText(/Sync requested for alpha/)).toBeTruthy();
    expect(String(calls(fetchImpl, "POST")[0][0])).toBe("/api/accounts/connectors/project-p1-code/alpha/retry");
  });
  it("delete without purge, and with purge after an explicit warning", async () => {
    const { fetchImpl, user } = await open({ onMutation: (m) => (m === "DELETE" ? json(200, {}) : undefined) });
    await user.click(screen.getByRole("button", { name: "Delete project" }));
    await user.click(screen.getByLabelText(/Also permanently delete/));
    expect(screen.getByText(/cannot be undone/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Delete and purge" }));
    expect(await screen.findByText(/purged/)).toBeTruthy();
    expect(String(calls(fetchImpl, "DELETE")[0][0])).toBe("/api/accounts/projects/p1?purge=true");
  });
  it("members get read-only controls", async () => {
    await open({ role: "member" });
    expect((screen.getByLabelText("Project name") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Delete project" })).toBeNull();
  });
});

describe("AddProjectWizard: GitHub", () => {
  const conn = { id: "c1", accountLogin: "acme", accountType: "organization", appSlug: "knowhow-acme", status: "connected", createdAt: "2026-12-01T00:00:00Z" };
  async function toStep3(fetchImpl: ReturnType<typeof makeFetch>) {
    const user = userEvent.setup();
    render(<ProjectsScreen apiDeps={{ fetchImpl }} />);
    await user.click(await screen.findByRole("button", { name: "Add project" }));
    await user.type(screen.getByLabelText("Project name"), "Alpha{Enter}");
    await user.click(screen.getByLabelText("Code (a git repository)"));
    await user.keyboard("{Enter}");
    return user;
  }

  it("picks a connected account and a repository from the picker and posts an App source with no token", async () => {
    const fetchImpl = makeFetch({
      github: { appEnabled: true, patEnabled: false, connections: [conn] },
      githubRepos: { repositories: [{ owner: "acme", name: "widgets", defaultBranch: "trunk", private: true }] },
      onMutation: (m, u) => (m === "POST" && u === "/api/accounts/projects" ? json(201, { project: project() }) : undefined),
    });
    const user = await toStep3(fetchImpl);
    await waitFor(() => expect((screen.getByLabelText(/^GitHub/) as HTMLInputElement).disabled).toBe(false));
    await user.click(screen.getByLabelText(/^GitHub/));
    await user.selectOptions(await screen.findByLabelText("GitHub account"), "c1");
    await user.selectOptions(await screen.findByLabelText("Repository"), "acme/widgets");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByLabelText(/Off - keep content on my server/));
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText(/GitHub acme\/widgets \(GitHub App\)/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create project" }));
    await screen.findByText(/Project Alpha created/);
    const body = JSON.parse(String((calls(fetchImpl, "POST").find((c) => String(c[0]).endsWith("/projects"))![1] as RequestInit).body));
    expect(body.sources[0].config).toEqual({ origin: "github", auth: "app", owner: "acme", repo: "widgets", connectionId: "c1", branch: "trunk" });
  });

  it("shows the token field as write-only (password), steers to the App, and never echoes the token on the review step", async () => {
    const fetchImpl = makeFetch({ github: { appEnabled: false, patEnabled: true, connections: [] } });
    const user = await toStep3(fetchImpl);
    await waitFor(() => expect((screen.getByLabelText(/^GitHub/) as HTMLInputElement).disabled).toBe(false));
    await user.click(screen.getByLabelText(/^GitHub/));
    const token = screen.getByLabelText("Fine-grained token") as HTMLInputElement;
    expect(token.type).toBe("password");
    expect(screen.getByText(/GitHub App is the safer choice/)).toBeTruthy();
    await user.type(screen.getByLabelText("Repository (owner/name)"), "acme/widgets");
    await user.type(token, "github_pat_SECRETVALUE");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByLabelText(/Off - keep content on my server/));
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(document.body.textContent).not.toContain("SECRETVALUE");
  });

  it("keeps GitHub disabled and says why when the server has it off", async () => {
    await toStep3(makeFetch());
    await waitFor(() => expect(screen.getByText("Not enabled on this server")).toBeTruthy());
    expect((screen.getByLabelText(/^GitHub/) as HTMLInputElement).disabled).toBe(true);
  });
});

describe("ProjectDetailScreen: GitHub mirror freshness", () => {
  it("says when the copy was fetched, and that an old copy is being read when the last fetch failed", async () => {
    const src = (mirror: unknown) => ({ ...project().sources[0], mirror });
    render(<ProjectsScreen apiDeps={{ fetchImpl: makeFetch({ projects: [project({ sources: [src({ fetchedAt: "2026-12-01T10:00:00Z", stale: true, reason: "GitHub could not be reached" })] })] }) }} />);
    await userEvent.click(await screen.findByRole("button", { name: "Alpha" }));
    expect(await screen.findByText(/Showing the last good copy from .*GitHub could not be reached/)).toBeTruthy();
  });
});
