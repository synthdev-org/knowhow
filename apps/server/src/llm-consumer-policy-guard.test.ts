// Guard for docs/plans/plan-container-indexing-policy.md Phase 3: every LLM
// consumer must be classified against the container indexing policy, so a new
// LLM-calling method cannot ship silently ungated. Lives in apps/server, the
// only place allowed to see every module's barrel (architecture rule 14).
//
// Three layers: (1) a compile-time exhaustive map over all five LLM-calling
// ports in enrichment/, (2) a compile-time + source-scan guard keyed to
// llm-usage's CallSite list, (3) a runtime test that runs each `gated`
// consumer's real use case against a flagged fixture with a recording fake.
//
// Honest limits: the batch-job runtime tests use fake stores that honour the
// port contract (flagged content withheld); the real SQL filters are proven by
// the indexing/ adapter unit + integration tests, not here.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { BeliefModel } from "@knowhow/agent-notes";
import type { Embedder } from "@knowhow/embedding";
import type {
  AnswerSynthesizer,
  ConflictJudge,
  ConflictJudgment,
  Enricher,
  PageSynthesizer,
  QueryRewriter,
} from "@knowhow/enrichment";
import {
  BuildRaptorTree,
  DefaultChunker,
  DetectCommunities,
  IndexDocument,
  ProjectAwarePolicyResolver,
  type ClusterEngine,
  type CommunityStore,
  type ContainerIndexingPolicyResolver,
  type DocumentStore,
  type GraphStore,
  type RaptorMember,
  type RaptorStore,
  resolveEffectivePolicy,
  sourcePolicyDefault,
} from "@knowhow/indexing";
import { CALL_SITES, type CallSite } from "@knowhow/llm-usage";
import { ReconciliationSweep } from "@knowhow/reconciliation";
import { describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Guard 1 — every method of the five LLM-calling ports is classified.
// ---------------------------------------------------------------------------

interface LlmPorts {
  Enricher: Enricher;
  ConflictJudge: ConflictJudge;
  AnswerSynthesizer: AnswerSynthesizer;
  PageSynthesizer: PageSynthesizer;
  QueryRewriter: QueryRewriter;
  /** agent-notes' belief seam (plan-agent-memory.md Phase 5), bridged to ChatModel in apps/server/src/agent-notes-runtime/compose-observations.ts. */
  BeliefModel: BeliefModel;
}

type LlmConsumer = { [P in keyof LlmPorts]: `${P}.${Extract<keyof LlmPorts[P], string>}` }[keyof LlmPorts];

/** gated: content of a flagged container must never reach it.
 * query-only: sends only the user's query, never corpus text.
 * Query-time synthesizers are gated by dropping every source whose llmEnrichment is not exactly true
 * (SynthesizeAnswer, wiki GetPage), runtime-tested in their own unit suites. */
type ConsumerGate = "gated" | "query-only" | "notes-derived";
// notes-derived: the one explicit LLM consumer of agent notes. Notes stay LLM-forbidden for enrichment (indexing's LLM_FORBIDDEN_SOURCES);
// this job reads them only through ObserveNotes' visibility partition (never two owners' private notes, no private text in an org
// belief), gated by the per-tenant budget guard, its reply validated as untrusted data and written to the never-re-enriched
// `agent-beliefs` source. Partition and validation are proven in agent-notes' unit and integration suites.

// Adding a method to any of the five port interfaces makes this literal fail to
// compile until the new `Port.method` key is classified here.
const CONSUMER_GATES: Record<LlmConsumer, ConsumerGate> = {
  "Enricher.enrichChunk": "gated",
  "Enricher.extractPropositions": "gated",
  "Enricher.summarizeCluster": "gated",
  "Enricher.extractEntities": "gated",
  "Enricher.summarizeCommunity": "gated",
  "ConflictJudge.judgeConflict": "gated",
  "AnswerSynthesizer.synthesizeAnswer": "gated",
  "PageSynthesizer.synthesizePage": "gated",
  "QueryRewriter.hypotheticalAnswer": "query-only",
  "BeliefModel.group": "notes-derived",
  "BeliefModel.write": "notes-derived",
};

// Guard 2 — one entry per llm-usage CallSite, naming the consumer behind it.
// A new CallSite fails to compile here until it is mapped to a classified consumer.
// `conventions_*` are reserved by docs/plans/plan-codebase-conventions.md Phase 2 for the Phase 3 ConventionAnalyst arm; no
// consumer exists yet, so they cannot be mapped. Phase 3 must classify the arm and delete this set.
const RESERVED_CALL_SITES = [
  "conventions_naming",
  "conventions_discovery",
] as const satisfies readonly CallSite[];
const CALL_SITE_CONSUMERS: Record<Exclude<CallSite, (typeof RESERVED_CALL_SITES)[number]>, LlmConsumer> = {
  layer1_prefix_fusion: "Enricher.enrichChunk",
  layer2_propositions: "Enricher.extractPropositions",
  layer3_raptor_summary: "Enricher.summarizeCluster",
  layer4_entity_extraction: "Enricher.extractEntities",
  layer4_community_summary: "Enricher.summarizeCommunity",
  layer5_hyde: "QueryRewriter.hypotheticalAnswer",
  wiki_page_synthesis: "PageSynthesizer.synthesizePage",
  reconciliation_conflict_judgment: "ConflictJudge.judgeConflict",
  search_answer_synthesis: "AnswerSynthesizer.synthesizeAnswer",
  observations_grouping: "BeliefModel.group",
  observations_belief: "BeliefModel.write",
  // Same port method as search_answer_synthesis, called with purpose "reflect": a distinct ledger bucket, and memory sources are eligible only under the per-call tenant consent (plan-memory-reflect.md D3/D5).
  memory_reflect: "AnswerSynthesizer.synthesizeAnswer",
};

const OBSERVATIONS_BRIDGE = "apps/server/src/agent-notes-runtime/compose-observations.ts";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../");

function sourceFiles(dir: string): string[] {
  // Dirent (no stat) so workspace symlinks are skipped instead of followed or tripped over.
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = entry.name;
    if (name === "node_modules" || name === "dist") return [];
    const full = path.join(dir, name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.isFile() && /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !full.includes("__tests__") ? [full] : [];
  });
}

describe("LLM consumer classification guard", () => {
  it("classifies each consumer as gated or query-only", () => {
    const gates = new Set<ConsumerGate>(Object.values(CONSUMER_GATES));
    expect([...gates].every((g) => ["gated", "query-only", "notes-derived"].includes(g))).toBe(true);
    expect(Object.keys(CONSUMER_GATES)).toHaveLength(11);
  });

  it("maps every llm-usage call site to exactly one classified consumer, and every consumer to a call site", () => {
    expect([...Object.keys(CALL_SITE_CONSUMERS), ...RESERVED_CALL_SITES].sort()).toEqual([...CALL_SITES].sort());
    expect(new Set(Object.values(CALL_SITE_CONSUMERS))).toEqual(new Set(Object.keys(CONSUMER_GATES)));
  });

  it("only enrichment/, llm-provider/ and the observations bridge call ChatModel.generateJSON, and their call sites equal llm-usage's list", () => {
    const callers = [...sourceFiles(path.join(REPO_ROOT, "packages")), ...sourceFiles(path.join(REPO_ROOT, "apps"))].filter(
      (file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .some((line) => !line.trim().startsWith("//") && /\bgenerateJSON\s*[<(]/.test(line)),
    );
    const outside = callers
      .map((file) => path.relative(REPO_ROOT, file))
      .filter((rel) => !rel.startsWith("packages/enrichment/") && !rel.startsWith("packages/llm-provider/") && rel !== OBSERVATIONS_BRIDGE);
    expect(outside).toEqual([]);

    const enricherSource = readFileSync(path.join(REPO_ROOT, "packages/enrichment/src/adapters/llm/enricher.ts"), "utf8");
    const used = [...enricherSource.matchAll(/callContext\("([a-z0-9_]+)"/g)].map((m) => m[1]);
    const bridge = readFileSync(path.join(REPO_ROOT, OBSERVATIONS_BRIDGE), "utf8");
    const bridged = [...bridge.matchAll(/"(observations_[a-z]+)", (?:GROUP|WRITE)_RULES/g)].map((m) => m[1]);
    expect(new Set([...used, ...bridged, ...RESERVED_CALL_SITES])).toEqual(new Set(CALL_SITES));
  });
});

// ---------------------------------------------------------------------------
// Runtime — each `gated` consumer, run against a flagged fixture.
// ---------------------------------------------------------------------------

const TENANT = "11111111-1111-1111-1111-111111111111";
const FLAGGED = "FLAGGED_CONTAINER_SECRET_7f3a";
const NORMAL = "ordinary public notes";

/** Records every string handed to any Enricher method, so substrings can be asserted. */
function recordingEnricher() {
  const inputs: string[] = [];
  const record = (value: string | string[]) => void inputs.push(...(Array.isArray(value) ? value : [value]));
  const enricher: Enricher = {
    enrichChunk: vi.fn(async (content: string) => (record(content), { summary: "s", intent: "i", questions: [] })),
    extractPropositions: vi.fn(async (content: string) => (record(content), [])),
    summarizeCluster: vi.fn(async (chunks: string[]) => (record(chunks), "cluster summary")),
    extractEntities: vi.fn(async (content: string) => (record(content), { entities: [], relationships: [] })),
    summarizeCommunity: vi.fn(async (members: string[]) => (record(members), "community summary")),
  };
  return { enricher, inputs };
}

function totalCalls(enricher: Enricher): number {
  return (Object.values(enricher) as Array<ReturnType<typeof vi.fn>>).reduce((n, fn) => n + fn.mock.calls.length, 0);
}

const embedder: Embedder = { embed: vi.fn(async () => [0.1, 0.2]), dimensions: 2, model: "fake" };

describe("gated ingest consumers (Enricher.enrichChunk / extractPropositions / extractEntities)", () => {
  async function ingest(resolver: ContainerIndexingPolicyResolver) {
    const { enricher, inputs } = recordingEnricher();
    const documentStore = {
      writeDocument: vi.fn(async (_t: string, doc: { chunks: unknown[] }) => ({ documentId: "doc-1", chunksIndexed: doc.chunks.length })),
    } as unknown as DocumentStore;
    const graphStore = { upsertEntities: vi.fn(), detectCommunities: vi.fn(), traverse: vi.fn() } as unknown as GraphStore;
    const useCase = new IndexDocument({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).length }, {
        plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 },
      }),
      enricher,
      embedder,
      tenantResolver: { resolve: async () => ({ ok: true as const, dbTarget: null }) },
      documentStore,
      graphStore,
      containerIndexingPolicyResolver: resolver,
    });
    await useCase.execute({
      tenantId: TENANT,
      source: "confluence",
      sourceID: "page-1",
      sourceUrl: null,
      title: null,
      content: `${FLAGGED} first paragraph\n\n${FLAGGED} second paragraph`,
      format: "plaintext",
      assertedAt: "2024-03-01T00:00:00Z",
      metadata: {},
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containerKey: "chaptered",
    });
    return { enricher, inputs, documentStore };
  }

  it("makes zero Enricher calls for a flagged container and stamps the document llm_enrichment=false", async () => {
    const resolver: ContainerIndexingPolicyResolver = {
      resolve: async (req) =>
        resolveEffectivePolicy({
          container: { llmEnrichment: false },
          tenant: { llmEnrichment: true, layer2Enabled: true, layer4Enabled: true },
          sourceDefault: sourcePolicyDefault(req.source, req.language),
        }),
    };

    const { enricher, inputs, documentStore } = await ingest(resolver);

    expect(totalCalls(enricher)).toBe(0);
    expect(inputs.some((text) => text.includes(FLAGGED))).toBe(false);
    expect(vi.mocked(documentStore.writeDocument).mock.calls[0]![1]).toMatchObject({ llmEnrichment: false });
  });

  it("fails closed: a throwing policy resolver also yields zero Enricher calls", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const resolver: ContainerIndexingPolicyResolver = {
      resolve: async () => {
        throw new Error("policy store down");
      },
    };

    const { enricher } = await ingest(resolver);

    expect(totalCalls(enricher)).toBe(0);
    warn.mockRestore();
    log.mockRestore();
  });
});

describe("gated batch consumer Enricher.summarizeCluster (BuildRaptorTree)", () => {
  function member(id: string, content: string): RaptorMember {
    return { id, content, embedding: [0.1, 0.2], sensitivity: "internal", chunkIds: [id] };
  }

  function run(members: RaptorMember[]) {
    const { enricher, inputs } = recordingEnricher();
    // Port contract: loadChunkVectors withholds policy-flagged chunks. Flagged ones are tagged by content here.
    const raptorStore: RaptorStore = {
      loadChunkVectors: vi.fn(async () => members.filter((m) => !m.content.includes(FLAGGED))),
      countPolicyExcludedChunks: vi.fn(async () => members.filter((m) => m.content.includes(FLAGGED)).length),
      loadSummaryVectors: vi.fn(async () => []),
      saveSummary: vi.fn(async () => "s"),
      clearSummaries: vi.fn(async () => undefined),
    };
    const clusterEngine: ClusterEngine = { cluster: vi.fn(async (vectors: number[][]) => [vectors.map((_, i) => i)]) };
    const tree = new BuildRaptorTree({ raptorStore, clusterEngine, enricher, embedder, onExcludedByPolicy: () => undefined });
    return { enricher, inputs, tree };
  }

  it("never sends flagged chunk text to the model when flagged and normal chunks are mixed", async () => {
    const { inputs, tree } = run([member("a", NORMAL), member("b", `${FLAGGED} code`)]);

    await tree.execute(TENANT);

    expect(inputs.join("\n")).toContain(NORMAL);
    expect(inputs.some((text) => text.includes(FLAGGED))).toBe(false);
  });

  it("makes zero calls when every chunk is flagged", async () => {
    const { enricher, tree } = run([member("a", `${FLAGGED} one`), member("b", `${FLAGGED} two`)]);

    await tree.execute(TENANT);

    expect(totalCalls(enricher)).toBe(0);
  });
});

describe("gated batch consumer Enricher.summarizeCommunity (DetectCommunities)", () => {
  function run(flaggedIds: string[]) {
    const { enricher, inputs } = recordingEnricher();
    const names: Record<string, string> = { ok: NORMAL, bad: `${FLAGGED}_symbol` };
    const communityStore: CommunityStore = {
      resolveEntityTenant: vi.fn(async () => TENANT),
      loadEntities: vi.fn(async (_t: string, ids: readonly string[]) => ids.map((id) => ({ id, type: "symbol", name: names[id]! }))),
      loadPolicyExcludedEntityIds: vi.fn(async () => flaggedIds),
      loadLinkSensitivities: vi.fn(async () => []),
      saveCommunity: vi.fn(async () => "c"),
      clearCommunities: vi.fn(async () => undefined),
    };
    const graphStore = {
      upsertEntities: vi.fn(),
      traverse: vi.fn(),
      detectCommunities: vi.fn(async () => [
        { communityId: "c0", level: 0, entityIds: ["ok", "bad"] },
        { communityId: "c1", level: 1, entityIds: ["ok", "bad"] },
      ]),
    } as unknown as GraphStore;
    const detect = new DetectCommunities({ graphStore, communityStore, enricher, embedder, onExcludedByPolicy: () => undefined });
    return { enricher, inputs, detect };
  }

  it("never sends a flagged entity's name to the model at any level", async () => {
    const { inputs, detect } = run(["bad"]);

    await detect.execute(TENANT);

    expect(inputs.some((text) => text.includes(NORMAL))).toBe(true);
    expect(inputs.some((text) => text.includes(FLAGGED))).toBe(false);
  });

  it("makes zero calls when every entity is flagged", async () => {
    const { enricher, detect } = run(["ok", "bad"]);

    await detect.execute(TENANT);

    expect(totalCalls(enricher)).toBe(0);
  });
});

describe("gated consumer ConflictJudge.judgeConflict (ReconciliationSweep)", () => {
  it("never shows a flagged fact to the judge: the source withholds it, so no pair is judged", async () => {
    const prompts: string[] = [];
    const conflictJudge: ConflictJudge = {
      judgeConflict: vi.fn(async (req): Promise<ConflictJudgment> => {
        prompts.push(req.factA.content, req.factB.content);
        return { disposition: "unresolved", reasoning: "r" };
      }),
    };
    const context = {
      scopes: ["global"],
      assertedAt: "2026-01-01T00:00:00.000Z",
      effectiveFrom: null,
      effectiveUntil: null,
      recurrence: null,
      epistemicStatus: "stated" as const,
      trustTier: 2 as const,
      sensitivity: "internal" as const,
      environment: null,
      region: null,
      components: [],
    };
    // Port contract of PgReconciliationSource: facts of a flagged document are
    // never listed, never candidates, and getFactWithContent returns null.
    const facts: Record<string, { content: string; flagged: boolean }> = {
      seed: { content: `${FLAGGED} seed fact`, flagged: true },
      other: { content: `${FLAGGED} other fact`, flagged: true },
    };
    const reconciliationSource = {
      listFactIds: vi.fn(async () => ({ items: Object.keys(facts).filter((id) => !facts[id]!.flagged) })),
      findConflictCandidates: vi.fn(async () => []),
      getFactWithContent: vi.fn(async ({ factId }: { factId: string }) =>
        facts[factId] && !facts[factId]!.flagged ? { id: factId, content: facts[factId]!.content, context } : null,
      ),
      hasPriorConflictFlag: vi.fn(async () => false),
      recordSupersession: vi.fn(),
      narrowFactScope: vi.fn(),
      flagConflict: vi.fn(),
    };
    const sweep = new ReconciliationSweep({
      reconciliationSource: reconciliationSource as never,
      conflictJudge,
      tenantResolver: { resolve: async () => ({ ok: true as const, dbTarget: null }) },
      maxJudgmentsPerRun: 10,
      preFilterThreshold: 0,
      findCandidatesLimit: 5,
      listFactIdsPageSize: 10,
    });

    await sweep.execute(TENANT);

    expect(conflictJudge.judgeConflict).not.toHaveBeenCalled();
    expect(prompts.some((text) => text.includes(FLAGGED))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// plan-project-onboarding.md Phase 4 — the project tier of the same guarantee.
// ---------------------------------------------------------------------------

describe("project policy tier (Phase 4)", () => {
  async function ingestCode(lookup: () => Promise<{ llmEnrichment: boolean } | null>, containerRow?: { llmEnrichment: boolean }) {
    const { enricher } = recordingEnricher();
    const base: ContainerIndexingPolicyResolver = {
      resolve: async (req) =>
        resolveEffectivePolicy({
          project: req.project,
          container: containerRow,
          tenant: { llmEnrichment: true, layer2Enabled: true, layer4Enabled: true },
          sourceDefault: sourcePolicyDefault(req.source, req.language),
        }),
    };
    const useCase = new IndexDocument({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).length }, {
        plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 },
      }),
      enricher,
      embedder,
      tenantResolver: { resolve: async () => ({ ok: true as const, dbTarget: null }) },
      documentStore: {
        writeDocument: vi.fn(async (_t: string, doc: { chunks: unknown[] }) => ({ documentId: "doc-1", chunksIndexed: doc.chunks.length })),
      } as unknown as DocumentStore,
      graphStore: { upsertEntities: vi.fn(), detectCommunities: vi.fn(), traverse: vi.fn() } as unknown as GraphStore,
      containerIndexingPolicyResolver: new ProjectAwarePolicyResolver({ base, lookup: { lookup, llmOnContainers: async () => [], llmOffContainers: async () => [] }, projectSources: new Set(["code"]) }),
    });
    await useCase.execute({
      tenantId: TENANT,
      source: "code",
      sourceID: "file-1",
      sourceUrl: null,
      title: null,
      content: `${FLAGGED} first paragraph\n\n${FLAGGED} second paragraph`,
      format: "plaintext",
      assertedAt: "2024-03-01T00:00:00Z",
      metadata: {},
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containerKey: "repo-a",
    });
    return enricher;
  }

  it("a project with llm off yields zero Enricher calls, even over a stale container 'on' row", async () => {
    expect(totalCalls(await ingestCode(async () => ({ llmEnrichment: false }), { llmEnrichment: true }))).toBe(0);
  });

  it("a failing project lookup yields zero Enricher calls for a project-capable source", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const enricher = await ingestCode(async () => Promise.reject(new Error("projects db down")));
    error.mockRestore();
    log.mockRestore();
    expect(totalCalls(enricher)).toBe(0);
  });

  it("control: a project with llm on does reach the Enricher (the zero above is the policy, not a broken fixture)", async () => {
    expect(totalCalls(await ingestCode(async () => ({ llmEnrichment: true })))).toBeGreaterThan(0);
  });

  it("main.ts always wires the project tier into ingest, never behind PROJECTS_ENABLED", () => {
    const main = readFileSync(path.join(REPO_ROOT, "apps/server/src/main.ts"), "utf8");
    const at = main.indexOf("containerIndexingPolicyResolver: new ProjectAwarePolicyResolver");
    expect(at).toBeGreaterThan(-1);
    const wiring = main.slice(at - 300, at + 600);
    expect(wiring).not.toMatch(/projectsConfig\.enabled|PROJECTS_ENABLED\s*\?/);
    // and no ingest service takes the bare container resolver
    expect(main).not.toMatch(/containerIndexingPolicyResolver:\s*containerIndexingPolicyStore/);
  });
});
