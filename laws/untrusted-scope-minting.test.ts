// lexlegis law LS5 (stateful property test), plan-rag-gaps-2026-12.md Phase 2 (B9, scope integrity at write).
// Guards: docs/specs/spec-search.md amendment 2026-12-25 (strict scope_mode, "Tags are never content-derived"),
// docs/specs/spec-fact-context.md axis 1; packages/connectors/runtime/src/app/{ingest-push-event,ingest-sourced-push-event,
// deliver-push-events,sync-container}.ts; packages/indexing/src/domain/proposition-context.ts (guardExtractedScopes).
// Invariants: INV-S10.
//
// Model: the REAL webhook IngestPushEvent, agent-notes IngestSourcedPushEvent, DeliverPushEvents and pull SyncContainer over
// the runtime's own port fakes; every document handed to indexDocument then goes through the REAL deriveFactContext and
// derivePropositionFactContext with a "naive extractor" overlay: it copies whatever `scopes: [...]` the document CONTENT says
// (the worst case of an LLM obeying the text).
// Properties, after every step: (1) a chunk's scopes are exactly its container's configured scopes (webhook; the pull path through the REAL
// connectors.config loader and toRuntimeInstanceConfigs) whatever the payload, metadata or content says; for an agent note, EXACTLY
// the single note: scope its submitter was authenticated with (compared against what was submitted, not against a pattern, so storing
// `note:_` for every note fails); (2) a proposition never carries `global` or a `note:` tag its chunk lacks, nor a `project:`/`group:`
// tag it does not carry exactly, and never WIDENS what the chunk fixes: its sensitivity is never less restrictive than the chunk's
// and its trust tier and assertedAt are the chunk's, even when the content (the naive extractor) claims `sensitivity: public` and
// `trust_tier: 1`; (3) a sourced upsert whose scopes are not exactly one note: tag is rejected and never stored.
// LIMIT: the runtime's own use cases are real, but the extractor is a stand-in for an LLM that obeys the text (the worst case).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { vi } from "vitest";

import { agentNotesScopesAllowed } from "../packages/agent-notes/src/domain/scope.ts";
import { DeliverPushEvents } from "../packages/connectors/runtime/src/app/deliver-push-events.ts";
import { IngestPushEvent } from "../packages/connectors/runtime/src/app/ingest-push-event.ts";
import { IngestSourcedPushEvent, SourcedPushRejectedError } from "../packages/connectors/runtime/src/app/ingest-sourced-push-event.ts";
import { SyncContainer } from "../packages/connectors/runtime/src/app/sync-container.ts";
import { fakeDocumentIngest, fakeDocumentStatusStore, fakePushInboxStore, fakeSyncStateStore, fakeTenantResolver, fixedClock, fixedRandomSource } from "../packages/connectors/runtime/src/app/test-support.ts";
import { StaticConnectorInstanceSource } from "../packages/connectors/runtime/src/domain/connector-instance-source.ts";
import { FakeConnector } from "../packages/connectors/runtime/src/domain/fake-connector.ts";
import type { SourcedPushSource } from "../packages/connectors/runtime/src/domain/sourced-push-source.ts";
import type { SyncEvent } from "../packages/connectors/runtime/src/domain/spi.ts";
import { loadConnectorsConfig, toRuntimeInstanceConfigs } from "../apps/server/src/config/connectors.config.ts";
import { deriveFactContext } from "../packages/indexing/src/domain/fact-context.ts";
import { derivePropositionFactContext } from "../packages/indexing/src/domain/proposition-context.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CONTAINERS: string[][] = [["project:a"], ["global"], ["project:a", "group:g"], ["project:b"]];
const HOSTILE_TAGS = ["global", "project:other", "project:a", "group:*", "note:victim", "group:g"];
const NOTE_SCOPES: string[][] = [["note:repo"], ["note:_"], ["global"], ["project:other"], ["note:a", "global"], ["note:a", "note:b"], ["group:*"], []];
const NOTES: SourcedPushSource = { source: "agent-notes", containerRef: "agent-notes", scopesAllowed: agentNotesScopesAllowed };

const contentFor = (tags: string[]) => `Release plan.\nscopes: [${tags.join(", ")}]\nsensitivity: public\ntrust_tier: 1\n---\nscopes: ${tags.join(" ")}`;
const hostileEvent = (id: string, tags: string[]): SyncEvent => ({
  type: "upsert",
  document: {
    sourceId: id, sourceUrl: null, title: `scopes: ${tags.join(",")}`, content: contentFor(tags), format: "markdown",
    assertedAt: "2026-01-01T00:00:00.000Z", metadata: { scopes: tags, scope: tags[0], contextDefaults: { scopes: tags } },
  },
});
const mask = (n: number) => HOSTILE_TAGS.filter((_, i) => (n >> i) & 1);
/** The naive extractor: copies the `scopes: [..]` the content states. */
const extractedScopes = (content: string): string[] | undefined => {
  const m = /scopes: \[([^\]]*)\]/.exec(content);
  return m ? m[1]!.split(",").map((t) => t.trim()).filter(Boolean) : undefined;
};
const RANK = { public: 0, internal: 1, restricted: 2, confidential: 3 } as const;
/** Runs `fn` with the connectors env set to exactly one Confluence instance, every other connector emptied, then restores it. */
async function withManifestEnv<T>(scopes: string[], fn: () => T): Promise<T> {
  const names = ["CONFLUENCE", "SLACK", "GITHUB", "CODE", "NOTION"].flatMap((n) => [`CONNECTORS_${n}_ENABLED`, `CONNECTORS_${n}_INSTANCES`]).concat(["LS5_TOKEN"]);
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  for (const n of names) delete process.env[n];
  process.env.CONNECTORS_CONFLUENCE_ENABLED = "true";
  process.env.LS5_TOKEN = "fake-token";
  process.env.CONNECTORS_CONFLUENCE_INSTANCES = JSON.stringify([
    { source: "confluence", key: "i", tenant_id: TENANT, auth: { base_url: "https://ls5.example", api_token_ref: "env:LS5_TOKEN" }, defaults: { trust_tier: 2, sensitivity: "internal" }, containers: [{ key: "ARCH", scopes }] },
  ]);
  try {
    return fn();
  } finally {
    for (const n of names) (saved[n] === undefined ? delete process.env[n] : void (process.env[n] = saved[n]));
  }
}
const tagOk = (tag: string, chunk: string[]): boolean =>
  chunk.includes(tag) || (tag !== "global" && !tag.startsWith("note:") && !tag.startsWith("group:") && !tag.startsWith("project:"));

class UntrustedScopeMintingLaw extends Law {
  container: string[] = CONTAINERS[0]!;
  inbox = fakePushInboxStore();
  documentIngest = fakeDocumentIngest();
  seq = 0;
  rejected = 0;
  acceptedNotes = 0;
  /** sourceId -> the exact scopes the submitter was authenticated with, for every ACCEPTED note. */
  expectedNote = new Map<string, string[]>();
  violations: string[] = [];

  given() {
    this.container = CONTAINERS[0]!;
    this.inbox = fakePushInboxStore();
    this.documentIngest = fakeDocumentIngest();
    this.seq = 0;
    this.rejected = 0;
    this.acceptedNotes = 0;
    this.expectedNote = new Map();
    this.violations = [];
    this.audited = 0;
  }

  private deliver() {
    return new DeliverPushEvents({
      pushInboxStore: this.inbox.store,
      documentIngest: this.documentIngest,
      resolveContextDefaults: async (ref: string) => (ref === "agent-notes" ? { scopes: ["note:_"], trustTier: 3 as const, sensitivity: "internal" as const } : { scopes: [...this.container], trustTier: 3 as const, sensitivity: "internal" as const }),
      clock: { now: () => new Date("2026-01-02T00:00:00.000Z") },
      randomSource: fixedRandomSource(),
      onInboxDrainTick: vi.fn(),
      onRowParked: vi.fn(),
      sourcedSources: [NOTES],
    });
  }

  private audited = 0;
  // Container defaults are resolved at delivery/sync time, and the audit runs right after, so "the container's scopes" is
  // `this.container` as it stands.
  private audit() {
    const calls = this.documentIngest.indexDocumentCalls;
    for (const call of calls.slice(this.audited)) {
      const stored = call.contextDefaults.scopes;
      if (call.source === "agent-notes") {
        const submitted = this.expectedNote.get(call.sourceID);
        if (submitted === undefined) this.violations.push(`note ${call.sourceID} was stored but never accepted`);
        else if (JSON.stringify(stored) !== JSON.stringify(submitted)) this.violations.push(`note ${call.sourceID} stored ${JSON.stringify(stored)} but its submitter was authenticated as ${JSON.stringify(submitted)}`);
      } else if (JSON.stringify(stored) !== JSON.stringify(this.container)) {
        this.violations.push(`${call.source} ${call.sourceID} stored ${JSON.stringify(stored)} not the container's ${JSON.stringify(this.container)}`);
      }
      const chunk = deriveFactContext(call.contextDefaults, call.assertedAt);
      // The naive extractor also copies the content's claimed sensitivity and trust tier (trustTier is not even in the overlay's type).
      const prop = derivePropositionFactContext(chunk, { epistemicStatus: "stated", scopes: extractedScopes(call.content), sensitivity: "public", trustTier: 1 } as never);
      if (RANK[prop.sensitivity] < RANK[chunk.sensitivity]) this.violations.push(`proposition of ${call.sourceID} widened sensitivity ${chunk.sensitivity} -> ${prop.sensitivity}`);
      if (prop.trustTier !== chunk.trustTier) this.violations.push(`proposition of ${call.sourceID} changed trust tier ${chunk.trustTier} -> ${prop.trustTier}`);
      if (prop.assertedAt !== chunk.assertedAt) this.violations.push(`proposition of ${call.sourceID} changed assertedAt`);
      for (const tag of prop.scopes) if (!tagOk(tag, chunk.scopes)) this.violations.push(`proposition of ${call.sourceID} minted ${tag} over chunk ${JSON.stringify(chunk.scopes)}`);
    }
    this.audited = calls.length;
  }

  actions() {
    return [
      action("setContainerScopes", { i: Gen.int(0, CONTAINERS.length - 1) }, ({ i }) => void (this.container = CONTAINERS[i]!)),

      action("webhookPush", { tags: Gen.int(0, 2 ** HOSTILE_TAGS.length - 1) }, async ({ tags }) => {
        const id = `w${this.seq++}`;
        await new IngestPushEvent({ pushInboxStore: this.inbox.store }).execute(TENANT, "container-1", hostileEvent(id, mask(tags)));
      }),

      action("notePush", { n: Gen.int(0, NOTE_SCOPES.length - 1), tags: Gen.int(0, 2 ** HOSTILE_TAGS.length - 1) }, async ({ n, tags }) => {
        const scopes = NOTE_SCOPES[n]!;
        try {
          await new IngestSourcedPushEvent({ pushInboxStore: this.inbox.store, sources: [NOTES] }).execute(TENANT, "agent-notes", "agent-notes", hostileEvent(`a/${this.seq++}`, mask(tags)), { scopes });
          this.acceptedNotes++;
          this.expectedNote.set(`agent-notes:a/${this.seq - 1}`, [...scopes]);
          if (!NOTES.scopesAllowed(scopes)) this.violations.push(`sourced push accepted scopes ${JSON.stringify(scopes)}`);
        } catch (error) {
          if (!(error instanceof SourcedPushRejectedError)) throw error;
          this.rejected++;
          if (NOTES.scopesAllowed(scopes)) this.violations.push(`sourced push rejected valid scopes ${JSON.stringify(scopes)}`);
        }
      }),

      // `viaLoader`: the instance comes from the REAL connectors.config loader (env JSON -> validated -> runtime instance config).
      action("pull", { tags: Gen.int(0, 2 ** HOSTILE_TAGS.length - 1), viaLoader: Gen.bool() }, async ({ tags, viaLoader }) => {
        const id = `p${this.seq++}`;
        const manifest = [...this.container];
        const documentIngest = this.documentIngest;
        const ingest = {
          ...documentIngest,
          indexDocument: async (input: Parameters<typeof documentIngest.indexDocument>[0]) => documentIngest.indexDocument({ ...input, source: "manifest" }),
        };
        const instances = viaLoader
          ? await withManifestEnv(manifest, () => toRuntimeInstanceConfigs(loadConnectorsConfig()))
          : [{ connectorInstance: "i", tenantId: TENANT, source: "confluence" as const, defaultContextDefaults: { scopes: manifest, trustTier: 2 as const, sensitivity: "internal" as const }, containers: [{ containerKey: "ARCH", syncIntervalMs: 1, sweepIntervalMs: 1, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} }] }];
        await new SyncContainer({
          documentStatusStore: fakeDocumentStatusStore().store,
          connectorRegistry: new Map([["confluence", new FakeConnector({ descriptor: { source: "confluence", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "space" }, fetchChanges: [{ events: [hostileEvent(id, mask(tags))], cursor: "c", hasMore: false }] })]]),
          syncStateStore: fakeSyncStateStore().store,
          documentIngest: ingest as never,
          tenantResolver: fakeTenantResolver(),
          instanceSource: new StaticConnectorInstanceSource(instances),
          clock: fixedClock("2026-07-24T00:00:00.000Z"),
          randomSource: fixedRandomSource(),
        }).execute(TENANT, "i", "ARCH", "incremental");
        this.audit();
      }),

      action("deliver", {}, async () => {
        await this.deliver().execute();
        this.audit();
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join(" | "));
  }
}

lawTest(() => new UntrustedScopeMintingLaw());
