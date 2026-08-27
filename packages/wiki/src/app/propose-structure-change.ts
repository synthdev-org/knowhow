// ProposeStructureChange (FR11) — an on-demand create/rename/merge/split
// trigger, "the same use case ReconcileStructure calls internally"
// (spec-wiki.md "Manual structure overrides") — a different TRIGGER for the
// same review gate, not a new gate. A maintainer (or maintainer-facing admin
// tool, out of this stage's scope) has already decided the `StructureDiff`
// it wants reviewed; this use case's only job is to write it as an ordinary
// `pending` proposal, exactly like `ReconcileStructure`'s own final step.
import type { StructureChangeProposalRecord, StructureDiff } from "../domain/dtos.js";
import type { StructureStore } from "../domain/ports.js";

export interface ProposeStructureChangeDeps {
  structureStore: StructureStore;
}

export class ProposeStructureChange {
  constructor(private readonly deps: ProposeStructureChangeDeps) {}

  async execute(tenantID: string, diff: StructureDiff): Promise<StructureChangeProposalRecord> {
    return this.deps.structureStore.createProposal(tenantID, { diff });
  }
}
