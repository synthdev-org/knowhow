import { describe, expect, it } from "vitest";
import type { TenantNoteSettings } from "../domain/ports.js";
import { noopNotesMetrics } from "../domain/notes-metrics.js";
import { DEFAULT_NOTES_LIMITS } from "./config.js";
import { RememberNote, type RememberInput } from "./remember-note.js";
import { FakeNotes, ME, OTHER, TENANT } from "./test-support.js";

const payload = { title: "Retry policy", body: "Use backoff.", repo: "org/payments" };
function setup(opts: { limits?: Partial<typeof DEFAULT_NOTES_LIMITS>; clock?: { t: number }; tenantSettings?: TenantNoteSettings } = {}) {
  const fake = new FakeNotes();
  const clock = opts.clock ?? { t: 0 };
  const logs: string[] = [];
  const uc = new RememberNote({
    pusher: fake,
    catalog: fake,
    inbox: fake,
    limits: { ...DEFAULT_NOTES_LIMITS, ...opts.limits },
    ...(opts.tenantSettings && { tenantSettings: opts.tenantSettings }),
    now: () => clock.t,
    logger: { warn: (e) => logs.push(`warn:${e}`), info: (e) => logs.push(`info:${e}`) },
  });
  const run = (over: Partial<RememberInput> = {}) =>
    uc.execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key: "payments/retry", payload, ...over });
  return { fake, run, clock, logs };
}
const errKind = (r: Awaited<ReturnType<ReturnType<typeof setup>["run"]>>) => (r.ok ? "ok" : r.error.kind);

describe("RememberNote", () => {
  it("makes exactly one runtime call with the author-namespaced id, rendered content and a single note scope", async () => {
    const { fake, run } = setup();
    expect(await run()).toEqual({ ok: true, value: { status: "accepted", key: "payments/retry", visibility: "private", replaced: false } });
    expect(fake.pushed).toHaveLength(1);
    const { tenantId, event } = fake.pushed[0]!;
    expect(tenantId).toBe(TENANT);
    expect(event).toMatchObject({ type: "upsert", sourceId: `${ME}/payments/retry`, title: "Retry policy", format: "markdown", scopes: ["note:org/payments"] });
    expect(event.type === "upsert" && event.content).toContain(`Author: Ada (user:${ME})`);
  });
  it("uses note:_ when no repo is given and never a payload-derived scope", async () => {
    const { fake, run } = setup();
    await run({ payload: { title: "t", body: "b" } });
    expect(fake.pushed[0]!.event).toMatchObject({ scopes: ["note:_"] });
    expect(errKind(await run({ payload: { ...payload, scopes: ["global"] } }))).toBe("unknown_field");
    expect(fake.pushed).toHaveLength(1);
  });
  it("two authors writing one key never collide", async () => {
    const { fake, run } = setup();
    await run();
    await run({ authorUuid: OTHER });
    const ids = fake.pushed.map((p) => p.event.sourceId);
    expect(ids).toEqual([`${ME}/payments/retry`, `${OTHER}/payments/retry`]);
  });
  it("an immediate second write to the same key is accepted (no rewrite limit) and converges to the same id", async () => {
    const { fake, run } = setup();
    expect((await run()).ok).toBe(true);
    expect((await run({ payload: { ...payload, body: "typo fixed" } })).ok).toBe(true);
    expect(new Set(fake.pushed.map((p) => p.event.sourceId)).size).toBe(1);
  });
  it("validation, unknown field, secret and oversize fail without any runtime call", async () => {
    const { fake, run } = setup();
    expect(errKind(await run({ key: "Bad Key" }))).toBe("validation");
    expect(errKind(await run({ authorDisplayName: "a\nb" }))).toBe("validation");
    expect(errKind(await run({ payload: { ...payload, key: "x" } }))).toBe("unknown_field");
    expect(errKind(await run({ payload: { ...payload, body: "x".repeat(901) } }))).toBe("too_large");
    expect(await run({ payload: { ...payload, body: "my key AKIAIOSFODNN7EXAMPLE" } })).toEqual({ ok: false, error: { kind: "possible_secret", field: "body", pattern: "aws-access-key-id" } });
    expect(await run({ key: "ghp_abcdefghijklmnopqrstuvwxyz0123" })).toEqual({ ok: false, error: { kind: "possible_secret", field: "key", pattern: "github-token" } });
    expect(fake.pushed).toHaveLength(0);
  });
  it("refuses, rather than splits, a note whose rendered form exceeds one chunk", async () => {
    const { fake, run } = setup();
    const r = await run({ payload: { ...payload, body: "a.".repeat(400) } });
    expect(r).toMatchObject({ ok: false, error: { kind: "too_large", field: "body" } });
    expect(fake.pushed).toHaveLength(0);
  });

  describe("ttl (Phase 3 expiry)", () => {
    const DAY = 86_400_000;
    const expiry = (f: FakeNotes, i = 0) => {
      const e = f.pushed[i]!.event;
      return e.type === "upsert" ? e.expiresAt : undefined;
    };
    it("ttlDays sets expiresAt from the injected clock; the body never mentions it", async () => {
      const { fake, run } = setup({ clock: { t: Date.UTC(2026, 0, 1) } });
      await run({ ttlDays: 7 });
      expect(expiry(fake)).toBe(new Date(Date.UTC(2026, 0, 1) + 7 * DAY).toISOString());
      const e = fake.pushed[0]!.event;
      expect(e.type === "upsert" && e.content).not.toMatch(/ttl|expire/i);
    });
    it("no ttl and no default leaves expiresAt absent", async () => {
      const { fake, run } = setup();
      await run();
      expect(fake.pushed[0]!.event).not.toHaveProperty("expiresAt");
    });
    it("the default applies, and an explicit ttl overrides it", async () => {
      const { fake, run } = setup({ limits: { defaultTtlDays: 30 } });
      await run();
      await run({ ttlDays: 2 });
      expect(expiry(fake, 0)).toBe(new Date(30 * DAY).toISOString());
      expect(expiry(fake, 1)).toBe(new Date(2 * DAY).toISOString());
    });
    it("a re-remember restarts the clock", async () => {
      const { fake, run, clock } = setup({ limits: { defaultTtlDays: 1 } });
      await run();
      clock.t = 5 * DAY;
      await run();
      expect(expiry(fake, 1)).toBe(new Date(6 * DAY).toISOString());
    });
    it("counts where the expiry came from and exposes expiresAt (ISO) in the result and the log, never the number as a label", async () => {
      const fake = new FakeNotes();
      const seen: string[] = [];
      const logs: { event: string; fields: Record<string, unknown> }[] = [];
      const mkUc = (defaultTtlDays?: number) =>
        new RememberNote({
          pusher: fake, catalog: fake, inbox: fake, now: () => 0,
          limits: { ...DEFAULT_NOTES_LIMITS, ...(defaultTtlDays !== undefined && { defaultTtlDays }) },
          metrics: { ...noopNotesMetrics, ttlApplied: (s) => void seen.push(s) },
          logger: { warn: () => undefined, info: (event, fields) => void logs.push({ event, fields }) },
        });
      const input = { tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key: "k", payload };
      expect(await mkUc().execute({ ...input, ttlDays: 2 })).toMatchObject({ ok: true, value: { expiresAt: new Date(2 * DAY).toISOString() } });
      expect(await mkUc(30).execute(input)).toMatchObject({ ok: true, value: { expiresAt: new Date(30 * DAY).toISOString() } });
      const none = await mkUc().execute(input);
      expect(none.ok && none.value).not.toHaveProperty("expiresAt");
      expect(seen).toEqual(["explicit", "default", "none"]);
      expect(logs.map((l) => l.fields.expires_at)).toEqual([new Date(2 * DAY).toISOString(), new Date(30 * DAY).toISOString(), undefined]);
    });
    it.each([0, -1, 1.5, 3651, Number.NaN])("rejects ttlDays %s without a push", async (ttlDays) => {
      const { fake, run } = setup();
      const r = await run({ ttlDays });
      expect(r.ok ? "ok" : r.error).toMatchObject({ kind: "validation", field: "ttlDays" });
      expect(fake.pushed).toHaveLength(0);
    });
  });

  describe("runtime and catalog failures (rule 12)", () => {
    it("a runtime failure is a retryable unavailable and an identical retry converges", async () => {
      const { fake, run, logs } = setup();
      fake.failPush = true;
      expect(await run()).toEqual({ ok: false, error: { kind: "unavailable", retryAfterS: 30, retryable: true } });
      expect(logs).toContain("warn:agent_notes.push_failed");
      fake.failPush = false;
      expect((await run()).ok).toBe(true);
      expect(fake.pushed).toHaveLength(1);
    });
    it("a catalog failure is unavailable, not a thrown error, and nothing is pushed", async () => {
      const { fake, run } = setup();
      fake.failCatalog = true;
      expect(errKind(await run())).toBe("unavailable");
      expect(fake.pushed).toHaveLength(0);
    });
  });

  describe("caps (R19, R19a, R19b)", () => {
    it("rejects a new key at and above the per-author cap, with forget candidates oldest first", async () => {
      const below = setup({ limits: { authorCap: 6 } });
      below.fake.seedMany(TENANT, ME, 5);
      expect((await below.run()).ok).toBe(true); // 5 < 6
      const fresh = setup({ limits: { authorCap: 6 } });
      fresh.fake.seedMany(TENANT, ME, 6);
      const r = await fresh.run();
      expect(r).toMatchObject({ ok: false, error: { kind: "limit_reached", code: "author_limit_reached", forgetCandidates: ["k0000", "k0001", "k0002", "k0003", "k0004"] } });
      expect(fresh.fake.pushed).toHaveLength(0);
    });
    it("counts the author's own pending upserts toward the per-author cap, not other authors' (R19a)", async () => {
      const own = setup({ limits: { authorCap: 3 } });
      for (const k of ["k1", "k2", "k3"]) own.fake.pendingIds.add(`${ME}/${k}`);
      expect(await own.run({ key: "k4" })).toMatchObject({ ok: false, error: { kind: "limit_reached", code: "author_limit_reached" } });
      const others = setup({ limits: { authorCap: 3 } });
      for (const k of ["k1", "k2", "k3"]) others.fake.pendingIds.add(`${OTHER}/${k}`);
      expect((await others.run({ key: "k4" })).ok).toBe(true);
    });
    it("rejects a new key at the per-tenant cap counting other authors and pending upserts", async () => {
      const a = setup({ limits: { tenantCap: 10 } });
      a.fake.seedMany(TENANT, OTHER, 9);
      expect((await a.run()).ok).toBe(true);
      const b = setup({ limits: { tenantCap: 10 } });
      b.fake.seedMany(TENANT, OTHER, 8);
      b.fake.pending.set(TENANT, 2); // 8 indexed + 2 pending = at the cap
      expect(await b.run()).toMatchObject({ ok: false, error: { kind: "limit_reached", code: "note_limit_reached" } });
    });
    it("lets an existing key update at the cap, indexed or still pending", async () => {
      const a = setup({ limits: { authorCap: 3, tenantCap: 3 } });
      a.fake.seedMany(TENANT, ME, 3);
      a.fake.seed(TENANT, `${ME}/payments/retry`);
      expect((await a.run()).ok).toBe(true);
      const b = setup({ limits: { authorCap: 3, tenantCap: 3 } });
      b.fake.seedMany(TENANT, ME, 3);
      b.fake.pendingIds.add(`${ME}/payments/retry`);
      expect((await b.run()).ok).toBe(true);
    });
    it("caches counts for at most the TTL: stale inside it, fresh after", async () => {
      const { fake, run, clock } = setup({ limits: { authorCap: 2 } });
      fake.seedMany(TENANT, ME, 1);
      expect((await run({ key: "n1" })).ok).toBe(true);
      fake.seedMany(TENANT, ME, 2); // now at the cap, but the cached count says 1
      clock.t = 4_999;
      expect((await run({ key: "n2" })).ok).toBe(true);
      clock.t = 5_000;
      expect(errKind(await run({ key: "n3" }))).toBe("limit_reached");
    });
    it("429s on a full inbox backlog, at and above the limit, even for an existing key", async () => {
      const { fake, run } = setup({ limits: { inboxMax: 1000 } });
      fake.pending.set(TENANT, 999);
      expect((await run()).ok).toBe(true);
      fake.pending.set(TENANT, 1000);
      expect(await run()).toEqual({ ok: false, error: { kind: "inbox_backlog", retryAfterS: 30 } });
      fake.seed(TENANT, `${ME}/payments/retry`);
      expect(errKind(await run())).toBe("inbox_backlog");
      expect(fake.pushed).toHaveLength(1);
    });
    it("logs a warning on every cap rejection", async () => {
      const { fake, run, logs } = setup({ limits: { authorCap: 1 } });
      fake.seedMany(TENANT, ME, 1);
      await run();
      expect(logs).toContain("warn:agent_notes.limit_reached");
    });
  });

  describe("disputes (R26)", () => {
    const ref = `${OTHER}/payments/old`;
    it("writes an ordinary note naming an existing teammate note, and never changes the disputed note", async () => {
      const { fake, run } = setup();
      fake.seed(TENANT, ref);
      expect((await run({ payload: { ...payload, disputes: [ref] } })).ok).toBe(true);
      expect(fake.pushed).toHaveLength(1);
      const event = fake.pushed[0]!.event;
      expect(event.sourceId).toBe(`${ME}/payments/retry`);
      expect(event.type === "upsert" && event.content).toContain(`Disputes: agent-notes:${ref}`);
      expect(fake.pushed.some((p) => p.event.sourceId === ref)).toBe(false);
    });
    it("a missing disputed note is disputed_not_found and nothing is pushed", async () => {
      const { fake, run } = setup();
      expect(await run({ payload: { ...payload, disputes: [ref] } })).toEqual({ ok: false, error: { kind: "disputed_not_found", field: "disputes", ref } });
      expect(fake.pushed).toHaveLength(0);
    });
    it("rejects disputing your own namespace", async () => {
      const { run } = setup();
      expect(await run({ payload: { ...payload, disputes: [`${ME}/x`] } })).toMatchObject({ ok: false, error: { kind: "validation", field: "disputes" } });
    });
    it("a dispute counts against the disputer's caps like any note", async () => {
      const { fake, run } = setup({ limits: { authorCap: 1 } });
      fake.seed(TENANT, ref);
      fake.seedMany(TENANT, ME, 1);
      expect(errKind(await run({ payload: { ...payload, disputes: [ref] } }))).toBe("limit_reached");
    });
  });
});

describe("RememberNote visibility and owner (shared-memory Phase 1)", () => {
  const upsert = (fake: FakeNotes, i = 0) => {
    const e = fake.pushed[i]!.event;
    if (e.type !== "upsert") throw new Error("not an upsert");
    return e;
  };

  it("pushes private by default, and says so in the result", async () => {
    const { fake, run } = setup();
    expect(await run()).toEqual({ ok: true, value: { status: "accepted", key: "payments/retry", visibility: "private", replaced: false } });
    expect(upsert(fake)).toMatchObject({ visibility: "private", ownerSubject: `user:${ME}` });
  });

  it("a rewrite keeps the stored visibility: never publishes a private note, never hides an org one", async () => {
    for (const stored of ["private", "org"] as const) {
      const { fake, run } = setup();
      fake.seed(TENANT, `${ME}/payments/retry`, "t", "2026-01-01T00:00:00Z", stored);
      expect(await run()).toMatchObject({ ok: true, value: { visibility: stored } });
      expect(upsert(fake)).toMatchObject({ visibility: stored });
    }
  });

  it("the owner is always the authenticated caller; a payload visibility or owner key is unknown_field and nothing is pushed", async () => {
    const { fake, run } = setup();
    await run({ authorUuid: OTHER });
    expect(upsert(fake).ownerSubject).toBe(`user:${OTHER}`);
    for (const f of ["visibility", "owner", "owner_subject", "ownerSubject", "shared"]) {
      expect(await run({ payload: { ...payload, [f]: f === "visibility" ? "org" : `user:${OTHER}` } })).toEqual({ ok: false, error: { kind: "unknown_field", field: f } });
    }
    expect(fake.pushed).toHaveLength(1);
  });

  it("disputing a teammate's PRIVATE note gives the same disputed_not_found as an absent ref (no existence oracle)", async () => {
    const { fake, run } = setup();
    fake.seed(TENANT, `${OTHER}/secret`, "t", "2026-01-01T00:00:00Z", "private");
    fake.seed(TENANT, `${OTHER}/shared`, "t", "2026-01-01T00:00:00Z", "org");
    const dispute = (ref: string) => run({ payload: { ...payload, disputes: [ref] } });
    const priv = await dispute(`${OTHER}/secret`);
    const absent = await dispute(`${OTHER}/never-existed`);
    expect(priv).toEqual({ ok: false, error: { kind: "disputed_not_found", field: "disputes", ref: `${OTHER}/secret` } });
    expect(JSON.stringify(priv).replace(`${OTHER}/secret`, "REF")).toBe(JSON.stringify(absent).replace(`${OTHER}/never-existed`, "REF"));
    expect((await dispute(`${OTHER}/shared`)).ok).toBe(true);
  });

  it("the tenant cap counts every note, private included (writer-side count)", async () => {
    const { fake, run } = setup({ limits: { tenantCap: 3 } });
    fake.seedMany(TENANT, OTHER, 3, "private");
    expect(await run()).toMatchObject({ ok: false, error: { kind: "limit_reached", code: "note_limit_reached" } });
  });

  it("replaced is true for an indexed key and for a key whose upsert is still pending, false for a new key", async () => {
    const { fake, run } = setup();
    expect(await run()).toMatchObject({ value: { replaced: false } });
    fake.seed(TENANT, `${ME}/payments/retry`);
    expect(await run()).toMatchObject({ value: { replaced: true } });
    const pending = setup();
    pending.fake.pendingIds.add(`${ME}/payments/retry`);
    expect(await pending.run()).toMatchObject({ value: { replaced: true } });
  });

  it("visibility resolution matrix: [stored, input] -> pushed visibility and whether it stamps a share", async () => {
    const cases: ["private" | "org" | null, "private" | "org" | undefined, "private" | "org", boolean][] = [
      [null, undefined, "private", false],
      [null, "org", "org", false], // a new note written straight to org is not a share transition
      ["private", undefined, "private", false],
      ["private", "org", "org", true], // explicit org on a private note is a share: stamped
      ["org", undefined, "org", false],
      ["org", "private", "private", false],
    ];
    for (const [stored, input, want, stamped] of cases) {
      const { fake, run } = setup();
      if (stored) fake.seed(TENANT, `${ME}/payments/retry`, "t", "2026-01-01T00:00:00Z", stored);
      const r = await run(input ? { visibility: input } : {});
      expect(r, JSON.stringify([stored, input])).toMatchObject({ ok: true, value: { visibility: want } });
      const e = fake.pushed[0]!.event;
      expect(e).toMatchObject({ visibility: want, ownerSubject: `user:${ME}` });
      expect("sharedBy" in e && e.sharedBy === `user:${ME}` && typeof (e as { sharedAt?: string }).sharedAt === "string").toBe(stamped);
    }
  });

  it("a share through remember counts one applied share transition", async () => {
    const calls: unknown[][] = [];
    const fake = new FakeNotes();
    fake.seed(TENANT, `${ME}/payments/retry`, "t", "2026-01-01T00:00:00Z", "private");
    const uc = new RememberNote({ pusher: fake, catalog: fake, inbox: fake, metrics: { ...noopNotesMetrics, shared: (...a) => void calls.push(a) } });
    await uc.execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key: "payments/retry", payload, visibility: "org" });
    expect(calls).toEqual([["share", "applied"]]);
  });
});


describe("RememberNote tenant default ttl", () => {
  const expiry = async (o: Parameters<typeof setup>[0], over: Partial<RememberInput> = {}) => {
    const { fake, run } = setup(o);
    const r = await run(over);
    const ev = fake.pushed.at(-1)?.event;
    return { r, expiresAt: ev?.type === "upsert" ? ev.expiresAt : undefined };
  };
  const DAY = 86_400_000;
  const iso = (d: number) => new Date(d * DAY).toISOString();
  it("tenant setting beats the env default", async () => {
    expect((await expiry({ limits: { defaultTtlDays: 30 }, tenantSettings: { defaultTtlDays: async () => 7, captureAllowed: async () => true } })).expiresAt).toBe(iso(7));
  });
  it("explicit ttlDays beats the tenant setting", async () => {
    expect((await expiry({ tenantSettings: { defaultTtlDays: async () => 7, captureAllowed: async () => true } }, { ttlDays: 2 })).expiresAt).toBe(iso(2));
  });
  it("no tenant setting uses the env default, and none at all means no expiry", async () => {
    expect((await expiry({ limits: { defaultTtlDays: 30 }, tenantSettings: { defaultTtlDays: async () => undefined, captureAllowed: async () => true } })).expiresAt).toBe(iso(30));
    expect((await expiry({})).expiresAt).toBeUndefined();
  });
  it("a failing resolver falls back to the env default and the write succeeds", async () => {
    const { r, expiresAt } = await expiry({ limits: { defaultTtlDays: 30 }, tenantSettings: { defaultTtlDays: async () => { throw new Error("db down"); }, captureAllowed: async () => true } });
    expect(r.ok).toBe(true);
    expect(expiresAt).toBe(iso(30));
  });
  it("counts a fail-closed TTL fallback by reason and logs it", async () => {
    for (const [defaultTtlDays, reason, log] of [
      [async () => { throw new Error("db down"); }, "error", "warn:agent_notes.tenant_ttl_failed"],
      [async () => 99999, "out_of_range", "warn:agent_notes.tenant_ttl_out_of_range"],
      [async () => 1.5, "out_of_range", "warn:agent_notes.tenant_ttl_out_of_range"],
    ] as const) {
      const fell: string[] = [];
      const fake = new FakeNotes();
      const logs: string[] = [];
      const uc = new RememberNote({ pusher: fake, catalog: fake, inbox: fake, limits: { ...DEFAULT_NOTES_LIMITS }, tenantSettings: { defaultTtlDays, captureAllowed: async () => true }, now: () => 0, logger: { warn: (e) => logs.push(`warn:${e}`), info: () => undefined }, metrics: { ...noopNotesMetrics, ttlFallback: (r) => void fell.push(r) } });
      expect((await uc.execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key: "payments/retry", payload })).ok).toBe(true);
      expect(fell).toEqual([reason]);
      expect(logs).toContain(log);
    }
  });
  it("tenant B is unaffected by tenant A's setting", async () => {
    const tenantSettings = { defaultTtlDays: async (t: string) => (t === TENANT ? 7 : undefined), captureAllowed: async () => true };
    const { fake, run } = setup({ tenantSettings });
    await run();
    await run({ tenantId: "tenant-b", key: "payments/other" });
    const exp = (i: number) => { const e = fake.pushed[i]!.event; return e.type === "upsert" ? e.expiresAt : "x"; };
    expect(exp(0)).toBe(iso(7));
    expect(exp(1)).toBeUndefined();
  });

  describe("capture kill switch (plan-memory-auto-capture Phase 3)", () => {
    const settings = (allowed: boolean | "throws"): TenantNoteSettings => ({
      defaultTtlDays: async () => undefined,
      captureAllowed: async (t) => {
        if (allowed === "throws") throw new Error("db down");
        return t === TENANT ? allowed : true;
      },
    });
    const withMetrics = (tenantSettings: TenantNoteSettings | undefined) => {
      const counts = { captureAccepted: 0, rejected: [] as string[] };
      const fake = new FakeNotes();
      const uc = new RememberNote({ pusher: fake, catalog: fake, inbox: fake, limits: { ...DEFAULT_NOTES_LIMITS }, ...(tenantSettings && { tenantSettings }), now: () => 0, metrics: { ...noopNotesMetrics, captureAccepted: () => void counts.captureAccepted++, rejected: (r) => void counts.rejected.push(r) } });
      const run = (over: Partial<RememberInput>) => uc.execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key: "capture/retry-policy-3fa85f64", payload, ...over });
      return { fake, counts, run };
    };

    it("refuses a capture/ key when the tenant switched capture off, writing nothing", async () => {
      const { fake, run } = withMetrics(settings(false));
      expect(errKind(await run({}))).toBe("capture_disabled");
      expect(fake.pushed ?? []).toHaveLength(0);
    });

    it("fails closed when the setting cannot be read, and says so apart from an admin switch-off", async () => {
      const logs: string[] = [];
      let failures = 0;
      const fake = new FakeNotes();
      const uc = new RememberNote({ pusher: fake, catalog: fake, inbox: fake, limits: { ...DEFAULT_NOTES_LIMITS }, tenantSettings: settings("throws"), now: () => 0, logger: { warn: (e, f) => logs.push(`${e}:${JSON.stringify(f)}`), info: () => undefined }, metrics: { ...noopNotesMetrics, captureSettingFailed: () => void failures++ } });
      expect(errKind(await uc.execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key: "capture/retry-policy-3fa85f64", payload }))).toBe("capture_disabled");
      expect(failures).toBe(1);
      expect(logs).toContain(`agent_notes.capture_setting_unreadable:${JSON.stringify({ tenantId: TENANT, errorClass: "capture_setting_failed" })}`);
      let off = 0;
      const offUc = new RememberNote({ pusher: fake, catalog: fake, inbox: fake, limits: { ...DEFAULT_NOTES_LIMITS }, tenantSettings: settings(false), now: () => 0, metrics: { ...noopNotesMetrics, captureSettingFailed: () => void off++ } });
      await offUc.execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key: "capture/retry-policy-3fa85f64", payload });
      expect(off).toBe(0);
    });

    it("never touches ordinary keys, even with capture off or the store failing", async () => {
      for (const s of [settings(false), settings("throws")]) expect(errKind(await withMetrics(s).run({ key: "payments/retry" }))).toBe("ok");
      expect(errKind(await withMetrics(settings(false)).run({ key: "mycapture/x" }))).toBe("ok");
    });

    it("allows capture when on, and when no settings store is wired", async () => {
      expect(errKind(await withMetrics(settings(true)).run({}))).toBe("ok");
      expect(errKind(await withMetrics(undefined).run({}))).toBe("ok");
    });

    it("counts accepted capture notes only: not refusals, not ordinary notes", async () => {
      const on = withMetrics(settings(true));
      await on.run({});
      await on.run({ key: "payments/retry" });
      expect(on.counts.captureAccepted).toBe(1);
      const off = withMetrics(settings(false));
      await off.run({});
      expect(off.counts.captureAccepted).toBe(0);
    });

    it("tenant B is unaffected by tenant A switching capture off", async () => {
      const { run } = withMetrics(settings(false));
      expect(errKind(await run({ tenantId: "00000000-0000-4000-8000-0000000000bb" }))).toBe("ok");
    });
  });
});
