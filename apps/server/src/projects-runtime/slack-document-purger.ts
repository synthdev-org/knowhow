// PurgeProjectData's `slack` implementation (Phase 8B). The runtime qualifies every document id with its connector instance
// (`project-<projectId>-slack:<channel>:<ts-or-bucket>`), so a project source's documents are exactly those under its own
// project instance and channel: env-declared containers (another instance prefix) and other projects' sources (another
// project id) can never match, which is what makes this skip-safe by construction. Deletion goes through indexing's ports
// only (rule 11) and a re-run lists only what is left.

import { projectInstanceKey, type ProjectSource, type SourceDocumentPurger } from "@knowhow/projects";

export interface SlackDocumentPurgerDeps {
  /** indexing's `DocumentIngest.listDocumentRefs`, narrowed to what is read. */
  readonly listRefs: (tenantId: string, source: string) => Promise<ReadonlyArray<{ readonly sourceID: string }>>;
  /** indexing's `DeleteDocument` (idempotent). */
  readonly deleteDocument: (tenantId: string, source: string, sourceID: string) => Promise<void>;
}

export class SlackDocumentPurger implements SourceDocumentPurger {
  constructor(private readonly deps: SlackDocumentPurgerDeps) {}

  async purge(source: ProjectSource) {
    const prefix = `${projectInstanceKey(source.projectId, "slack")}:${source.containerKey}:`;
    let deleted = 0;
    for (const ref of await this.deps.listRefs(source.tenantId, "slack")) {
      if (!ref.sourceID.startsWith(prefix)) continue;
      await this.deps.deleteDocument(source.tenantId, "slack", ref.sourceID);
      deleted++;
    }
    return { deleted, skippedShared: false };
  }
}
