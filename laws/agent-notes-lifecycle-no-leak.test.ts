// lexlegis law (plan-agent-memory.md Phase 3, HL3-8 no body or private-content leak through lifecycle): the expiry sweep and
// forget-all (confirmed, unconfirmed, privateOnly) run against a world whose notes carry a SECRET title and body, with pushes
// that fail with an error message containing that secret. Everything they emit must be free of it:
//  - every log call (warn, info, debug) carries no title, no body and no error message text;
//  - every metric call carries only numbers and closed-enum-looking words (lowercase, underscores): never a tenant id, an
//    author id, a key or any note text;
//  - the results returned to the caller carry no note text either.
// The logs MAY name tenant, author and key (the audit trail); the law only forbids content.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { ExpireStaleNotes } from "../packages/agent-notes/src/app/expire-stale-notes.ts";
import { DEFAULT_NOTES_LIMITS } from "../packages/agent-notes/src/app/config.ts";
import { ForgetAllNotes } from "../packages/agent-notes/src/app/forget-all-notes.ts";
import { noopNotesMetrics, type NotesMetrics } from "../packages/agent-notes/src/domain/notes-metrics.ts";
import { AUTHORS, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const SECRET_TITLE = "SECRETTITLE-9f3a";
const SECRET_BODY = "SECRETBODY-71cc";
const SECRETS = [SECRET_TITLE, SECRET_BODY, "boom-message-leak"];
const NOW = "2030-01-01T00:00:00.000Z";
const live = { logs: 0, metrics: 0, failedPush: 0 };

class LifecycleNoLeakLaw extends Law {
  problems: string[] = [];
  w = new NotesWorld();
  logs: string[] = [];
  metricCalls: Array<{ name: string; args: unknown[] }> = [];
  failPush = false;

  given() {
    this.problems = [];
    this.w = new NotesWorld();
    this.logs = [];
    this.metricCalls = [];
    this.failPush = false;
    const orig = this.w.push.bind(this.w);
    this.w.push = async (t, e) => {
      if (this.failPush) { live.failedPush++; throw new Error(`boom-message-leak ${SECRET_BODY}`); }
      return orig(t, e);
    };
  }

  private deps() {
    const record = (level: string) => (event: string, fields: Record<string, unknown>) => { live.logs++; this.logs.push(`${level} ${event} ${JSON.stringify(fields)}`); };
    const metrics = new Proxy(noopNotesMetrics, { get: (target, name: string) => (...args: unknown[]) => { live.metrics++; this.metricCalls.push({ name, args }); return (target as never as Record<string, (...a: unknown[]) => void>)[name]?.(...args); } }) as NotesMetrics;
    return { pusher: this.w, catalog: this.w, inbox: this.w, pending: this.w, metrics, logger: { warn: record("warn"), info: record("info"), debug: record("debug") }, limits: DEFAULT_NOTES_LIMITS };
  }

  actions() {
    return [
      action("seed", { a: Gen.int(0, 2), vis: Gen.choice(["org", "private"] as const), expired: Gen.bool(), n: Gen.int(1, 4) }, async ({ a, vis, expired, n }) => {
        for (let i = 0; i < n; i++) {
          const id = `${AUTHORS[a]}/KEYSECRET-${this.w.seq}-${i}`;
          this.w.docs.set(id, { title: SECRET_TITLE, seq: ++this.w.seq, visibility: vis, content: `body ${SECRET_BODY}`, expiresAt: expired ? "2029-01-01T00:00:00.000Z" : "2031-01-01T00:00:00.000Z" });
        }
      }),
      action("fail", { f: Gen.bool() }, async ({ f }) => { this.failPush = f; }),
      action("sweep", { batch: Gen.int(1, 5) }, async ({ batch }) => {
        const r = await new ExpireStaleNotes(this.deps() as never).execute({ tenantId: TENANT, now: NOW, batch });
        this.scan("sweep result", JSON.stringify(r));
      }),
      action("forget_all", { a: Gen.int(0, 2), confirm: Gen.choice<unknown>([true, true, false, "true"]), privateOnly: Gen.bool() }, async ({ a, confirm, privateOnly }) => {
        const r = await new ForgetAllNotes(this.deps() as never).execute({ tenantId: TENANT, authorUuid: AUTHORS[a]!, confirm, ...(privateOnly && { privateOnly }) });
        this.scan("forget-all result", JSON.stringify(r));
      }),
    ];
  }

  private scan(what: string, text: string) {
    for (const s of SECRETS) if (text.includes(s)) this.problems.push(`${what} contains ${s}`);
  }

  check(c: C) {
    for (const l of this.logs) this.scan("log", l);
    for (const { name, args } of this.metricCalls) {
      for (const a of args) {
        const ok = typeof a === "number" || (typeof a === "string" && /^[a-z_]+$/.test(a)) || a === undefined;
        if (!ok) this.problems.push(`metric ${name} got a non-enum argument ${JSON.stringify(a)?.slice(0, 40)}`);
      }
    }
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

lawTest(() => new LifecycleNoLeakLaw());
afterAll(() => {
  if (live.logs + live.metrics > 0) for (const k of ["logs", "metrics", "failedPush"] as const) expect(live[k], `${k} arm never ran`).toBeGreaterThan(0);
});
