// Port interfaces owned by wiki/domain (architecture rule 3) for Phase 5 of
// docs/plans/plan-complete-wiki.md. **Fixes a `plan-review` blocking
// finding, pass 2**: the first revision left `RunConfluenceExport` depending
// directly on the concrete write-client/page-map-store classes, which would
// have forced its own tests to mock same-module concrete types (the
// identical rule-testing rule 4 violation pass 1 already found and fixed
// once, for `Search`, silently reintroduced here). `RunConfluenceExport`
// (app/run-confluence-export.ts) depends on both ports below as injected
// dependencies, exactly the seam `run-confluence-export.test.ts` fakes.
//
// Two ports:
//   - `ConfluenceWriteClient` — secondary/driven port. `adapters/export/
//     confluence/confluence-write-client.ts`'s concrete `ConfluenceWriteClient`
//     class (Phase 5a) already implements exactly this shape structurally —
//     see that file's own header comment: "A future phase's
//     ConfluenceWriteClient domain port ... will describe this class's
//     public shape as an interface RunConfluenceExport depends on; this
//     class already implements exactly that shape ... so wiring it up later
//     is additive." Deliberately the SAME name as the concrete adapter class
//     (an exception to architecture rule 3's `Postgres`-prefix naming
//     example) — that file's own header comment records this as the
//     intended design, and nothing ever imports both the type and the class
//     into the same scope under one identifier (the composition root, a
//     later phase, imports the class as a value; RunConfluenceExport only
//     ever imports this interface as a type).
//   - `ConfluenceExportPageMapStore` — secondary/driven port, owned by
//     wiki/domain, implemented by `adapters/postgres/
//     pg-confluence-export-page-map-store.ts` (this same phase) against the
//     real `wiki.confluence_export_page_map` table (architecture rule 11 —
//     wiki/ is this table's sole data owner). `deleteAllForTenant` is what
//     Phase 4's destination-change cleanup calls through `wiki/app`'s
//     `UpdateConfluenceExportConfig`, never a direct adapter call.
//
// Also declares the small factory shape `RunConfluenceExport` needs to turn
// one tenant's decrypted config into a `ConfluenceWriteClient` instance.
// The concrete `ConfluenceWriteClient` class bakes `baseUrl`/`apiToken` into
// its OWN constructor (single-tenant-scoped by construction — see that
// file), so one shared instance cannot serve every tenant `RunConfluenceExport`
// walks; a factory lets the composition root (a later phase) own the actual
// `new ConfluenceWriteClient(...)` call (architecture rule 5 — business
// logic never constructs its own infrastructure) while `RunConfluenceExport`
// itself only ever depends on the `ConfluenceWriteClient` port shape.

/** `ConfluenceWriteClient`'s own return shape for a page's identity +
 *  optimistic-concurrency version — the same shape the concrete adapter
 *  class (confluence-write-client.ts) already returns from every method. */
export interface ConfluencePageRef {
  readonly id: string;
  readonly version: number;
}

/** Secondary/driven port — see this file's header comment for the naming
 *  note. Signatures match confluence-write-client.ts's concrete class
 *  exactly (`findPageByTitle`/`createPage`/`updatePage`). */
export interface ConfluenceWriteClient {
  /** Confluence-space-scoped title lookup — used both as the "does a
   *  same-titled page already exist" safety net before a first `createPage`,
   *  and as the 409-recovery re-sync lookup (run-confluence-export.ts). Null
   *  when no page in `spaceKey` currently has `title`. */
  findPageByTitle(spaceKey: string, title: string): Promise<ConfluencePageRef | null>;

  createPage(spaceKey: string, parentId: string, title: string, storageHtml: string): Promise<ConfluencePageRef>;

  /** Optimistic-concurrency update — `version` must be the page's CURRENT
   *  Confluence version or this rejects with a `version_conflict`-classified
   *  error (classify-confluence-write-error.ts), never silently overwriting
   *  a human's more-recent edit. */
  updatePage(pageId: string, title: string, storageHtml: string, version: number): Promise<ConfluencePageRef>;
}

/** The per-tenant destination/credential `RunConfluenceExport` resolves
 *  (decrypted `apiToken`, never the ciphertext) before constructing a
 *  `ConfluenceWriteClient` for that tenant's run — see
 *  `CreateConfluenceWriteClient`'s own doc comment below. */
export interface ConfluenceWriteClientConfig {
  readonly baseUrl: string;
  readonly apiToken: string;
}

/**
 * Constructs a `ConfluenceWriteClient` scoped to one tenant's destination/
 * credential. A factory, not a single shared instance — see this file's
 * header comment for why the concrete adapter class cannot be shared across
 * tenants. Implemented at the composition root (a later phase) as
 * `(config) => new ConfluenceWriteClient({ ...config, isAllowedBaseUrl,
 * timeoutMs, fetchImpl })`; `run-confluence-export.test.ts` fakes this as a
 * plain function returning one fixed fake `ConfluenceWriteClient`.
 */
export type CreateConfluenceWriteClient = (config: ConfluenceWriteClientConfig) => ConfluenceWriteClient;

/** One tenant's durable wiki-page -> Confluence-page mapping, as persisted
 *  in `wiki.confluence_export_page_map` (migrations/0007). */
export interface ConfluenceExportPageMapRecord {
  readonly tenantId: string;
  readonly wikiPageId: string;
  readonly confluencePageId: string;
  readonly confluenceVersion: number;
  readonly lastSyncedAt: string;
}

/** `ConfluenceExportPageMapStore.upsert`'s own input shape — a full
 *  replacement of the mutable fields (mirrors this module's other
 *  `Upsert*`/`Insert*` port-input convention), never a partial patch.
 *  `lastSyncedAt` is DB-stamped (`DEFAULT now()`, re-stamped on every
 *  upsert), never caller-supplied. */
export interface UpsertConfluenceExportPageMapInput {
  readonly tenantId: string;
  readonly wikiPageId: string;
  readonly confluencePageId: string;
  readonly confluenceVersion: number;
}

/** Secondary/driven port, owned by wiki/domain — see this file's header
 *  comment. `RunConfluenceExport` depends on the whole port (`get`/`upsert`);
 *  `UpdateConfluenceExportConfig`'s destination-change cleanup depends only
 *  on `Pick<ConfluenceExportPageMapStore, "deleteAllForTenant">`. */
export interface ConfluenceExportPageMapStore {
  /** Null when this wiki page has never been exported (or was exported
   *  before the tenant's destination last changed and the map was cleared —
   *  see `deleteAllForTenant`'s own doc comment). */
  get(tenantId: string, wikiPageId: string): Promise<ConfluenceExportPageMapRecord | null>;

  /** Insert-or-replace keyed on `(tenantId, wikiPageId)` — the table's own
   *  primary key (migrations/0007). Called after every successful
   *  `createPage`/`updatePage`/adopting `findPageByTitle` hit, always with
   *  the version the write client's response just returned. */
  upsert(input: UpsertConfluenceExportPageMapInput): Promise<ConfluenceExportPageMapRecord>;

  /** Clears every mapped page for a tenant — called by
   *  `UpdateConfluenceExportConfig` (Phase 4's destination-change cleanup,
   *  delivered in this phase per that use case's own "Sequencing note")
   *  whenever `baseUrl`/`spaceKey`/`rootPageId` actually changes: the old
   *  map's `confluencePageId`s point at pages in the OLD destination, so
   *  keeping them around would make the next run misinterpret unrelated
   *  pages in the new destination as already-tracked. Safe to call on a
   *  tenant with no mapped pages at all (deletes zero rows, architecture
   *  rule 12 — idempotent/safe to retry). */
  deleteAllForTenant(tenantId: string): Promise<void>;
}
