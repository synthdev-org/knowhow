// In-memory fakes of the ports PublishProfile / ReconcileProfiles / PurgeProfiles use, shared by this module's unit
// tests and the Phase 2 law (laws/conventions-publication.test.ts). Not part of the barrel.
import type { CodeContainerMetadata, CodeContainerRef, CodeContainerScope, ContextDefaults, DocumentRef, IndexDocumentInput } from "@knowhow/indexing";

import type { ConventionRunPatch, ConventionRunRecord, ConventionRunStore, StructuredLog } from "../domain/ports.js";
import type { ProfileEvidence } from "../domain/render-profile.js";

export class InMemoryRunStore implements ConventionRunStore {
  rows = new Map<string, ConventionRunRecord>();
  /** Set to make the next `upsert` throw once (a crash between `indexDocument` and the run record). */
  failNextUpsert = false;
  private key = (t: string, p: string) => `${t}\0${p}`;

  async get(tenantId: string, profileId: string) {
    const r = this.rows.get(this.key(tenantId, profileId));
    return r ? { ...r } : null;
  }
  async list(tenantId: string) {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId).map((r) => ({ ...r }));
  }
  async upsert(tenantId: string, patch: ConventionRunPatch) {
    if (this.failNextUpsert) {
      this.failNextUpsert = false;
      throw new Error("injected: run record write failed");
    }
    const existing = this.rows.get(this.key(tenantId, patch.profileId));
    const base: ConventionRunRecord = existing ?? {
      tenantId, profileId: patch.profileId, repo: patch.repo, branch: patch.branch, status: "unpublished",
      contentFingerprint: null, sensitivity: null, sensitivityFingerprint: null, title: null, content: null, publishedAt: null,
      missingCycles: 0, emptyListingCycles: 0, epoch: 0, sourceHashes: null, generatedAt: null, leaseExpiresAt: null, heartbeatAt: null, startedAt: null, finishedAt: null,
      tokensEstimated: 0, outcome: null, lastCheckedAt: null, updatedAt: "",
    };
    const next = { ...base } as Record<string, unknown>;
    for (const [k, v] of Object.entries(patch)) if (v !== undefined && !["profileId", "repo", "branch"].includes(k)) next[k] = v;
    this.rows.set(this.key(tenantId, patch.profileId), next as unknown as ConventionRunRecord);
  }
  async claimLease(tenantId: string, patch: ConventionRunPatch, nowIso: string) {
    const lease = this.rows.get(this.key(tenantId, patch.profileId))?.leaseExpiresAt ?? null;
    if (lease !== null && Date.parse(lease) > Date.parse(nowIso)) return false;
    await this.upsert(tenantId, patch);
    return true;
  }
  async bumpEpoch(tenantId: string, profileId: string, repo: string, branch: string) {
    const existing = this.rows.get(this.key(tenantId, profileId));
    if (!existing) await this.upsert(tenantId, { profileId, repo, branch, status: "purged" });
    const row = this.rows.get(this.key(tenantId, profileId))!;
    row.epoch += 1;
    return row.epoch;
  }
}

/** A DocumentIngest double that records what is searchable: the stamped sensitivity per (tenant, source, sourceID). */
export class FakeIngest {
  docs = new Map<string, IndexDocumentInput>();
  indexCalls = 0;
  deleteCalls = 0;
  /** When set, the matching call throws (once if `once`). */
  failIndex: Error | null = null;
  failDelete: Error | null = null;
  /** Runs after a document is stored (a concurrent change that lands during a publish). */
  afterIndex: (() => void) | null = null;
  private key = (t: string, s: string, id: string) => `${t}\0${s}\0${id}`;

  async indexDocument(input: IndexDocumentInput) {
    this.indexCalls++;
    if (this.failIndex) throw this.failIndex;
    this.docs.set(this.key(input.tenantId, input.source, input.sourceID), structuredClone(input));
    this.afterIndex?.();
    return { documentId: input.sourceID, chunksIndexed: 1 };
  }
  async deleteDocument(tenantId: string, source: string, sourceID: string) {
    this.deleteCalls++;
    if (this.failDelete) throw this.failDelete;
    this.docs.delete(this.key(tenantId, source, sourceID));
  }
  async listDocumentRefs(tenantId: string, source: string): Promise<DocumentRef[]> {
    return [...this.docs.values()].filter((d) => d.tenantId === tenantId && d.source === source).map((d) => ({ sourceID: d.sourceID }));
  }
  get(tenantId: string, source: string, sourceID: string) {
    return this.docs.get(this.key(tenantId, source, sourceID));
  }
}

/** A CodeContainerReader double: containers with a sensitivity each; `failSensitivity` / `failListing` inject errors. */
export class FakeReader {
  containers = new Map<string, ContextDefaults["sensitivity"]>();
  /** Per-container file hashes (`path -> contentHash`) the metadata read reports; absent = no files. */
  files = new Map<string, Record<string, string>>();
  failSensitivity = false;
  failListing = false;
  /** Returns a level outside the enum (an ambiguous read). */
  unknownLevel = false;
  private k = (repo: string, branch: string) => `${repo}\0${branch}`;

  set(repo: string, branch: string, sensitivity: ContextDefaults["sensitivity"]) {
    this.containers.set(this.k(repo, branch), sensitivity);
  }
  setFiles(repo: string, branch: string, hashes: Record<string, string>) {
    this.files.set(this.k(repo, branch), hashes);
  }
  remove(repo: string, branch: string) {
    this.containers.delete(this.k(repo, branch));
  }
  async listContainers(_tenantId: string): Promise<CodeContainerRef[]> {
    if (this.failListing) throw new Error("injected: listing failed");
    return [...this.containers.keys()].map((key) => {
      const [repo, branch] = key.split("\0") as [string, string];
      return { repo, branch };
    });
  }
  async readMetadata(scope: CodeContainerScope, _maxFiles: number): Promise<CodeContainerMetadata> {
    if (this.failSensitivity) throw new Error("injected: sensitivity read failed");
    const sensitivity = this.containers.get(this.k(scope.repo, scope.branch));
    const contextDefaults = sensitivity === undefined ? null : { scopes: ["team"], trustTier: 2 as const, sensitivity: (this.unknownLevel ? "secret" : sensitivity) as ContextDefaults["sensitivity"] };
    const files = Object.entries(this.files.get(this.k(scope.repo, scope.branch)) ?? {}).map(([path, contentHash]) => ({ sourceID: path, path, language: "typescript", sizeBytes: 1, contentHash }));
    return { files, includedFileCount: files.length, truncated: false, contextDefaults };
  }
}

export class RecordingLog implements StructuredLog {
  events: { name: string; fields: Record<string, unknown> }[] = [];
  event(name: string, fields: Record<string, unknown>) {
    this.events.push({ name, fields });
  }
}

export const EMPTY_EVIDENCE: ProfileEvidence = {
  frameworks: [{ kind: "language", name: "typescript", proofPath: "tsconfig.json" }],
  packageLayering: { crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] },
  layerLayering: { crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] },
  measured: [],
  packageGraph: { packages: 0, edges: 0, cycles: [] },
  stats: { filesConsidered: 3, filesParsed: 3, truncated: false, skipped: [] },
};
