// ApproveStructureChange — spec-wiki.md "Structure review" step 5; FR6
// (redirect-on-retire, SAME transaction, hard requirement) + FR13 (an
// approved overload split creates its hub page in the SAME transaction).
// Computes the FULL `ApproveStructureChangeInput` (every page write +
// every retired-slug redirect the stored `diff` implies) and hands it to
// `StructureStore.approveStructureChange` in ONE call — this is what makes
// "same transaction" enforceable at the adapter layer (a single call the
// Postgres adapter can wrap in one `BEGIN`/`COMMIT`) rather than something
// this use case would have to coordinate itself across separate calls
// (domain/dtos.ts's `ApproveStructureChangeInput` doc comment explains this
// exact reasoning).
//
// Redirect target: an entry's `retiredSlugs` (see reconcile-structure.ts)
// always names the SAME entry's own `page.slug` as the new landing slug —
// the merged/hub page that ties the retiring slug(s) to their replacement.
import type { ApproveStructureChangeInput, RedirectWrite, StructureChangeProposalRecord } from "../domain/dtos.js";
import type { StructureStore } from "../domain/ports.js";
import { ProposalNotFoundError, ProposalNotPendingError } from "./errors.js";

export interface ApproveStructureChangeDeps {
  structureStore: StructureStore;
}

export class ApproveStructureChange {
  constructor(private readonly deps: ApproveStructureChangeDeps) {}

  async execute(tenantID: string, proposalID: string, reviewedBy: string): Promise<StructureChangeProposalRecord> {
    const proposal = await this.deps.structureStore.getProposal(tenantID, proposalID);
    if (proposal === null) {
      throw new ProposalNotFoundError(proposalID);
    }
    if (proposal.status !== "pending") {
      throw new ProposalNotPendingError(proposalID, proposal.status);
    }

    const pages = proposal.diff.entries.map((entry) => entry.page);
    // A slug another entry in this same diff (re)creates as a live page is not retired: a redirect
    // from it would shadow the live page (wiki_structure_lifecycle law, seed 3650643060046681042).
    const liveSlugs = new Set(pages.map((page) => page.slug));
    const redirects: RedirectWrite[] = proposal.diff.entries.flatMap((entry) =>
      (entry.retiredSlugs ?? [])
        .filter((oldSlug) => !liveSlugs.has(oldSlug))
        .map((oldSlug): RedirectWrite => ({ oldSlug, newSlug: entry.page.slug })),
    );
    // Every source page a merge/split absorbs must stop existing as a live,
    // separately-published row in the SAME transaction — otherwise it keeps
    // answering its own (now "retired") slug directly, the redirect above is
    // never reached, and it keeps showing up in the sidebar next to its
    // replacement (see ApproveStructureChangeInput.retiredPageIds doc comment).
    const retiredPageIds = [...new Set(proposal.diff.entries.flatMap((entry) => entry.previousPageIds ?? []))];

    const input: ApproveStructureChangeInput = { proposalId: proposalID, reviewedBy, pages, redirects, retiredPageIds };
    return this.deps.structureStore.approveStructureChange(tenantID, input);
  }
}
