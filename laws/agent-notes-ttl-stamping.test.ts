// lexlegis law (plan-agent-memory.md Phase 3, LL3-4 TTL stamping; HL3-9 share cannot extend life): over generated histories of
// remember (explicit ttl, tenant ttl (beats env default; a failing resolver falls back), default ttl, none, invalid), drain, share and unshare against the real RememberNote/ShareNote:
//  - expiresAt on the pushed upsert equals clock.now + ttlDays when a ttl is given (explicit over default), else the default's, else absent;
//  - an invalid ttl (0, negative, fractional, above MAX_TTL_DAYS) is rejected and pushes nothing;
//  - expiry is metadata only: the note title and body never contain the expiry instant;
//  - a rewrite WITHOUT a ttl and no default pushes no expiresAt and the store keeps the stored expiry (the model keeps it too);
//  - share and unshare re-push the STORED expiry unchanged, so a share can never extend (or add) a note's life.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { DAY_MS, DEFAULT_NOTES_LIMITS, MAX_TTL_DAYS } from "../packages/agent-notes/src/app/config.ts";
import { RememberNote } from "../packages/agent-notes/src/app/remember-note.ts";
import { ShareNote } from "../packages/agent-notes/src/app/share-note.ts";
import type { NoteSyncEvent } from "../packages/agent-notes/src/domain/ports.ts";
import { AUTHORS, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const ME = AUTHORS[0]!;
const INVALID = [0, -1, 1.5, MAX_TTL_DAYS + 1, Number.NaN];
const live = { explicit: 0, byDefault: 0, none: 0, invalid: 0, shared: 0 };

class TtlStampingLaw extends Law {
  problems: string[] = [];
  w = new NotesWorld();
  clock = 1_700_000_000_000;
  /** Model: the expiry each key's stored note should carry. */
  model = new Map<string, string | undefined>();
  events: NoteSyncEvent[] = [];
  defaultTtl: number | undefined;
  tenantTtl: number | undefined;
  tenantFails = false;

  given() {
    this.problems = [];
    this.w = new NotesWorld();
    this.clock = 1_700_000_000_000;
    this.model = new Map();
    this.events = [];
    this.defaultTtl = undefined;
    const orig = this.w.push.bind(this.w);
    this.w.push = async (t, e) => (this.events.push(e), orig(t, e));
  }

  private deps() {
    const tenantSettings = { defaultTtlDays: async () => { if (this.tenantFails) throw new Error("resolver down"); return this.tenantTtl; } };
    return { tenantSettings, pusher: this.w, catalog: this.w, inbox: this.w, privateEnabled: true, now: () => this.clock, ...(this.defaultTtl !== undefined && { limits: { ...DEFAULT_NOTES_LIMITS, defaultTtlDays: this.defaultTtl } }) };
  }
  private drainAll() {
    for (const [id] of [...this.w.pending]) this.w.drain(id);
  }

  actions() {
    return [
      action("set_default", { d: Gen.choice<number | undefined>([undefined, 1, 30, 365]) }, async ({ d }) => { this.defaultTtl = d; }),
      action("set_tenant", { d: Gen.choice<number | undefined>([undefined, 2, 14]), fails: Gen.choice([false, false, true]) }, async ({ d, fails }) => { this.tenantTtl = d; this.tenantFails = fails; }),
      action("tick", { ms: Gen.int(1, 3 * DAY_MS) }, async ({ ms }) => { this.clock += ms; }),
      action("remember", { k: Gen.int(0, 2), ttl: Gen.choice<number | undefined>([undefined, 1, 7, 90, MAX_TTL_DAYS]) }, async ({ k, ttl }) => {
        const key = `k${k}`;
        const before = this.events.length;
        const r = await new RememberNote(this.deps() as never).execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key, payload: { title: `T${k}`, body: "body text" }, ...(ttl !== undefined && { ttlDays: ttl }) });
        const eff = ttl ?? (this.tenantFails ? undefined : this.tenantTtl) ?? this.defaultTtl;
        live[ttl !== undefined ? "explicit" : eff !== undefined ? "byDefault" : "none"]++;
        if (!r.ok) { this.problems.push(`remember ${key} ttl=${String(ttl)} rejected: ${r.error.kind}`); return; }
        const ev = this.events.slice(before).find((e) => e.type === "upsert") as Extract<NoteSyncEvent, { type: "upsert" }> | undefined;
        if (!ev) { this.problems.push("remember pushed no upsert"); return; }
        const want = eff === undefined ? undefined : new Date(this.clock + eff * DAY_MS).toISOString();
        if (ev.expiresAt !== want) this.problems.push(`remember ttl=${String(ttl)} default=${String(this.defaultTtl)}: expiresAt ${String(ev.expiresAt)} != ${String(want)}`);
        if (want !== undefined) this.model.set(key, want);
        else if (!this.model.has(key)) this.model.set(key, undefined);
        if (want !== undefined && (ev.content.includes(want) || ev.title.includes(want) || /expire/i.test(ev.content.split("\n\n---\n\n").at(-1) ?? "") && ev.content.includes(want.slice(0, 10)))) this.problems.push("expiry instant leaked into the note text");
      }),
      action("invalid_ttl", { i: Gen.int(0, INVALID.length - 1) }, async ({ i }) => {
        const before = this.events.length;
        const r = await new RememberNote(this.deps() as never).execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key: "bad", payload: { title: "t", body: "b" }, ttlDays: INVALID[i]! });
        live.invalid++;
        if (r.ok || this.events.length !== before) this.problems.push(`invalid ttl ${INVALID[i]} accepted or pushed`);
      }),
      action("drain", {}, async () => this.drainAll()),
      action("share", { k: Gen.int(0, 2), target: Gen.choice<"org" | "private">(["org", "private"]) }, async ({ k, target }) => {
        this.drainAll();
        const key = `k${k}`;
        const before = this.events.length;
        const r = await new ShareNote(this.deps() as never).execute({ tenantId: TENANT, authorUuid: ME, key, target });
        if (!r.ok || r.value.status === "noop") return;
        live.shared++;
        const ev = this.events.slice(before).find((e) => e.type === "upsert") as Extract<NoteSyncEvent, { type: "upsert" }> | undefined;
        const stored = this.model.get(key);
        if (ev && ev.expiresAt !== stored) this.problems.push(`${target} of ${key} pushed expiresAt ${String(ev.expiresAt)}, stored ${String(stored)}`);
      }),
    ];
  }

  check(c: C) {
    this.drainAll();
    for (const [k, want] of this.model) {
      const d = this.w.docs.get(`${ME}/${k}`);
      if (d && d.expiresAt !== want) this.problems.push(`${k} stored expiry ${String(d.expiresAt)} != model ${String(want)}`);
    }
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

lawTest(() => new TtlStampingLaw());
afterAll(() => {
  if (live.explicit + live.byDefault + live.none > 0) for (const k of ["explicit", "byDefault", "none", "invalid", "shared"] as const) expect(live[k], `${k} arm never ran`).toBeGreaterThan(0);
});
