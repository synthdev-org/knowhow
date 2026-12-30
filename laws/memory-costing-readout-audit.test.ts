// lexlegis laws (plan-agent-memory.md Phase 4, high level HL5, HL6, HL7), pure: the real accounts use cases over fake ports.
//  HL5/HL7 spend readout: spendUsd equals the oracle sum of ledger rows in the UTC period window for the observations call
//      sites only (indexing/search rows never blend in; no price table); the response carries a closed set of keys, only
//      numbers, booleans, null and the period/ISO strings, so no note title, body or owner can appear in it.
//  HL6 audit: exactly one audit line and one `updated` count per SUCCESSFUL change; none when rejected (forbidden, invalid,
//      ttl-with-expiry-off) or when the store throws; a rejected write never reaches the store.
import { GetMemoryCostingSpend } from "../packages/accounts/src/app/get-memory-costing-spend.ts";
import { UpdateMemoryCosting } from "../packages/accounts/src/app/update-memory-costing.ts";
import { DEFAULT_MEMORY_COSTING, type MemoryCostingPatch, type MemoryCostingView } from "../packages/indexing/src/index.ts";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-27T10:30:00Z");
const SITES = ["observations_grouping", "observations_belief", "layer2_propositions", "search_answer_synthesis", "conventions_naming"];
const PRIVATE = "PRIVATE-NOTE-TITLE-7f3a";
const ALLOWED_KEYS = ["period", "periodStart", "spendUsd", "unpriced", "inputTokens", "outputTokens", "callCount", "lastRunAt", "lastStopReason", "lastRunNotesProcessed", "reflect"].sort();

const view = (over: Partial<MemoryCostingView> = {}): MemoryCostingView => ({ ...DEFAULT_MEMORY_COSTING, isDefault: false, lastRunAt: null, lastStopReason: null, lastRunNotesProcessed: null, ...over });

class ReadoutLaw extends Law {
  problems: string[] = [];
  given() {
    this.problems = [];
  }
  actions() {
    return [
      action("read", { daily: Gen.bool(), role: Gen.bool(), r: Gen.int(0, 5), h: Gen.int(0, 24 * 70), s: Gen.int(0, 4), cost: Gen.int(0, 9), r2: Gen.int(0, 5), h2: Gen.int(0, 24 * 70), s2: Gen.int(0, 4), cost2: Gen.int(0, 9), nullCost: Gen.bool() }, async (a) => {
        const rows = [{ h: a.h, s: SITES[a.s]!, usd: a.cost }, { h: a.h2, s: SITES[a.s2]!, usd: a.cost2 }];
        const d = new Date(NOW);
        const start = a.daily ? Math.floor(NOW / 86_400_000) * 86_400_000 : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
        const inWin = rows.filter((r) => NOW - r.h * HOUR >= start);
        const want = inWin.filter((r) => r.s.startsWith("observations_")).reduce((s, r) => s + r.usd, 0);
        const uc = new GetMemoryCostingSpend({
          memoryCostingAdmin: { get: async () => view({ period: a.daily ? "daily" : "monthly" }) },
          now: () => new Date(NOW),
          usageSummary: {
            execute: async (_t, o) =>
              rows
                .filter((r) => NOW - r.h * HOUR >= Date.parse(o.from!) && NOW - r.h * HOUR <= Date.parse(o.to!))
                .map((r) => ({ groupKey: r.s, inputTokens: 1, outputTokens: 1, costUsd: r.usd, callCount: 1, errorCount: 0, noteTitle: PRIVATE })),
          },
        });
        const out = await uc.execute({ actingRole: a.role ? "admin" : "member", tenantId: "t" });
        if (Math.abs(out.spendUsd - want) > 1e-9) this.problems.push(`spend ${out.spendUsd} != ledger oracle ${want}`);
        if (JSON.stringify(Object.keys(out).sort()) !== JSON.stringify(ALLOWED_KEYS)) this.problems.push(`keys ${Object.keys(out)}`);
        if (JSON.stringify(out).includes(PRIVATE)) this.problems.push("a ledger row's extra text reached the readout");
        if (out.callCount !== inWin.filter((r) => r.s.startsWith("observations_")).length) this.problems.push("callCount mixed other call sites");
      }),
    ];
  }
  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

const PATCHES: unknown[] = [
  { observationsEnabled: true, perRunTokenCap: 100 }, // enabling needs a budget; this one stays valid and the cap is never cleared below
  { spendLimitMicroUsd: 5_000_000, period: "daily" },
  { spendLimitMicroUsd: null },
  { defaultTtlDays: 30 }, // rejected when expiry is off
  { defaultTtlDays: null },
  { spendLimitMicroUsd: 1.5 }, // invalid
  { nope: 1 }, // unknown
  {}, // empty
  { llmConcurrency: 0 },
  { alertPct: 50, clusterSizeCap: 10 },
];

class AuditLaw extends Law {
  row = view();
  storeWrites = 0;
  audits = 0;
  updated = 0;
  expectedSuccess = 0;
  problems: string[] = [];
  given() {
    this.row = view();
    this.storeWrites = 0;
    this.audits = 0;
    this.updated = 0;
    this.expectedSuccess = 0;
    this.problems = [];
  }
  actions() {
    return [
      action("write", { admin: Gen.bool(), p: Gen.int(0, PATCHES.length - 1), expiry: Gen.bool(), fails: Gen.bool() }, async ({ admin, p, expiry, fails }) => {
        const uc = new UpdateMemoryCosting({
          expiryEnabled: expiry,
          auditLog: () => void this.audits++,
          updated: () => void this.updated++,
          memoryCostingAdmin: {
            get: async () => this.row,
            set: async (_t, patch: MemoryCostingPatch) => {
              this.storeWrites++;
              if (fails) throw new Error("db down");
              this.row = { ...this.row, ...patch, isDefault: false };
              return this.row;
            },
          },
        });
        const patch = PATCHES[p] as MemoryCostingPatch;
        const wasValid = admin && !(("nope" in patch) || Object.keys(patch).length === 0 || p === 5 || p === 8 || (p === 3 && !expiry));
        const writesBefore = this.storeWrites;
        const auditsBefore = this.audits;
        let ok = true;
        try {
          await uc.execute({ actingRole: admin ? "admin" : "member", actingUserId: "u", tenantId: "t", patch });
        } catch {
          ok = false;
        }
        if (ok !== (wasValid && !fails)) this.problems.push(`patch ${p} admin=${admin} expiry=${expiry} fails=${fails}: ok=${ok}`);
        if (!wasValid && this.storeWrites !== writesBefore) this.problems.push("a rejected write reached the store");
        if (!ok && this.audits !== auditsBefore) this.problems.push("a failed change wrote an audit entry");
        if (ok) this.expectedSuccess++;
      }),
    ];
  }
  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
    c.verify(this.audits === this.expectedSuccess, `audit lines ${this.audits} != successful changes ${this.expectedSuccess}`);
    c.verify(this.updated === this.expectedSuccess, `updated counter ${this.updated} != successful changes ${this.expectedSuccess}`);
  }
}

lawTest(() => new ReadoutLaw());
lawTest(() => new AuditLaw());
