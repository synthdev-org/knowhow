// GetStructureTree — WikiContent's navigation use case (FR2: "Compute
// sidebar/category structure from wiki.page — no hand-authored nav config").
// Pure structure, no search/app call needed (plan-phase-6.md item 2 of
// wiki/'s five GetPage/... use cases).
import type { StructureTree } from "../domain/dtos.js";
import type { StructureStore } from "../domain/ports.js";
import type { QueryContext } from "./ports.js";
import { buildStructureTree } from "./structure-tree.js";

export interface GetStructureTreeDeps {
  structureStore: StructureStore;
}

export class GetStructureTree {
  constructor(private readonly deps: GetStructureTreeDeps) {}

  async execute(queryContext: QueryContext): Promise<StructureTree> {
    const pages = await this.deps.structureStore.listPages(queryContext.tenantId);
    return buildStructureTree(pages);
  }
}
