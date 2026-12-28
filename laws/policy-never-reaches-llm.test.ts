// lexlegis law P1: a container indexing policy of llmEnrichment=false (or a failed policy
// resolve, which fails closed) means IndexDocument/ReindexDocument make ZERO LLM calls through
// the Enricher port. The AST static entity path for code documents makes no LLM call and must
// still run. Oracle: allowed = !resolverDown && !(projectLookupDown && key is a code container) &&
// (project owns key (code only) ? project && container !== false : container ?? tenantDefault ?? true).
// Phase 4 (plan-project-onboarding.md): the project tier and its fail-closed lookup run through the real
// ProjectAwarePolicyResolver, so a stale container "on" row can never widen a project's "off".
// Fakes sit only at ports. The document-store fake restates the SQL stamp rule
// (keepStoredStamp: existing row keeps its stamp, new row takes it); it is used only to find
// out whether a keyless reindex is blocked by a stored opt-out, never asserted on itself.
// Not covered: the real 5s resolver timeout (rule 6, no sleeps); only a throwing resolver.
import type { CodeFileAnalysis, CodeParser } from "@knowhow/code-analysis";
import type { Enricher } from "@knowhow/enrichment";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { DefaultChunker } from "../packages/indexing/src/domain/chunking/default-chunker.ts";
import { resolveEffectivePolicy, sourcePolicyDefault, type PolicyLayer } from "../packages/indexing/src/domain/container-indexing-policy.ts";
import type { DocumentWrite, IndexDocumentInput, StoredDocument } from "../packages/indexing/src/domain/dtos.ts";
import { DocumentNotFound } from "../packages/indexing/src/domain/errors.ts";
import type { ContainerIndexingPolicyResolver, DocumentStore, GraphStore } from "../packages/indexing/src/domain/ports.ts";
import { ProjectAwarePolicyResolver } from "../packages/indexing/src/app/project-aware-policy-resolver.ts";
import { IndexDocument } from "../packages/indexing/src/app/index-document.ts";
import { ReindexDocument } from "../packages/indexing/src/app/reindex-document.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CONTAINERS = ["c1", "c2"] as const;
const DOCS = ["d1", "d2", "d3"] as const;
const SOURCES = ["confluence", "slack", "github", "code", "agent-notes", "agent-beliefs", "conventions"] as const;
// Hard-override sources: an independent oracle, deliberately NOT imported; enrichment-guard-pins.test.ts asserts it equals LLM_FORBIDDEN_SOURCE_LIST.
const FORBIDDEN_SOURCES: ReadonlySet<string> = new Set(["agent-notes", "agent-beliefs", "conventions"]);
const TRI = ["true", "false", "inherit"] as const;
const CODE_ANALYSIS: CodeFileAnalysis = {
  units: [{ content: "function foo() {}", symbol: { kind: "function", name: "foo", qualifiedName: "acme/repo:main:src/a.ts#foo", localCalls: [] } }],
  imports: [],
};

class PolicyNeverReachesLlmLaw extends Law {
  container: Record<string, boolean | undefined> = {};
  tenantDefault: boolean | undefined;
  resolverDown = false;
  project: Record<string, boolean | undefined> = {};
  lookupDown = false;
  llmCalls = 0;
  graphUpserts = 0;
  /** What the last step must satisfy; null after steps that make no ingest. */
  last: { op: string; forbidden: boolean; mustEnrich: boolean; codeStatic: boolean } | null = null;
  rows = new Map<string, StoredDocument>();
  sources = new Map<string, string>(); // docKey -> source it was indexed with
  private logs: { log: typeof console.log; error: typeof console.error } | undefined;

  private enricher: Enricher = {
    enrichChunk: async () => {
      this.llmCalls++;
      return { summary: "s", intent: "i", questions: [] };
    },
    extractPropositions: async () => {
      this.llmCalls++;
      return [];
    },
    extractEntities: async () => {
      this.llmCalls++;
      return { entities: [], relationships: [] };
    },
    summarizeCluster: async () => {
      this.llmCalls++;
      return "";
    },
    summarizeCommunity: async () => {
      this.llmCalls++;
      return "";
    },
  } as unknown as Enricher;

  private baseResolver: ContainerIndexingPolicyResolver = {
    resolve: async (req) => {
      if (this.resolverDown) throw new Error("policy store down");
      const layer: PolicyLayer = {};
      const c = req.containerKey === undefined ? undefined : this.container[req.containerKey];
      if (c !== undefined) layer.llmEnrichment = c;
      const tenant: PolicyLayer = this.tenantDefault === undefined ? {} : { llmEnrichment: this.tenantDefault };
      return resolveEffectivePolicy({ project: req.project, container: layer, tenant, sourceDefault: sourcePolicyDefault(req.source, req.language) });
    },
  };

  private resolver: ContainerIndexingPolicyResolver = new ProjectAwarePolicyResolver({
    base: this.baseResolver,
    lookup: {
      llmOnContainers: async () => [], llmOffContainers: async () => [],
      lookup: async (_t, _s, key) => {
        if (this.lookupDown) throw new Error("projects store down");
        const llm = this.project[key];
        return llm === undefined ? null : { llmEnrichment: llm };
      },
    },
    projectSources: new Set(["code"]),
  });

  private store: DocumentStore = {
    writeDocument: async (_t: string, doc: DocumentWrite) => {
      const prev = this.rows.get(doc.sourceID);
      const stamp = doc.keepStoredStamp && prev ? prev.llmEnrichment : (doc.llmEnrichment ?? true);
      this.rows.set(doc.sourceID, { content: doc.content, title: doc.title, sourceUrl: doc.sourceUrl, metadata: doc.metadata, containerKey: doc.containerKey ?? null, llmEnrichment: stamp });
      return { documentId: `id-${doc.sourceID}`, chunksIndexed: doc.chunks.length };
    },
    deleteDocument: async (_t: string, _s: string, sourceID: string) => void this.rows.delete(sourceID),
    getStoredDocument: async (_t: string, _s: string, sourceID: string) => this.rows.get(sourceID) ?? null,
  } as unknown as DocumentStore;

  private graph: GraphStore = {
    upsertEntities: async () => void this.graphUpserts++,
    detectCommunities: async () => [],
    traverse: async () => [],
  } as unknown as GraphStore;

  private parser: CodeParser = { supports: () => true, parseFile: () => CODE_ANALYSIS };

  private deps() {
    let n = 0;
    return {
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, {}),
      enricher: this.enricher,
      embedder: { embed: async () => [0.1, 0.2, 0.3], dimensions: 3, model: "fake" },
      tenantResolver: { resolve: async () => ({ ok: true as const, dbTarget: null }) },
      documentStore: this.store,
      graphStore: this.graph,
      containerIndexingPolicyResolver: this.resolver,
      codeParser: this.parser,
      codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
      generateChunkId: () => `chunk-${n++}`,
    };
  }

  private modelAllows(containerKey: string | undefined, source: string): boolean {
    if (FORBIDDEN_SOURCES.has(source)) return false;
    if (this.resolverDown) return false;
    const container = containerKey === undefined ? undefined : this.container[containerKey];
    if (containerKey !== undefined && source === "code") {
      if (this.lookupDown) return false;
      const project = this.project[containerKey];
      if (project !== undefined) return project && container !== false;
    }
    return container ?? this.tenantDefault ?? true;
  }

  override beforeRun() {
    this.logs = { log: console.log, error: console.error };
    console.log = () => {};
    console.error = () => {};
  }

  override afterRun() {
    if (this.logs) Object.assign(console, this.logs);
  }

  given() {
    this.container = {};
    this.tenantDefault = undefined;
    this.resolverDown = false;
    this.project = {};
    this.lookupDown = false;
    this.llmCalls = 0;
    this.graphUpserts = 0;
    this.last = null;
    this.rows = new Map();
    this.sources = new Map();
  }

  actions() {
    return [
      action("setPolicy", { container: Gen.choice([...CONTAINERS]), value: Gen.choice([...TRI]) }, ({ container, value }) => {
        this.container[container] = value === "inherit" ? undefined : value === "true";
        this.last = null;
      }),
      action("setTenantDefault", { value: Gen.choice([...TRI]) }, ({ value }) => {
        this.tenantDefault = value === "inherit" ? undefined : value === "true";
        this.last = null;
      }),
      action("setProject", { container: Gen.choice([...CONTAINERS]), value: Gen.choice([...TRI]) }, ({ container, value }) => {
        this.project[container] = value === "inherit" ? undefined : value === "true"; // inherit = no project owns it
        this.last = null;
      }),
      action("lookupDown", { down: Gen.bool() }, ({ down }) => {
        this.lookupDown = down;
        this.last = null;
      }),
      action("resolverDown", { down: Gen.bool() }, ({ down }) => {
        this.resolverDown = down;
        this.last = null;
      }),
      action(
        "index",
        { doc: Gen.choice([...DOCS]), words: Gen.int(1, 30), hasKey: Gen.bool(), key: Gen.choice([...CONTAINERS]), source: Gen.choice([...SOURCES]) },
        async ({ doc, words, hasKey, key, source }) => {
          const containerKey = hasKey ? key : undefined;
          const isCode = source === "code";
          const input: IndexDocumentInput = {
            tenantId: TENANT,
            source,
            sourceID: doc,
            sourceUrl: null,
            title: doc,
            content: isCode ? "function foo() {}" : Array.from({ length: words }, (_, i) => `w${i}`).join(" "),
            format: isCode ? "code" : "plaintext",
            assertedAt: "2024-03-01T00:00:00Z",
            metadata: isCode ? { language: "typescript", path: "src/a.ts", repo: "acme/repo", branch: "main" } : {},
            contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
            ...(containerKey !== undefined ? { containerKey } : {}),
            ...(source === "agent-notes" || source === "agent-beliefs" ? { visibility: "org" as const } : {}),
          };
          this.llmCalls = 0;
          this.graphUpserts = 0;
          const allowed = this.modelAllows(containerKey, source);
          await new IndexDocument(this.deps()).execute(input);
          this.sources.set(doc, source);
          this.last = { op: `index(${doc},${source},key=${containerKey ?? "-"})`, forbidden: !allowed, mustEnrich: allowed, codeStatic: isCode && sourcePolicyDefault("code", "typescript").layer4Enabled };
        },
      ),
      action("reindex", { doc: Gen.choice([...DOCS]) }, async ({ doc }) => {
        this.llmCalls = 0;
        this.graphUpserts = 0;
        const stored = this.rows.get(doc);
        this.last = null;
        await new ReindexDocument(this.deps()).execute(TENANT, this.sources.get(doc) ?? "confluence", doc);
        // Keyless reindex is also blocked by a stored opt-out (read from the store fake, see header).
        const keyless = !stored?.containerKey;
        const forbidden = !this.modelAllows(stored?.containerKey ?? undefined, this.sources.get(doc) ?? "confluence") || (keyless && stored?.llmEnrichment === false);
        this.last = { op: `reindex(${doc})`, forbidden, mustEnrich: false, codeStatic: false };
      }),
      action("delete", { doc: Gen.choice([...DOCS]) }, async ({ doc }) => {
        await this.store.deleteDocument(TENANT, "x", doc);
        this.sources.delete(doc);
        this.last = null;
      }),
    ];
  }

  check(c: C) {
    const l = this.last;
    if (l === null) return;
    if (l.forbidden) c.verify(this.llmCalls === 0, `${l.op}: ${this.llmCalls} LLM call(s) although policy forbids or resolver is down`);
    else if (l.mustEnrich) c.verify(this.llmCalls > 0, `${l.op}: policy allows enrichment but no LLM call happened`);
    if (l.codeStatic) c.verify(this.graphUpserts > 0, `${l.op}: AST static entity path did not run`);
  }

  override rejections() {
    return [DocumentNotFound];
  }
}

lawTest(() => new PolicyNeverReachesLlmLaw());
