// lexlegis law (stateful property test) for access-level filtering across the read paths
// (docs/specs/spec-fact-context.md axis 6, spec-search.md "Multi-tenancy and access control"):
// a caller never sees a chunk, entity or edge above their access_level via Search (incl. include_related and
// profile pointers), GetRef, or GetRelated (resolve + neighbours).
// Real Search/GetRef/GetRelated/RankingPolicy/QueryPlanner; the only fake is IndexQuery (+ the pointer port), which
// models the port CONTRACT ("hard filters applied inside the data owner") with indexing's own exported
// isSensitivityWithinAccess. So the law checks what search/ owns: (1) the caller's accessLevel reaches EVERY port
// call unchanged (never widened, never defaulted), and (2) nothing above it is ever surfaced in any response.
// Not DB-backed: the SQL-side predicates are covered by pg-index-query.integration.test.ts.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { isSensitivityWithinAccess, type Sensitivity } from "../packages/indexing/src/index.ts";
import { GetRef } from "../packages/search/src/app/get-ref.ts";
import { GetRelated } from "../packages/search/src/app/get-related.ts";
import { Search } from "../packages/search/src/app/search.ts";
import { QueryPlanner } from "../packages/search/src/domain/query-planner.ts";
import type { QueryContext } from "../packages/search/src/domain/query-context.ts";
import { RankingPolicy } from "../packages/search/src/domain/ranking-policy.ts";

const LEVELS: Sensitivity[] = ["public", "internal", "restricted", "confidential"];
const TENANT = "11111111-1111-1111-1111-111111111111";

interface Item {
  id: string;
  level: Sensitivity;
  base: number;
}
// Entities carry their level in metadata.sourceSensitivity (the real resolveEntity contract); edges lead to entities.
interface Ent {
  id: string;
  level: Sensitivity;
}

const CHUNKS: Item[] = LEVELS.flatMap((level, li) =>
  [0, 1, 2].map((k) => ({ id: `${level}-${k}`, level, base: 0.9 - li * 0.05 - k * 0.01 })),
);
const ENTS: Ent[] = LEVELS.map((level) => ({ id: `ent-${level}`, level }));
const HUB = { id: "ent-hub", name: "hub" }; // unrestricted entity whose neighbours are every entity

const levelOf = (id: string): Sensitivity | undefined => CHUNKS.find((c) => c.id === id)?.level ?? ENTS.find((e) => e.id === id)?.level;

class AccessLevelFilteringLaw extends Law {
  accessLevel: Sensitivity = "internal";
  violations: string[] = [];
  search!: Search;
  getRef!: GetRef;
  getRelated!: GetRelated;

  ctx(): QueryContext {
    return { tenantId: TENANT, scopes: [], asOf: "2026-07-24T00:00:00Z", accessLevel: this.accessLevel, includeSuperseded: false };
  }

  allowed(level: Sensitivity | undefined): boolean {
    return level !== undefined && isSensitivityWithinAccess(level, this.accessLevel);
  }

  given() {
    this.accessLevel = "internal";
    this.violations = [];
    const rec = (level: unknown) => {
      if (level !== this.accessLevel) this.violations.push(`port call carried accessLevel ${String(level)}, caller is ${this.accessLevel}`);
    };
    const indexQuery = {
      searchCandidates: async (req: { accessLevel: Sensitivity; limit: number }) => {
        rec(req.accessLevel);
        return CHUNKS.filter((c) => isSensitivityWithinAccess(c.level, req.accessLevel))
          .sort((a, b) => b.base - a.base)
          .slice(0, req.limit)
          .map((c) => ({
            ref: { type: "chunk" as const, id: c.id },
            content: `content ${c.id}`,
            baseScore: c.base,
            summary: null,
            matchedExcerpt: null,
            factContext: null,
            conflictFlag: null,
          }));
      },
      getDetail: async (req: { accessLevel: Sensitivity; ref: { type: string; id: string } }) => {
        rec(req.accessLevel);
        const c = CHUNKS.find((x) => x.id === req.ref.id);
        if (!c || !isSensitivityWithinAccess(c.level, req.accessLevel)) return null;
        return { ref: { type: "chunk", id: c.id }, documentRef: { type: "document", id: "d" }, content: c.id, factContext: null, summary: null, conflictFlag: null };
      },
      getAggregateDetail: async (req: { accessLevel: Sensitivity }) => {
        rec(req.accessLevel);
        return null;
      },
      resolveEntity: async (req: { accessLevel: Sensitivity; selector: { id?: string; name?: string } }) => {
        rec(req.accessLevel);
        const key = req.selector.id ?? req.selector.name;
        const all = [...ENTS.map((e) => ({ id: e.id, name: e.id, type: "t", metadata: { sourceSensitivity: e.level } })), { ...HUB, type: "t", metadata: {} }];
        return all.filter((e) => e.id === key && (typeof e.metadata.sourceSensitivity !== "string" || isSensitivityWithinAccess(e.metadata.sourceSensitivity as Sensitivity, req.accessLevel)));
      },
      neighbors: async (req: { accessLevel: Sensitivity; entityID: string }) => {
        rec(req.accessLevel);
        if (req.entityID !== HUB.id) return [];
        return ENTS.filter((e) => isSensitivityWithinAccess(e.level, req.accessLevel)).map((e) => ({
          entity: { id: e.id, name: e.id, type: "t" },
          rel: "links",
          weight: 1,
          pathDepth: 1,
          factContext: null,
        }));
      },
      relatedEntitiesFor: async (req: { accessLevel: Sensitivity; refs: { id: string }[] }) => {
        rec(req.accessLevel);
        return Object.fromEntries(
          req.refs.map((r) => [
            r.id,
            ENTS.filter((e) => isSensitivityWithinAccess(e.level, req.accessLevel)).map((e) => ({ entity: { id: e.id, name: e.id, type: "t" }, rel: "mentions" })),
          ]),
        );
      },
    } as never;
    this.search = new Search({
      embedder: { embed: async () => new Array(384).fill(0.1), dimensions: 384, model: "fake" },
      queryRewriter: { hypotheticalAnswer: async () => ({ answer: "unused" }) },
      indexQuery,
      queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
      rankingPolicy: new RankingPolicy(),
      rerankEnabled: false,
      overfetchFloor: 20,
      overfetchFactor: 1,
      conventionsPointers: {
        lookup: async (req: { accessLevel: Sensitivity; refs: { id: string }[] }) => {
          rec(req.accessLevel);
          return req.refs.filter((r) => isSensitivityWithinAccess(levelOf(r.id)!, req.accessLevel)).map((r) => ({ ref: { type: "chunk" as const, id: r.id }, profileDocumentId: `profile-of-${r.id}` }));
        },
      },
    } as never);
    this.getRef = new GetRef({ indexQuery });
    this.getRelated = new GetRelated({ indexQuery });
  }

  actions() {
    return [
      action("setAccessLevel", { level: Gen.choice(LEVELS) }, ({ level }) => {
        this.accessLevel = level;
      }),

      action("search", { limit: Gen.int(1, 15), related: Gen.bool() }, async ({ limit, related }) => {
        const res = await this.search.execute("IndexQuery.searchCandidates()", this.ctx(), { limit, includeRelated: related });
        for (const r of res.results) {
          if (!this.allowed(levelOf(r.ref.id))) this.violations.push(`search surfaced ${r.ref.id} above ${this.accessLevel}`);
          for (const rel of r.relatedEntities ?? []) if (!this.allowed(levelOf(rel.entity.id))) this.violations.push(`related entity ${rel.entity.id} above ${this.accessLevel}`);
        }
        for (const key of Object.keys(res.profilePointers ?? {})) if (!this.allowed(levelOf(key.split(":")[1]!))) this.violations.push(`profile pointer for ${key} above ${this.accessLevel}`);
      }),

      action("getRef", { i: Gen.int(0, CHUNKS.length - 1) }, async ({ i }) => {
        const c = CHUNKS[i]!;
        const res = (await this.getRef.execute(`chunk:${c.id}`, this.ctx())) as { ref?: { id: string } };
        const visible = res.ref?.id === c.id;
        if (visible !== this.allowed(c.level)) this.violations.push(`getRef ${c.id} visible=${visible} at ${this.accessLevel}, want ${this.allowed(c.level)}`);
      }),

      action("getRelated", { target: Gen.choice(["hub", ...ENTS.map((e) => e.id)]) }, async ({ target }) => {
        const res = (await this.getRelated.execute(target === "hub" ? HUB.id : target, undefined, 1, undefined, this.ctx())) as {
          entity?: { id: string };
          related?: { entity: { id: string } }[];
        };
        if (res.entity && !this.allowed(levelOf(res.entity.id)) && target !== "hub") this.violations.push(`resolved entity ${res.entity.id} above ${this.accessLevel}`);
        if (target !== "hub" && !this.allowed(levelOf(target)) && res.entity) this.violations.push(`entity ${target} resolved above ${this.accessLevel}`);
        for (const e of res.related ?? []) if (!this.allowed(levelOf(e.entity.id))) this.violations.push(`neighbour ${e.entity.id} above ${this.accessLevel}`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new AccessLevelFilteringLaw());
