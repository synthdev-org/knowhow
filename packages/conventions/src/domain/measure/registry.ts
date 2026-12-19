// The one explicit, sorted list of measure modules (plan-conventions-pattern-catalog.md Phase 1, deliverable 4). Edited ONLY by the
// serial integration step after a wave, one `import` and one entry per module, sorted by id, never by a wave agent. A filesystem test
// (`registry.test.ts`) fails when a `domain/measure/*.ts` module file exists but is not listed here. Initially empty.
import type { ClaimTemplate, MeasureModule } from "./module.js";

export const MEASURE_MODULES: readonly MeasureModule[] = [];

/** Every registered module's templates in module-id order, whatever its status (a hidden module simply emits no items). */
export const registryTemplates = (modules: readonly MeasureModule[] = MEASURE_MODULES): ClaimTemplate[] => modules.flatMap((m) => [...m.templates]);
