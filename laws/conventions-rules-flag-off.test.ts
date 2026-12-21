// Sourced-rules FLAG-OFF law (docs/plans/plan-conventions-sourced-rules.md R24; always runs: no database). With CONVENTIONS_RULES_ENABLED off the product
// path must be the pre-feature path. Two REAL chains (BuildDeterministicEvidence -> RunConventions -> PublishProfile, plus ReconcileProfiles and PurgeProfiles)
// run over the same generated repository content, which is full of rule sources (contributor docs, ADRs, agent files, CI, gate configs):
//   P: the pre-feature wiring (no rules key anywhere);
//   F: the wiring composeConventions builds with the flag off (`rules: { enabled: false }`, `rulesEnabled: false`, no syncRules, no publish rules, no
//      republish; the rule store exists ONLY on PurgeProfiles, the one consumer built unconditionally, and is a spy).
// Whatever the file edits, ticks, manual runs, reconciles and purges:
//   1. SAME PROFILE: the published document, its sensitivity and every run outcome of F equal P's, and no document carries a "Stated rules" section;
//   2. SAME READS: F reads exactly the files P reads (no read-set widening) and its evidence bundle carries no rule field;
//   3. NO RULE TABLE ACCESS: the spy store is touched only by a purge (retention), never by generation, publish or reconcile.
import { createHash } from "node:crypto";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { BuildDeterministicEvidence } from "../packages/conventions/src/app/build-deterministic-evidence.ts";
import { PublishProfile } from "../packages/conventions/src/app/publish-profile.ts";
import { PurgeProfiles } from "../packages/conventions/src/app/purge-profiles.ts";
import { ReconcileProfiles } from "../packages/conventions/src/app/reconcile-profiles.ts";
import { RunConventions } from "../packages/conventions/src/app/run-conventions.ts";
import type { ConventionRuleStore } from "../packages/conventions/src/domain/ports.ts";
import { PROFILE_SOURCE, profileSourceId } from "../packages/conventions/src/domain/profile-identity.ts";
import { FakeIngest, InMemoryRunStore, RecordingLog } from "../packages/conventions/src/testing/in-memory.ts";

const TENANT = "t-flag-off";
const REPO = "acme/app";
const BRANCH = "main";
const ID = profileSourceId(REPO, BRANCH);
const DAY = 86_400_000;
const rule = (i: number): string => `Never import adapters number${i} from the domain layer please.`;

const SOURCES: { path: string; language: string; content: string }[] = [
  { path: "package.json", language: "json", content: `{\n  "scripts": {\n    "lint:boundary": "depcruise --config x packages",\n    "typecheck": "tsc -b"\n  }\n}` },
  { path: "CONTRIBUTING.md", language: "markdown", content: `# Rules\n\n- ${rule(0)}\n- ${rule(1)}\n` },
  { path: "README.md", language: "markdown", content: `# App\n\n${rule(1)}\n` },
  { path: "AGENTS.md", language: "markdown", content: `# Agents\n\n- ${rule(2)}\n` },
  { path: "docs/adr/0002-a.md", language: "markdown", content: `# 2. A\n\nStatus: Accepted\n\n## Decision\n\n${rule(3)}\n` },
  { path: ".github/workflows/ci.yml", language: "yaml", content: "on: [push]\njobs:\n  t:\n    steps:\n      - run: pnpm run lint:boundary\n      - run: pnpm run typecheck\n" },
  { path: "tsconfig.json", language: "json", content: '{\n "compilerOptions": { "strict": true }\n}' },
  { path: ".dependency-cruiser.cjs", language: "javascript", content: "module.exports = { forbidden: [\n { comment: 'Domain code must never import adapters.', severity: 'error' },\n] };" },
  { path: "docs/rules/a.md", language: "markdown", content: `# Rules\n\n- ${rule(4)}\n- ${rule(5)}\n` },
  { path: "src/a.ts", language: "typescript", content: "export const a = 1;\n" },
  { path: "src/b.ts", language: "typescript", content: 'import { a } from "./a";\nexport const b = a;\n' },
];

const FILLER = Array.from({ length: 20 }, (_, i) => ({ path: `src/filler${i}.ts`, language: "typescript", content: `export const f${i} = ${i};\n` }));

type Spy = ConventionRuleStore & { calls: number };
function spyStore(): Spy {
  const spy = { calls: 0 } as Spy;
  return new Proxy(spy, { get: (t, k) => (k === "calls" ? t.calls : () => { t.calls++; return Promise.reject(new Error(`spy: convention_rule accessed (${String(k)})`)); }) });
}
// A rule-table access through the one legitimate flag-off consumer (retention) is a deleteProfile that resolves; everything else throws.
function purgeSpy(): Spy {
  const spy = { calls: 0 } as Spy;
  return new Proxy(spy, { get: (t, k) => (k === "calls" ? t.calls : k === "deleteProfile" ? async () => 0 : () => { t.calls++; return Promise.reject(new Error(`spy: convention_rule accessed (${String(k)})`)); }) });
}

class Chain {
  ingest = new FakeIngest();
  runs = new InMemoryRunStore();
  log = new RecordingLog();
  reads: string[] = [];
  bundleKeys = new Set<string>();
  outcomes: string[] = [];
  readonly runner: RunConventions;
  readonly reconcile: ReconcileProfiles;
  readonly purge: PurgeProfiles;
  spy: Spy = spyStore();

  constructor(private readonly law: ConventionsRulesFlagOffLaw, flagOffWiring: boolean) {
    const reader = {
      listContainers: async () => [{ repo: REPO, branch: BRANCH }],
      readMetadata: async () => ({
        files: law.files().map((s, i) => ({ sourceID: `id${i}`, path: s.path, language: s.language, sizeBytes: s.content.length, contentHash: createHash("sha1").update(s.content).digest("hex") })),
        includedFileCount: law.files().length,
        truncated: false,
        contextDefaults: { sensitivity: "internal", scopes: ["team"], trustTier: 2 },
      }),
      readContentBatch: async (_s: unknown, ids: readonly string[]) => {
        const f = law.files();
        for (const id of ids) this.reads.push(f[Number(id.slice(2))]!.path);
        return { files: ids.map((id) => ({ sourceID: id, content: f[Number(id.slice(2))]!.content })), omittedSourceIDs: [] };
      },
    } as never;
    const now = () => new Date(law.clock);
    const stage = new BuildDeterministicEvidence({
      reader,
      parser: { parseFiles: async (files: { sourceID: string }[]) => ({ parsed: files.map((f) => ({ sourceID: f.sourceID, analysis: { units: [], imports: [] } })), failed: [] }) } as never,
      resolvers: [],
      log: this.log,
      ...(flagOffWiring ? { rules: { enabled: false, includeExperimental: true } } : {}),
    });
    const publish = new PublishProfile({ ingest: this.ingest, reader, store: this.runs, log: this.log, now });
    this.runner = new RunConventions({
      evidence: { execute: async (scope) => { const b = await stage.execute(scope); for (const k of Object.keys(b)) this.bundleKeys.add(k); return b; } },
      publish,
      reader,
      store: this.runs,
      log: this.log,
      now,
      enabled: true,
      tenantIds: [TENANT],
      heartbeatTimer: () => ({ cancel: () => {} }),
      ...(flagOffWiring ? { rulesEnabled: false } : {}),
    });
    this.reconcile = new ReconcileProfiles({ ingest: this.ingest, reader, store: this.runs, tenants: { listCreatedBefore: async () => [{ id: TENANT }] } as never, log: this.log, now });
    this.spy = flagOffWiring ? purgeSpy() : spyStore();
    this.purge = new PurgeProfiles({ ingest: this.ingest, store: this.runs, tenants: { listCreatedBefore: async () => [{ id: TENANT }] } as never, log: this.log, now, ...(flagOffWiring ? { rules: this.spy } : {}) });
  }

  doc() {
    const d = this.ingest.get(TENANT, PROFILE_SOURCE, ID);
    return d ? { content: d.content, sensitivity: d.contextDefaults.sensitivity } : null;
  }
}

class ConventionsRulesFlagOffLaw extends Law {
  clock = 0;
  mask = 0;
  p!: Chain;
  f!: Chain;
  problems: string[] = [];

  /** Bumped by an in-place edit of CONTRIBUTING.md alone (a rule source below the change-share threshold): the hashes change without the file set changing. */
  edit = 0;
  // 20 constant code files keep one edited rule source under the 5 percent change share, so only the rules-aware trigger could regenerate on it.
  files() { return [...SOURCES.filter((_, i) => (this.mask >> i) & 1).map((s) => (this.edit === 0 || s.path !== "CONTRIBUTING.md" ? s : { ...s, content: `${s.content}\nEdit ${this.edit}.\n` })), ...FILLER]; }

  override async beforeRun() {
    this.clock = Date.parse("2026-12-20T00:00:00Z");
    this.mask = 2 ** SOURCES.length - 1;
    this.edit = 0;
    this.problems = [];
    this.p = new Chain(this, false);
    this.f = new Chain(this, true);
  }
  given() {}
  override runs() { return 100; }
  override maxActions() { return 20; }

  private async both<T>(fn: (c: Chain) => Promise<T>, name: string): Promise<void> {
    const a = await fn(this.p);
    const b = await fn(this.f);
    if (JSON.stringify(a) !== JSON.stringify(b)) this.problems.push(`${name}: flag-off result ${JSON.stringify(b)} differs from the pre-feature result ${JSON.stringify(a)}`);
    this.compare(name);
  }

  private compare(when: string) {
    const a = this.p.doc();
    const b = this.f.doc();
    if (JSON.stringify(a) !== JSON.stringify(b)) this.problems.push(`${when}: the flag-off profile differs from the pre-feature profile`);
    if (b?.content.includes("Stated rules")) this.problems.push(`${when}: a flag-off document carries a rules section`);
    if (JSON.stringify(this.p.reads) !== JSON.stringify(this.f.reads)) this.problems.push(`${when}: flag-off reads [${this.f.reads}] differ from pre-feature reads [${this.p.reads}]`);
    if (this.f.bundleKeys.has("ruleCandidates") || this.f.bundleKeys.has("rulesHarvest")) this.problems.push(`${when}: a flag-off evidence bundle carries rule fields`);
    if (this.f.spy.calls > 0) this.problems.push(`${when}: convention_rule was accessed ${this.f.spy.calls} time(s)`);
    for (const e of this.f.log.events) if (/rules/.test(e.name)) this.problems.push(`${when}: flag-off logged ${e.name}`);
  }

  actions() {
    const outcome = async (c: Chain, manual: boolean) => (await c.runner.runContainer(TENANT, { repo: REPO, branch: BRANCH }, { manual })).outcome;
    return [
      action("editFiles", { mask: Gen.int(0, 2 ** SOURCES.length - 1) }, async ({ mask }) => { this.mask = mask; }),
      action("editInPlace", {}, async () => { this.edit++; }),
      // Settle a published baseline, let a day pass, edit ONE rule source in place, tick: only the rules-aware trigger (flag on) would regenerate here.
      action("quietRuleSourceEdit", {}, async () => {
        this.mask |= 2;
        await this.both((c) => outcome(c, true), "baseline run");
        this.clock += 2 * DAY;
        this.edit++;
        await this.both(async (c) => (await c.runner.runTenant(TENANT)).map((r) => r.outcome), "tick after a rule-source edit");
      }),
      action("advance", { days: Gen.int(0, 3) }, async ({ days }) => { this.clock += days * DAY; }),
      action("tick", {}, async () => this.both(async (c) => (await c.runner.runTenant(TENANT)).map((r) => r.outcome), "tick")),
      action("manualRun", {}, async () => this.both((c) => outcome(c, true), "manual run")),
      action("reconcile", {}, async () => this.both(async (c) => (await c.reconcile.execute()).length, "reconcile")),
      action("purge", {}, async () => {
        await this.both(async (c) => (await c.purge.execute({ tenantIds: [TENANT] })).map((r) => r.deleted), "purge");
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.join("; "));
  }
}

lawTest(() => new ConventionsRulesFlagOffLaw());
