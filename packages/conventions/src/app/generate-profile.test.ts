import { describe, expect, it } from "vitest";

import { EMPTY_EVIDENCE, RecordingLog } from "../testing/in-memory.js";
import type { EvidenceBundle } from "./build-deterministic-evidence.js";
import { GenerateProfile } from "./generate-profile.js";

const T = "tenant-a";
const BUNDLE: EvidenceBundle = {
  ...EMPTY_EVIDENCE,
  frameworks: [...EMPTY_EVIDENCE.frameworks],
  measured: [{ id: "env:vars-read-by-one-package", label: "x", numerator: 129, denominator: 165, examples: [] }],
  packageGraph: { packages: 35, edges: 10, cycles: [] },
  idioms: [],
  contextDefaults: null,
  stats: { filesConsidered: 3, filesRead: 3, filesParsed: 3, filesFailed: 0, truncated: false, skipped: [], redactions: {} },
};

function setup(opts: { enabled?: boolean; tenantIds?: string[]; containers?: { repo: string; branch: string }[]; evidence?: (repo: string) => EvidenceBundle | Error } = {}) {
  const built: string[] = [];
  const log = new RecordingLog();
  const generate = new GenerateProfile({
    evidence: {
      async execute(scope) {
        built.push(scope.repo);
        const r = opts.evidence?.(scope.repo) ?? BUNDLE;
        if (r instanceof Error) throw r;
        return r;
      },
    },
    reader: { listContainers: async () => opts.containers ?? [{ repo: "acme/b", branch: "main" }, { repo: "acme/a", branch: "main" }] },
    log,
    enabled: opts.enabled ?? true,
    tenantIds: opts.tenantIds ?? [T],
  });
  return { generate, built, log };
}

describe("GenerateProfile (preview only)", () => {
  it("previews every container of the tenant in a stable order, building evidence per container, and writes nothing", async () => {
    const { generate, built } = setup();
    const results = await generate.execute({ tenantId: T });
    expect(results.map((r) => [r.repo, r.outcome])).toEqual([["acme/a", "dry_run"], ["acme/b", "dry_run"]]);
    expect(built).toEqual(["acme/a", "acme/b"]);
  });

  it("narrows to one container and passes operator excludes into the evidence scope", async () => {
    const scopes: unknown[] = [];
    const g = new GenerateProfile({ evidence: { execute: async (scope) => (scopes.push(scope), BUNDLE) }, reader: { listContainers: async () => [] }, log: new RecordingLog(), enabled: true, tenantIds: [T] });
    await g.execute({ tenantId: T, container: { repo: "acme/b", branch: "dev" }, excludePathRegexes: ["^vendor/"] });
    expect(scopes).toEqual([{ tenantId: T, repo: "acme/b", branch: "dev", excludePathRegexes: ["^vendor/"] }]);
  });

  it.each<[string, { enabled?: boolean; tenantIds?: string[] }, string]>([
    ["the flag is off", { enabled: false }, "skipped_disabled"],
    ["the tenant is not allowlisted", { tenantIds: ["other"] }, "skipped_not_allowlisted"],
    ["the allowlist is empty", { tenantIds: [] }, "skipped_not_allowlisted"],
  ])("reads nothing when %s, and reports each container", async (_n, opts, outcome) => {
    const { generate, built } = setup(opts);
    expect((await generate.execute({ tenantId: T })).map((r) => r.outcome)).toEqual([outcome, outcome]);
    expect(built).toHaveLength(0);
  });

  it("renders the profile from the system-rendered claims", async () => {
    const { generate } = setup();
    const [r] = await generate.execute({ tenantId: T, container: { repo: "acme/a", branch: "main" } });
    expect(r!.claims).toBe(2); // the env item and the package graph
    expect(r!.profile!.content).toContain("Most environment variables (literal reads in non-test source) are read by exactly one package (129 of 165).");
  });

  it("isolates a failing container and logs only the error class, never its message", async () => {
    const { generate, log } = setup({ evidence: (repo) => (repo === "acme/a" ? new RangeError("secret path /etc/shadow") : BUNDLE) });
    const results = await generate.execute({ tenantId: T });
    expect(results.map((r) => [r.outcome, r.error])).toEqual([["failed", "RangeError"], ["dry_run", undefined]]);
    expect(JSON.stringify(log.events)).not.toContain("shadow");
  });
});
