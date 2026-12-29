import { describe, expect, it } from "vitest";

import type { HookState, HookStatePort } from "../adapters/hook-state.js";
import type { McpClientPort } from "../adapters/mcp-client.js";
import { CAPTURE_REASON, SAVE_NUDGE_REASON } from "../domain/save-guidance.js";
import { execute, type HookCommandDeps } from "./hook-command.js";

const goodResult = { content: [], structuredContent: { results: [{ ref: "chunk:1", content: "hello", scope_match: "note" }] } };

function deps(over: Partial<HookCommandDeps> = {}, client?: McpClientPort): HookCommandDeps {
  return {
    readStdin: async () => '{"cwd":"/w"}',
    gitRemote: async () => "git@github.com:acme/payments.git",
    mcpClient: () => client ?? { callTool: async () => goodResult },
    env: { KNOWHOW_MCP_URL: "http://127.0.0.1:1/mcp", KNOWHOW_API_KEY: "k" },
    ...over,
  };
}

describe("hook session-start", () => {
  it("prints the context block and sends a repo-scoped search", async () => {
    let sent: Record<string, unknown> | undefined;
    const res = await execute(deps({}, { callTool: async (_n, a) => ((sent = a), goodResult) }));
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("chunk:1 hello");
    expect(sent).toMatchObject({ query: "payments", query_context: { scopes: ["note:acme/payments"] } });
  });

  const failOpen: Array<[string, Partial<HookCommandDeps>]> = [
    ["stdin throws", { readStdin: async () => Promise.reject(new Error("x")) }],
    ["no cwd", { readStdin: async () => "garbage" }],
    ["no remote", { gitRemote: async () => undefined }],
    ["unparseable remote", { gitRemote: async () => "nonsense" }],
    ["missing url", { env: { KNOWHOW_API_KEY: "k" } }],
    ["missing key", { env: { KNOWHOW_MCP_URL: "http://127.0.0.1:1/mcp" } }],
    ["insecure url", { env: { KNOWHOW_MCP_URL: "http://example.com/mcp", KNOWHOW_API_KEY: "k" } }],
    ["server unreachable", { mcpClient: () => ({ callTool: () => Promise.reject(new Error("ECONNREFUSED")) }) }],
    ["tool error", { mcpClient: () => ({ callTool: async () => ({ content: [], isError: true }) }) }],
    ["no hits", { mcpClient: () => ({ callTool: async () => ({ content: [], structuredContent: { results: [] } }) }) }],
    ["hang", { mcpClient: () => ({ callTool: () => new Promise(() => {}) }), deadlineMs: 20 }],
    ["stdin hang", { readStdin: () => new Promise(() => {}), deadlineMs: 20 }],
  ];
  it.each(failOpen)("exits 0 with no output when %s", async (_name, over) => {
    expect(await execute(deps(over))).toEqual({ exitCode: 0 });
  });
});

describe("session-start double fire guard", () => {
  function store() {
    const m = new Map<string, HookState>();
    const state: HookStatePort = { load: (id) => m.get(id) ?? { prompts: 0, recalled: false, nudged: false }, save: (id, v) => (m.set(id, v), true) };
    return state;
  }
  it("recalls once for two starts of the same repo within the window, again after it", async () => {
    const state = store();
    let t = 1000;
    let calls = 0;
    const d = () => deps({ state, now: () => t }, { callTool: async () => (calls++, goodResult) });
    expect((await execute(d())).stdout).toContain("chunk:1");
    t += 500;
    expect(await execute(d(), "cursor-session-start")).toEqual({ exitCode: 0 });
    t += 20_000;
    expect((await execute(d())).stdout).toContain("chunk:1");
    expect(calls).toBe(2);
  });
  it("same session id twice is suppressed; two session ids in one repo both recall", async () => {
    const state = store();
    const at = (sid: string) => deps({ state, now: () => 1, readStdin: async () => JSON.stringify({ cwd: "/w", session_id: sid }) });
    expect((await execute(at("a"))).stdout).toContain("chunk:1");
    expect(await execute(at("a"), "cursor-session-start")).toEqual({ exitCode: 0 });
    expect((await execute(at("b"))).stdout).toContain("chunk:1");
  });
  it("an invalid-config fire does not consume the claim for a later valid fire", async () => {
    const state = store();
    await execute(deps({ state, now: () => 1, env: { KNOWHOW_API_KEY: "k" } }));
    expect((await execute(deps({ state, now: () => 2 }))).stdout).toContain("chunk:1");
    expect(await execute(deps({ state, now: () => 3 }))).toEqual({ exitCode: 0 });
  });
  it("falls back to repo dedup without a session id", async () => {
    const state = store();
    await execute(deps({ state, now: () => 1 }));
    expect(await execute(deps({ state, now: () => 2 }))).toEqual({ exitCode: 0 });
  });
  it("does not suppress a different repo", async () => {
    const state = store();
    await execute(deps({ state, now: () => 1 }));
    const other = await execute(deps({ state, now: () => 2, gitRemote: async () => "git@github.com:acme/other.git" }));
    expect(other.stdout).toContain("chunk:1");
  });
});

describe("hook user-prompt", () => {
  const stdin = (o: object = {}) => JSON.stringify({ session_id: "s1", cwd: "/w", prompt: "how does the payment retry backoff work", ...o });
  function mem() {
    const m = new Map<string, HookState>();
    const state: HookStatePort = { load: (id) => m.get(id) ?? { prompts: 0, recalled: false, nudged: false }, save: (id, s) => (m.set(id, s), true) };
    return { m, state };
  }
  const run = (d: Partial<HookCommandDeps>) => execute(deps(d), "user-prompt");

  it("searches with the prompt text and repo scope, once per session", async () => {
    const { state } = mem();
    const sent: Array<Record<string, unknown>> = [];
    const mcpClient = () => ({ callTool: async (_n: string, a: Record<string, unknown>) => (sent.push(a), goodResult) });
    const first = await run({ state, readStdin: async () => stdin(), mcpClient });
    expect(first.stdout).toContain("chunk:1 hello");
    expect(sent[0]).toMatchObject({ query: "how does the payment retry backoff work", limit: 5, query_context: { scopes: ["note:acme/payments"] } });
    expect((await run({ state, readStdin: async () => stdin(), mcpClient })).stdout).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("searches without a scope when no repo is inferable", async () => {
    let sent: Record<string, unknown> = {};
    const res = await run({ state: mem().state, gitRemote: async () => undefined, readStdin: async () => stdin(), mcpClient: () => ({ callTool: async (_n, a) => ((sent = a), goodResult) }) });
    expect(res.stdout).toContain("chunk:1");
    expect(sent.query_context).toBeUndefined();
  });

  it("does not spend the once-per-session recall on a skipped prompt", async () => {
    const { m, state } = mem();
    let calls = 0;
    const mcpClient = () => ({ callTool: async () => (calls++, goodResult) });
    for (const prompt of ["/help", "short", "use ghp_abcdefghijklmnopqrstuvwxyz0123456789 please"]) await run({ state, readStdin: async () => stdin({ prompt }), mcpClient });
    expect(calls).toBe(0);
    expect(m.get("s1")).toEqual({ prompts: 3, recalled: false, nudged: false });
    await run({ state, readStdin: async () => stdin(), mcpClient });
    expect(calls).toBe(1);
  });

  it("skips the search when the recall flag cannot be persisted", async () => {
    let searched = 0;
    const state: HookStatePort = { load: () => ({ prompts: 0, recalled: false, nudged: false }), save: () => false };
    await run({ state, readStdin: async () => stdin(), mcpClient: () => ({ callTool: async () => (searched++, goodResult) }) });
    expect(searched).toBe(0);
  });

  it("spends the recall even when the search fails, and adds the save line when notes are configured", async () => {
    const { m, state } = mem();
    await run({ state, readStdin: async () => stdin(), mcpClient: () => ({ callTool: () => Promise.reject(new Error("x")) }) });
    expect(m.get("s1")?.recalled).toBe(true);
    const res = await run({ state: mem().state, readStdin: async () => stdin(), env: { ...deps().env, KNOWHOW_NOTES_URL: "http://127.0.0.1:1", KNOWHOW_NOTES_KEY: "k" } });
    expect(res.stdout).toContain("knowhow-axi remember");
  });

  it.each([
    ["no session id", { readStdin: async () => stdin({ session_id: undefined }) }],
    ["no state port", { state: undefined }],
    ["stdin hang", { readStdin: () => new Promise<string>(() => {}), deadlineMs: 20 }],
  ])("is silent with %s", async (_n, over) => {
    expect(await run({ state: mem().state, ...over })).toEqual({ exitCode: 0 });
  });
});

describe("hook stop", () => {
  const notes = { KNOWHOW_NOTES_URL: "http://127.0.0.1:1", KNOWHOW_NOTES_KEY: "k" };
  const stdin = (o: object = {}) => JSON.stringify({ session_id: "s1", ...o });
  const stateWith = (s: Partial<HookState>) => {
    const m = new Map<string, HookState>([["s1", { prompts: 3, recalled: false, nudged: false, ...s }]]);
    return { m, state: { load: (id: string) => m.get(id) as HookState, save: (id: string, v: HookState) => (m.set(id, v), true) } satisfies HookStatePort };
  };
  const run = (d: Partial<HookCommandDeps>) => execute(deps({ env: { ...deps().env, ...notes }, ...d }), "stop");

  it("asks once for a save with decision block, then never again", async () => {
    const { state } = stateWith({});
    const res = await run({ state, readStdin: async () => stdin() });
    expect(JSON.parse(res.stdout as string)).toEqual({ decision: "block", reason: SAVE_NUDGE_REASON });
    expect((await run({ state, readStdin: async () => stdin() })).stdout).toBeUndefined();
  });

  it("never blocks when the nudged flag cannot be persisted, and blocks once when it can", async () => {
    const failing: HookStatePort = { load: () => ({ prompts: 3, recalled: false, nudged: false }), save: () => false };
    expect(await run({ state: failing, readStdin: async () => stdin() })).toEqual({ exitCode: 0 });
    expect((await run({ state: stateWith({}).state, readStdin: async () => stdin() })).stdout).toContain('"decision":"block"');
  });

  it.each([
    ["stop_hook_active", { stop_hook_active: true }, {}, notes],
    ["a trivial session", {}, { prompts: 2 }, notes],
    ["already nudged", {}, { nudged: true }, notes],
    ["notes not configured", {}, {}, {}],
  ])("stays silent for %s", async (_n, input, st, env) => {
    const res = await run({ state: stateWith(st).state, readStdin: async () => stdin(input), env: { KNOWHOW_MCP_URL: "http://127.0.0.1:1/mcp", KNOWHOW_API_KEY: "k", ...env } });
    expect(res).toEqual({ exitCode: 0 });
  });
});

describe("hook capture-stop", () => {
  const notes = { KNOWHOW_NOTES_URL: "http://127.0.0.1:1", KNOWHOW_NOTES_KEY: "k" };
  const stdin = (o: object = {}) => JSON.stringify({ session_id: "s1", ...o });
  const stateWith = (s: Partial<HookState>) => {
    const m = new Map<string, HookState>([["s1", { prompts: 3, recalled: false, nudged: false, ...s }]]);
    return { m, state: { load: (id: string) => m.get(id) as HookState, save: (id: string, v: HookState) => (m.set(id, v), true) } satisfies HookStatePort };
  };
  const run = (d: Partial<HookCommandDeps>, env: object = notes) => execute(deps({ env: { ...deps().env, ...env }, ...d }), "capture-stop");

  it("asks once per session with the capture wording, then never again", async () => {
    const { state } = stateWith({});
    const res = await run({ state, readStdin: async () => stdin() });
    expect(JSON.parse(res.stdout as string)).toEqual({ decision: "block", reason: CAPTURE_REASON });
    expect((await run({ state, readStdin: async () => stdin() })).stdout).toBeUndefined();
  });

  it("never fires after the plain nudge already fired for the session (shared flag)", async () => {
    expect((await run({ state: stateWith({ nudged: true }).state, readStdin: async () => stdin() })).stdout).toBeUndefined();
  });

  it("wording points at propose and never tells an agent to accept", () => {
    expect(CAPTURE_REASON).toContain("knowhow-axi propose");
    expect(CAPTURE_REASON.toLowerCase()).not.toContain("accept");
    expect(CAPTURE_REASON).not.toContain("--yes");
  });

  it.each([
    ["stop_hook_active", { stop_hook_active: true }, {}, {}],
    ["a trivial session", {}, { prompts: 2 }, {}],
    ["KNOWHOW_CAPTURE=0", {}, {}, { KNOWHOW_CAPTURE: "0" }],
  ])("stays silent for %s", async (_n, input, st, extra) => {
    expect(await run({ state: stateWith(st).state, readStdin: async () => stdin(input) }, { ...notes, ...extra })).toEqual({ exitCode: 0 });
  });

  it("stays silent when notes are not configured", async () => {
    expect(await run({ state: stateWith({}).state, readStdin: async () => stdin() }, {})).toEqual({ exitCode: 0 });
  });

  it("does not read or echo anything from stdin beyond session id and the active flag", async () => {
    const res = await run({ state: stateWith({}).state, readStdin: async () => stdin({ transcript_path: "/secret/t.jsonl", last_assistant_message: "AKIAABCDEFGHIJKLMNOP" }) });
    expect(res.stdout).not.toContain("transcript");
    expect(res.stdout).not.toContain("AKIA");
  });
});

describe("hook session-start proposal count (CAP-2.2)", () => {
  it("adds one counts-only line when proposals wait", async () => {
    const res = await execute(deps({ proposalCount: async () => 2 }), "session-start");
    expect(res.stdout).toContain("2 capture proposals waiting");
    expect(res.stdout).toContain("chunk:1 hello");
  });
  it("prints the line even without a repo recall, singular for one", async () => {
    const res = await execute(deps({ gitRemote: async () => undefined, proposalCount: async () => 1 }), "session-start");
    expect(res.stdout).toBe("1 capture proposal waiting; the member can review them with: knowhow-axi proposals");
  });
  it.each([["zero", async () => 0, {}], ["a failing count", () => Promise.reject(new Error("x")), {}], ["KNOWHOW_CAPTURE=0", async () => 3, { KNOWHOW_CAPTURE: "0" }]])("adds nothing for %s", async (_n, proposalCount, extra) => {
    const res = await execute(deps({ proposalCount, env: { ...deps().env, ...extra } }), "session-start");
    expect(res.stdout ?? "").not.toContain("waiting");
  });
});

describe("hook cursor-session-start", () => {
  it("reads workspace_roots and prints additional_context JSON", async () => {
    const res = await execute(deps({ readStdin: async () => '{"workspace_roots":["/w"],"session_id":"s"}' }), "cursor-session-start");
    expect(JSON.parse(res.stdout as string).additional_context).toContain("chunk:1 hello");
  });
  it("is silent when there is nothing to say or on error", async () => {
    expect(await execute(deps({ gitRemote: async () => undefined }), "cursor-session-start")).toEqual({ exitCode: 0 });
    expect(await execute(deps({ mcpClient: () => ({ callTool: () => Promise.reject(new Error("x")) }) }), "cursor-session-start")).toEqual({ exitCode: 0 });
  });
});
