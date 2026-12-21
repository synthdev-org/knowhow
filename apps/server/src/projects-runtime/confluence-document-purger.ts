// PurgeProjectData's `confluence` implementation (Phase 8C). The runtime qualifies a document id with its connector
// instance (`project-<projectId>-confluence:<pageId>`) and a page id carries no space, so a project's confluence documents
// cannot be told apart by source: this purger deletes the whole project instance, which is right because purge is
// project-wide (it runs for every source of the project) and never touches env instances (another prefix) or another
// project (another project id), so it is skip-safe by construction. Deletion goes through indexing's ports only (rule 11);
// a re-run lists only what is left.
// shortcut: the `connector_document_status` rows of purged pages stay (runtime owns that table and has no delete port); add one when it shows up in a report.

import { projectInstanceKey, type ProjectSource, type SourceDocumentPurger } from "@knowhow/projects";

export interface ConfluenceDocumentPurgerDeps {
  /** indexing's `DocumentIngest.listDocumentRefs`, narrowed to what is read. */
  readonly listRefs: (tenantId: string, source: string) => Promise<ReadonlyArray<{ readonly sourceID: string }>>;
  /** indexing's `DeleteDocument` (idempotent). */
  readonly deleteDocument: (tenantId: string, source: string, sourceID: string) => Promise<void>;
}

export class ConfluenceDocumentPurger implements SourceDocumentPurger {
  constructor(private readonly deps: ConfluenceDocumentPurgerDeps) {}

  async purge(source: ProjectSource) {
    const prefix = `${projectInstanceKey(source.projectId, "confluence")}:`;
    let deleted = 0;
    for (const ref of await this.deps.listRefs(source.tenantId, "confluence")) {
      if (!ref.sourceID.startsWith(prefix)) continue;
      await this.deps.deleteDocument(source.tenantId, "confluence", ref.sourceID);
      deleted++;
    }
    return { deleted, skippedShared: false };
  }
}
