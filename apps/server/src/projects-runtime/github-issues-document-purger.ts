// PurgeProjectData's `github` (issues/PRs) implementation (Phase 8D). The runtime qualifies every document id with its
// connector instance (`project-<projectId>-github:<owner/repo>#<type>/<n>`), so a project source's documents are exactly
// those under its own project instance and repository: env-declared containers (another instance prefix) and other
// projects' sources (another project id) can never match, which makes this skip-safe by construction. Deletion goes through
// indexing's ports only (rule 11) and a re-run lists only what is left.

import { projectInstanceKey, type ProjectSource, type SourceDocumentPurger } from "@knowhow/projects";

export interface GitHubIssuesDocumentPurgerDeps {
  /** indexing's `DocumentIngest.listDocumentRefs`, narrowed to what is read. */
  readonly listRefs: (tenantId: string, source: string) => Promise<ReadonlyArray<{ readonly sourceID: string }>>;
  /** indexing's `DeleteDocument` (idempotent). */
  readonly deleteDocument: (tenantId: string, source: string, sourceID: string) => Promise<void>;
}

export class GitHubIssuesDocumentPurger implements SourceDocumentPurger {
  constructor(private readonly deps: GitHubIssuesDocumentPurgerDeps) {}

  async purge(source: ProjectSource) {
    // `#` ends the repository part, so `acme/widgets` never matches `acme/widgets-extra`.
    const prefix = `${projectInstanceKey(source.projectId, "github")}:${source.containerKey}#`;
    let deleted = 0;
    for (const ref of await this.deps.listRefs(source.tenantId, "github")) {
      if (!ref.sourceID.startsWith(prefix)) continue;
      await this.deps.deleteDocument(source.tenantId, "github", ref.sourceID);
      deleted++;
    }
    return { deleted, skippedShared: false };
  }
}
