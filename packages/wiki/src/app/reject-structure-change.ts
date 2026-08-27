// RejectStructureChange — spec-wiki.md "Structure review" step 5: marks the
// proposal `rejected`; applies nothing to `wiki.page`/`wiki.redirect`.
import type { StructureChangeProposalRecord } from "../domain/dtos.js";
import type { StructureStore } from "../domain/ports.js";
import { ProposalNotFoundError, ProposalNotPendingError } from "./errors.js";

export interface RejectStructureChangeDeps {
  structureStore: StructureStore;
}

export class RejectStructureChange {
  constructor(private readonly deps: RejectStructureChangeDeps) {}

  async execute(tenantID: string, proposalID: string, reviewedBy: string): Promise<StructureChangeProposalRecord> {
    const proposal = await this.deps.structureStore.getProposal(tenantID, proposalID);
    if (proposal === null) {
      throw new ProposalNotFoundError(proposalID);
    }
    if (proposal.status !== "pending") {
      throw new ProposalNotPendingError(proposalID, proposal.status);
    }
    return this.deps.structureStore.rejectStructureChange(tenantID, proposalID, reviewedBy);
  }
}
