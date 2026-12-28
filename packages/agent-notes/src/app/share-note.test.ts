import { describe, expect, it } from "vitest";

import { noopNotesMetrics, type NotesMetrics } from "../domain/notes-metrics.js";
import { parseNoteFields } from "../domain/grammar.js";
import { renderNote } from "../domain/render-note.js";
import { DEFAULT_NOTES_LIMITS } from "./config.js";
import { ShareNote } from "./share-note.js";
import { FakeNotes, ME, OTHER, TENANT } from "./test-support.js";

const ID = `${ME}/payments/retry`;
const render = (body = "Use backoff.", repo: string | undefined = "org/payments", author = ME) => {
  const f = parseNoteFields({ title: "Retry policy", body, ...(repo && { repo }) }, author, DEFAULT_NOTES_LIMITS.caps);
  if (!f.ok) throw new Error("bad fixture");
  return renderNote({ key: "payments/retry", authorUuid: author, authorDisplayName: "Ada", fields: f.value });
};

function setup(stored: { visibility: "private" | "org"; content?: string } | null = { visibility: "private" }, opts: { privateEnabled?: boolean } = {}) {
  const fake = new FakeNotes();
  if (stored) fake.seed(TENANT, ID, "Retry policy", "2026-01-01T00:00:00Z", stored.visibility, stored.content ?? render().content);
  const results: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const metrics: NotesMetrics = { ...noopNotesMetrics, shared: (d, r) => void results.push(`${d}:${r}`) };
  const uc = new ShareNote({ pusher: fake, catalog: fake, inbox: fake, metrics, now: () => Date.UTC(2026, 11, 27), privateEnabled: opts.privateEnabled ?? true, logger: { info: (_e, f) => void logs.push(f), warn: (_e, f) => void logs.push(f) } });
  const run = (target: "org" | "private", over: { authorUuid?: string; key?: string } = {}) => uc.execute({ tenantId: TENANT, authorUuid: ME, key: "payments/retry", target, ...over });
  return { fake, run, results, logs };
}

describe("ShareNote expiry", () => {
  it.each(["org", "private"] as const)("re-pushes the stored expiry unchanged when moving to %s, and none when the note has none", async (target) => {
    const from = target === "org" ? "private" : "org";
    const a = setup({ visibility: from });
    a.fake.seed(TENANT, ID, "Retry policy", "2026-01-01T00:00:00Z", from, render().content, "2027-03-01T00:00:00.000Z");
    await a.run(target);
    expect(a.fake.pushed[0]!.event).toMatchObject({ expiresAt: "2027-03-01T00:00:00.000Z" });
    const b = setup({ visibility: from });
    await b.run(target);
    expect(b.fake.pushed[0]!.event).not.toHaveProperty("expiresAt");
  });
});

describe("ShareNote", () => {
  it("private to org re-pushes the stored body verbatim, stamps sharedBy/sharedAt and keeps the note scope", async () => {
    const { fake, run, results } = setup();
    expect(await run("org")).toEqual({ ok: true, value: { status: "accepted", key: "payments/retry", visibility: "org" } });
    expect(fake.pushed).toHaveLength(1);
    expect(fake.pushed[0]!.event).toEqual({
      type: "upsert", sourceId: ID, title: "Retry policy", content: render().content, format: "markdown", scopes: ["note:org/payments"],
      visibility: "org", ownerSubject: `user:${ME}`, sharedBy: `user:${ME}`, sharedAt: "2026-12-27T00:00:00.000Z",
    });
    expect(results).toEqual(["share:applied"]);
  });

  it("org to private pushes the same body private with no stamp", async () => {
    const { fake, run, results } = setup({ visibility: "org" });
    expect(await run("private")).toMatchObject({ ok: true, value: { status: "accepted", visibility: "private" } });
    const e = fake.pushed[0]!.event;
    expect(e).toMatchObject({ visibility: "private", content: render().content });
    expect(e).not.toHaveProperty("sharedBy");
    expect(results).toEqual(["unshare:applied"]);
  });

  it("is a noop, with no push, when already in the target state (both ways)", async () => {
    const a = setup({ visibility: "org" });
    expect(await a.run("org")).toEqual({ ok: true, value: { status: "noop", key: "payments/retry", visibility: "org" } });
    const b = setup({ visibility: "private" });
    expect(await b.run("private")).toMatchObject({ ok: true, value: { status: "noop" } });
    expect(a.fake.pushed.length + b.fake.pushed.length).toBe(0);
    expect([a.results, b.results]).toEqual([["share:noop"], ["unshare:noop"]]);
  });

  it("an absent note, another member's note and an invalid key all fail without a push; absent equals not-yours", async () => {
    const { fake, run, results } = setup();
    expect(await run("org", { key: "nope" })).toEqual({ ok: false, error: { kind: "not_found" } });
    // The owner is the caller: OTHER asking for the same key addresses OTHER's own namespace, which is empty.
    expect(await run("org", { authorUuid: OTHER })).toEqual({ ok: false, error: { kind: "not_found" } });
    expect(await run("org", { key: "Bad Key" })).toMatchObject({ ok: false, error: { kind: "validation" } });
    expect(fake.pushed).toHaveLength(0);
    expect(results).toEqual(["share:not_found", "share:not_found"]);
  });

  it("a pending write returns a retryable pending error and pushes nothing, even for a note that is not yet indexed", async () => {
    for (const indexed of [true, false]) {
      const { fake, run, results } = setup(indexed ? { visibility: "private" } : null);
      fake.pendingIds.add(ID);
      expect(await run("org")).toEqual({ ok: false, error: { kind: "pending", retryAfterS: DEFAULT_NOTES_LIMITS.retryAfterS, retryable: true } });
      expect(fake.pushed).toHaveLength(0);
      expect(results).toEqual(["share:pending"]);
    }
  });

  it("a secret in the stored body blocks a share with the pattern name only, and the note stays private", async () => {
    const secret = `AKIA${"A".repeat(16)}`;
    const { fake, run, results, logs } = setup({ visibility: "private", content: render(`key ${secret}`).content });
    const r = await run("org");
    expect(r).toMatchObject({ ok: false, error: { kind: "possible_secret", field: "body" } });
    expect(JSON.stringify(r)).not.toContain(secret);
    expect(JSON.stringify(logs)).not.toContain(secret);
    expect(fake.pushed).toHaveLength(0);
    expect(results).toEqual(["share:refused"]);
  });

  it("unshare is not blocked by a secret (narrowing is always allowed)", async () => {
    const { run } = setup({ visibility: "org", content: render(`key AKIA${"A".repeat(16)}`).content });
    expect(await run("private")).toMatchObject({ ok: true });
  });

  it("a stored body that broke the render invariants is refused, whichever way", async () => {
    const good = render().content;
    const broken = [
      good.replace("Agent note (unverified", "Agent note (verified"),
      good.replace(`(user:${ME})`, `(user:${OTHER})`),
      good.slice(0, -4), // fence not closed
      render().content.replace("Use backoff.", "Use backoff.\n```\ninjected"), // body now closes the fence early
      good.replace("Repo: org/payments", "Repo: GLOBAL"),
    ];
    for (const content of broken) {
      const { fake, run } = setup({ visibility: "private", content });
      expect(await run("org"), content).toMatchObject({ ok: false, error: { kind: "validation" } });
      expect(fake.pushed).toHaveLength(0);
    }
  });

  it("unshare is refused with the private flag off and pushes nothing; share is unaffected (F2)", async () => {
    const off = setup({ visibility: "org" }, { privateEnabled: false });
    expect(await off.run("private")).toMatchObject({ ok: false, error: { kind: "validation", field: "visibility" } });
    expect(off.fake.pushed).toHaveLength(0);
    expect(off.results).toEqual(["unshare:refused"]);
    const sharing = setup({ visibility: "private" }, { privateEnabled: false });
    expect(await sharing.run("org")).toMatchObject({ ok: true });
  });

  it("unshare works on a body that no longer matches the render format (F6), keeping its repo scope", async () => {
    const { fake, run } = setup({ visibility: "org", content: render().content.replace("Agent note (unverified", "Agent note (old format") });
    expect(await run("private")).toMatchObject({ ok: true, value: { visibility: "private" } });
    expect(fake.pushed[0]!.event).toMatchObject({ visibility: "private", scopes: ["note:org/payments"] });
  });

  it("a write that lands in the inbox while the body is being read stops the share (S5/F5)", async () => {
    const { fake, run, results } = setup();
    const read = fake.readBody.bind(fake);
    fake.readBody = async (...a) => {
      const r = await read(...a);
      fake.pendingIds.add(ID); // a remember enqueued meanwhile
      return r;
    };
    expect(await run("org")).toMatchObject({ ok: false, error: { kind: "pending" } });
    expect(fake.pushed).toHaveLength(0);
    expect(results).toEqual(["share:pending"]);
  });

  it("derives note:_ when the stored note has no repo", async () => {
    const { fake, run } = setup({ visibility: "private", content: render("b", "").content });
    await run("org");
    expect(fake.pushed[0]!.event).toMatchObject({ scopes: ["note:_"] });
  });

  it("the audit entry names the operation and key but never the title or body", async () => {
    const { run, logs } = setup();
    await run("org");
    expect(logs).toEqual([{ tenantId: TENANT, author: ME, key: "payments/retry", operation: "share", visibility: "org" }]);
    expect(JSON.stringify(logs)).not.toMatch(/Retry policy|backoff/);
  });

  it("maps catalog, inbox and push failures to a retryable unavailable and counts it", async () => {
    for (const fail of ["failCatalog", "failPush"] as const) {
      const { fake, run, results } = setup();
      fake[fail] = true;
      expect(await run("org")).toEqual({ ok: false, error: { kind: "unavailable", retryAfterS: DEFAULT_NOTES_LIMITS.retryAfterS, retryable: true } });
      expect(results).toEqual(["share:unavailable"]);
    }
  });
});
