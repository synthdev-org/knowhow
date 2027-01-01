// lexlegis law (spec-mcp-server.md "knowhow_sources"): the composition-root source catalog never shows a caller a source
// they may not read, or a count of documents they may not read, and never emits connector config.
// Real `createSourceCatalog`; the only fakes are its ports. The coverage fake models the SourceCoverageReader CONTRACT
// ("narrowed to the caller's level by the data owner"; the SQL is pinned by sources_visibility), so this law checks what the
// adapter owns: the caller's level reaches the reader unchanged, a declared source above the caller with nothing readable
// is dropped BEFORE any total, and nothing about a hidden source reaches an entry, a total, `truncated` or the JSON.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { createSourceCatalog } from "../apps/server/src/sources-runtime/source-catalog.ts";

type Level = "public" | "internal" | "restricted" | "confidential";
const LEVELS: Level[] = ["public", "internal", "restricted", "confidential"];
const RANK: Record<Level, number> = { public: 0, internal: 1, restricted: 2, confidential: 3 };
const T = "11111111-1111-1111-1111-111111111111";
const KEYS = ["k0", "k1", "k2", "k3", "k4"];
const SECRET = "SECRET-CONFIG-VALUE";

class SourcesCatalogNoLeakLaw extends Law {
  declared = new Map<string, Level>(); // container -> operator-declared sensitivity (project source or env instance)
  docs = new Map<string, Level[]>(); // container -> the level of each indexed document
  viaProject = new Map<string, boolean>();
  seenLevels: unknown[] = [];
  violations: string[] = [];
  cap = 3;

  given() {
    this.declared = new Map();
    this.docs = new Map();
    this.viaProject = new Map();
    this.seenLevels = [];
    this.violations = [];
  }

  actions() {
    return [
      action("declare", { k: Gen.int(0, KEYS.length - 1), level: Gen.choice(LEVELS), project: Gen.bool() }, ({ k, level, project }) => {
        this.declared.set(KEYS[k]!, level);
        this.viaProject.set(KEYS[k]!, project);
      }),
      action("index", { k: Gen.int(0, KEYS.length - 1), level: Gen.choice(LEVELS) }, ({ k, level }) => {
        this.docs.set(KEYS[k]!, [...(this.docs.get(KEYS[k]!) ?? []), level]);
      }),
      action("list", { level: Gen.choice(LEVELS) }, async ({ level }) => {
        const self = this;
        const catalog = createSourceCatalog({
          maxSources: this.cap,
          coverage: {
            async list(req) {
              self.seenLevels.push(req.accessLevel);
              const rows = [...self.docs.entries()]
                .map(([k, ls]) => ({ k, n: ls.filter((l) => RANK[l] <= RANK[req.accessLevel]).length }))
                .filter((r) => r.n > 0)
                .map((r) => ({ source: "code", containerKey: r.k, documentCount: r.n, lastIndexedAt: "2026-01-01T00:00:00.000Z", llmEnrichment: "on" as const }));
              return { rows, truncated: false };
            },
          },
          health: async () => [],
          instances: async () => [
            {
              connectorInstance: "env",
              tenantId: T,
              source: "code",
              defaultContextDefaults: { scopes: [], trustTier: 2 as const, sensitivity: "internal" as const },
              containers: [...this.declared].filter(([k]) => !this.viaProject.get(k)).map(([k, lvl]) => ({ containerKey: k, syncIntervalMs: 1, sweepIntervalMs: 1, backfillMaxPagesPerHour: 1, contextDefaultsOverride: { sensitivity: lvl } })),
            },
          ],
          projects: {
            enabled: true,
            list: async () => [
              {
                project: { id: "p", tenantId: T, name: "P", status: "active" as const, policy: { llmEnrichment: true }, createdAt: "x", updatedAt: "x" },
                sources: [...this.declared].filter(([k]) => this.viaProject.get(k)).map(([k, lvl]) => ({
                  id: k, projectId: "p", tenantId: T, source: "code", containerKey: k, config: { token: SECRET }, scopes: [], trustTier: 2 as const, sensitivity: lvl, status: "active" as const, createdAt: "x", updatedAt: "x",
                })),
              },
            ],
          },
          containerPolicies: { list: async () => [] },
        });
        const out = await catalog.list({ tenantId: T, accessLevel: level, viewer: null, viewerGroups: [] });

        const readableDocs = (k: string) => (this.docs.get(k) ?? []).filter((l) => RANK[l] <= RANK[level]).length;
        const visibleKeys = KEYS.filter((k) => readableDocs(k) > 0 || (this.declared.has(k) && RANK[this.declared.get(k)!] <= RANK[level])).sort();
        const got = out.sources.map((s) => s.label);
        for (const s of out.sources) {
          if (s.documents !== readableDocs(s.label)) this.violations.push(`${level}: ${s.label} shows ${s.documents} documents, ${readableDocs(s.label)} are readable`);
          if (readableDocs(s.label) === 0 && !(this.declared.has(s.label) && RANK[this.declared.get(s.label)!] <= RANK[level])) this.violations.push(`${level}: showed ${s.label}, which the caller cannot read`);
        }
        if (JSON.stringify(got) !== JSON.stringify(visibleKeys.slice(0, this.cap))) this.violations.push(`${level}: listed ${got.join(",")}, expected ${visibleKeys.slice(0, this.cap).join(",")}`);
        // `truncated` depends on the READABLE count only: a hidden source must not flip it.
        if (out.truncated !== visibleKeys.length > this.cap) this.violations.push(`${level}: truncated=${out.truncated} with ${visibleKeys.length} readable sources and cap ${this.cap}`);
        if (out.sources.reduce((n, s) => n + s.documents, 0) !== got.reduce((n, k) => n + readableDocs(k), 0)) this.violations.push(`${level}: the document total includes unreadable documents`);
        if (JSON.stringify(out).includes(SECRET)) this.violations.push(`${level}: connector config reached the output`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.slice(0, 3).join(" | "));
    c.verify(this.seenLevels.every((l) => LEVELS.includes(l as Level)), "the coverage reader received a level that is not the caller's");
  }
}

lawTest(() => new SourcesCatalogNoLeakLaw());
