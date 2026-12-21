// PurgeProjectData's `code` implementation (plan-project-onboarding.md Phase 6). Documents are keyed by the repo LABEL +
// branch (`repo:branch:path`), not by container key, so two sources with the same label+branch share documents. A source
// that shares them with any other project's source, or with an env-declared container, is skipped rather than purged:
// deleting them would take another project's content. Enumeration and deletion go through indexing's ports only (rule 11).

import type { ProjectSource, SourceDocumentPurger } from "@knowhow/projects";

export interface CodeDocumentPurgerDeps {
  /** indexing's `DocumentStore.listCodeContainerFiles`, narrowed to what is read. */
  readonly listFiles: (tenantId: string, repo: string, branch: string) => Promise<ReadonlyArray<{ readonly sourceID: string }>>;
  /** indexing's `DeleteDocument` (idempotent). */
  readonly deleteDocument: (tenantId: string, source: string, sourceID: string) => Promise<void>;
  /** Does an operator-declared (env) code container of this tenant use the same repo label + branch. */
  readonly envShares: (tenantId: string, repo: string, branch: string) => boolean;
}

export class CodeDocumentPurger implements SourceDocumentPurger {
  constructor(private readonly deps: CodeDocumentPurgerDeps) {}

  async purge(source: ProjectSource, otherSources: readonly ProjectSource[]) {
    const { repo, branch } = source.config;
    if (typeof repo !== "string" || typeof branch !== "string") return { deleted: 0, skippedShared: true };
    const shared =
      this.deps.envShares(source.tenantId, repo, branch) ||
      otherSources.some((o) => o.tenantId === source.tenantId && o.config.repo === repo && o.config.branch === branch);
    if (shared) return { deleted: 0, skippedShared: true };

    // A re-run lists only what is left, so an interrupted purge resumes where it stopped.
    let deleted = 0;
    for (const file of await this.deps.listFiles(source.tenantId, repo, branch)) {
      await this.deps.deleteDocument(source.tenantId, "code", file.sourceID);
      deleted++;
    }
    return { deleted, skippedShared: false };
  }
}
