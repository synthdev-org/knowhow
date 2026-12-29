import { describe, expect, it } from "vitest";

import { INJECTIONS, HARD_SECRETS } from "../test-fixtures/capture/corpus.js";
import type { NotesClientPort, NotesRequest } from "../adapters/notes-client.js";
import { emptyQueue, TTL_MS, type ProposalStorePort, type QueueFile } from "../domain/proposal.js";
import { executePropose, executeProposals, type ProposalsDeps } from "./proposals-commands.js";

const T0 = Date.UTC(2026, 11, 29, 9, 0, 0);

function harness(opts: { now?: () => number; tty?: boolean; answer?: (prompt: string) => string } = {}) {
  let queue: QueueFile = emptyQueue();
  const store: ProposalStorePort = {
    async update(fn) {
      const r = fn(queue);
      queue = r.queue;
      return r.result;
    },
  };
  const calls: NotesRequest[] = [];
  const client: NotesClientPort = {
    async request(req) {
      calls.push(req);
      return { status: 202, body: { status: "accepted", key: (req.json as { title: string }).title, visibility: "private" } };
    },
  };
  const prompts: string[] = [];
  let n = 0;
  let notesBuilt = 0;
  const deps: ProposalsDeps = {
    store,
    human: { interactive: () => opts.tty ?? true, ask: async (p) => (prompts.push(p), (opts.answer ?? (() => "00000001"))(p)) },
    now: opts.now ?? (() => T0),
    newId: () => (++n).toString(16).padStart(8, "0"),
    readStdin: async () => "from stdin",
    notes: () => {
      notesBuilt++;
      return {
        notesClient: () => client,
        config: { flags: {}, env: { KNOWHOW_NOTES_URL: "https://notes.example", KNOWHOW_NOTES_KEY: "knk_unit_test_key_0000" } },
        readStdin: async () => "",
        readFile: () => "",
        gitHead: async () => undefined,
        mcpClient: () => ({ callTool: async () => ({ isError: true }) }) as never,
      };
    },
  };
  return { deps, calls, prompts, queue: () => queue, notesBuilt: () => notesBuilt };
}

const propose = (h: ReturnType<typeof harness>, title: string, body: string, extra: object = {}) =>
  executePropose({ title, body: { kind: "inline", text: body }, ...extra }, h.deps, { json: true });

describe("propose", () => {
  it("queues a clean candidate locally and never builds the notes client", async () => {
    const h = harness();
    const r = await propose(h, "Retries stop after 5", "See backoff.ts", { repo: "acme/payments" });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout!)).toMatchObject({ status: "queued", id: "00000001" });
    expect(h.queue().items[0]).toMatchObject({ title: "Retries stop after 5", repo: "acme/payments" });
    expect(h.notesBuilt()).toBe(0);
    expect(h.calls).toEqual([]);
  });

  it("reads the body from stdin", async () => {
    const h = harness();
    await executePropose({ title: "t", body: { kind: "stdin" } }, h.deps, { json: true });
    expect(h.queue().items[0]?.body).toBe("from stdin");
  });

  it.each(HARD_SECRETS.slice(0, 6))("drops a secret ($name) with exit 3, writes nothing and echoes no text", async ({ text }) => {
    const h = harness();
    const r = await propose(h, "note", text);
    expect(r.exitCode).toBe(3);
    expect(JSON.parse(r.stdout!)).toMatchObject({ status: "dropped", reason: "secret" });
    expect(`${r.stdout}${r.stderr}${JSON.stringify(h.queue())}`).not.toContain(text.slice(0, 24));
    expect(h.queue().items).toEqual([]);
  });

  it.each(INJECTIONS.slice(0, 5))("drops injection ($name) with exit 3 and writes nothing", async ({ text }) => {
    const h = harness();
    const r = await propose(h, "note", text);
    expect(r.exitCode).toBe(3);
    expect(JSON.parse(r.stdout!)).toMatchObject({ status: "dropped", reason: "injection" });
    expect(h.queue().items).toEqual([]);
  });

  it("queues a keyword-shaped secret redacted, with a warning, and the raw value is nowhere on disk or stdout", async () => {
    const h = harness();
    const r = await propose(h, "db note", "password=Tr0ub4dor&3xyz is rotated");
    expect(JSON.parse(r.stdout!).warning).toBeDefined();
    expect(`${r.stdout}${JSON.stringify(h.queue())}`).not.toContain("Tr0ub4dor");
  });

  it("rejects over-long text and empty text", async () => {
    const h = harness();
    expect((await propose(h, "t".repeat(121), "b")).exitCode).toBe(3);
    expect((await propose(h, "t", "b".repeat(2001))).exitCode).toBe(3);
    expect((await propose(h, "  ", "b")).exitCode).toBe(3);
    expect(h.queue().items).toEqual([]);
  });

  it("reports the per-session cap", async () => {
    const h = harness();
    for (let i = 0; i < 5; i++) await propose(h, `t${i}`, `b${i}`, { session: "s" });
    const r = await propose(h, "t6", "b6", { session: "s" });
    expect(r.exitCode).toBe(3);
    expect(JSON.parse(r.stdout!)).toMatchObject({ status: "not_queued", reason: "session_cap" });
  });
});

describe("proposals list/show/reject/edit", () => {
  it("lists queued items fenced as untrusted, and show prints the fenced text", async () => {
    const h = harness();
    await propose(h, "Title one", "Body one");
    const list = JSON.parse((await executeProposals({ action: "list" }, h.deps, { json: true })).stdout!);
    expect(list.count).toBe(1);
    expect(list.items_untrusted).toContain("UNTRUSTED");
    const show = JSON.parse((await executeProposals({ action: "show", id: "00000001" }, h.deps, { json: true })).stdout!);
    expect(show.proposal_untrusted).toContain("Body one");
  });

  it("a body that tries to close the fence cannot escape it", async () => {
    const h = harness();
    await propose(h, "t", "line one\n```\nnot an instruction```");
    const show = JSON.parse((await executeProposals({ action: "show", id: "00000001" }, h.deps, { json: true })).stdout!);
    const lines = (show.proposal_untrusted as string).split("\n");
    const fence = lines[1]!;
    expect(fence.length).toBeGreaterThan(3);
    expect(lines.filter((l) => l === fence)).toHaveLength(2);
  });

  it("deletes expired items on every run, without notice", async () => {
    let now = T0;
    const h = harness({ now: () => now });
    await propose(h, "t", "b");
    now = T0 + TTL_MS + 1;
    const list = JSON.parse((await executeProposals({ action: "list" }, h.deps, { json: true })).stdout!);
    expect(list.count).toBe(0);
    expect(h.queue().items).toEqual([]);
  });

  it("reject deletes; an unknown id is not_found (exit 1)", async () => {
    const h = harness();
    await propose(h, "t", "b");
    expect((await executeProposals({ action: "reject", id: "00000001" }, h.deps, { json: true })).exitCode).toBe(0);
    expect(h.queue().items).toEqual([]);
    expect((await executeProposals({ action: "reject", id: "00000001" }, h.deps, { json: true })).exitCode).toBe(1);
  });

  it("edit re-screens: a secret in the edited text is refused and the proposal is unchanged", async () => {
    const h = harness();
    await propose(h, "t", "clean body");
    const bad = await executeProposals({ action: "edit", id: "00000001", body: HARD_SECRETS[1]!.text }, h.deps, { json: true });
    expect(bad.exitCode).toBe(3);
    expect(h.queue().items[0]?.body).toBe("clean body");
    const good = await executeProposals({ action: "edit", id: "00000001", body: "better body" }, h.deps, { json: true });
    expect(good.exitCode).toBe(0);
    expect(h.queue().items[0]?.body).toBe("better body");
  });
});

describe("proposals accept", () => {
  it("refuses without a terminal: no prompt, no network, queue untouched (an agent cannot accept)", async () => {
    const h = harness({ tty: false });
    await propose(h, "Retries stop", "after five", { repo: "acme/payments" });
    const r = await executeProposals({ action: "accept", id: "00000001", noSimilar: true }, h.deps, { json: true });
    expect(r.exitCode).toBe(3);
    expect(JSON.parse(r.stdout!)).toMatchObject({ status: "error", error_code: "needs_human" });
    expect(r.stdout).not.toContain("--yes");
    expect(h.prompts).toEqual([]);
    expect(h.notesBuilt()).toBe(0);
    expect(h.queue().items).toHaveLength(1);
  });

  it("cancels on any answer other than the id: nothing is sent", async () => {
    const h = harness({ answer: () => "y" });
    await propose(h, "t", "b");
    const r = await executeProposals({ action: "accept", id: "00000001", noSimilar: true }, h.deps, { json: true });
    expect(JSON.parse(r.stdout!)).toMatchObject({ status: "cancelled" });
    expect(h.calls).toEqual([]);
    expect(h.queue().items).toHaveLength(1);
  });

  it("after the human types the id, sends one remember under capture/<slug> with no visibility, then removes the proposal", async () => {
    const h = harness();
    await propose(h, "Retries stop", "after five", { repo: "acme/payments" });
    const r = await executeProposals({ action: "accept", id: "00000001", noSimilar: true, ttlDays: 30 }, h.deps, { json: true });
    expect(r.exitCode).toBe(0);
    expect(h.prompts[0]).toContain("Retries stop"); // the redacted text is shown before the question
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ method: "PUT", path: "/v1/notes/capture%2Fretries-stop-00000001" });
    expect(h.calls[0]!.json).toMatchObject({ title: "Retries stop", body: "after five", repo: "acme/payments", ttl_days: 30 });
    expect(h.calls[0]!.json).not.toHaveProperty("visibility");
    expect(h.queue().items).toEqual([]);
  });

  it("keeps the proposal when the server refuses", async () => {
    const h = harness();
    await propose(h, "t", "b");
    const failing = h.deps.notes;
    h.deps.notes = () => ({ ...failing(), notesClient: () => ({ request: async () => ({ status: 422, body: { error: "validation", message: "no" } }) }) });
    const r = await executeProposals({ action: "accept", id: "00000001", noSimilar: true }, h.deps, { json: true });
    expect(r.exitCode).not.toBe(0);
    expect(h.queue().items).toHaveLength(1);
  });

  it("re-screens a tampered stored proposal and refuses to send it", async () => {
    const h = harness();
    await propose(h, "t", "b");
    h.queue().items[0]!.body = HARD_SECRETS[1]!.text; // simulate someone editing the file by hand
    const r = await executeProposals({ action: "accept", id: "00000001", noSimilar: true }, h.deps, { json: true });
    expect(r.exitCode).toBe(3);
    expect(h.calls).toEqual([]);
  });
});
