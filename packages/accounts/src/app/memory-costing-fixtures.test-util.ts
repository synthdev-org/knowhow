import { DEFAULT_MEMORY_COSTING, type MemoryCostingView } from "@knowhow/indexing";

export const view = (over: Partial<MemoryCostingView> = {}): MemoryCostingView => ({
  ...DEFAULT_MEMORY_COSTING,
  isDefault: true,
  lastRunAt: null,
  lastStopReason: null,
  lastRunNotesProcessed: null,
  ...over,
});
