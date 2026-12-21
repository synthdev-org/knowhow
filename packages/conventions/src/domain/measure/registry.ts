// The one explicit, sorted list of measure modules (plan-conventions-pattern-catalog.md Phase 1, deliverable 4). Edited ONLY by the
// serial integration step after a wave, one `import` and one entry per module, sorted by id, never by a wave agent. A filesystem test
// (`registry.test.ts`) fails when a `domain/measure/*.ts` module file exists but is not listed here. Every module is `experimental`
// (hidden from the published default) until the Phase 7 gate records a pass and flips its `status` in the same commit.
import { adrContentModule } from "./adr-content.js";
import { configLayoutModule } from "./config-layout.js";
import { docsConventionsModule } from "./docs-conventions.js";
import { errorTypesModule } from "./error-types.js";
import { externalDepsModule } from "./external-deps.js";
import { featureSlicesModule } from "./feature-slices.js";
import { implementersModule } from "./implementers.js";
import { infraModule } from "./infra.js";
import { libraryUseModule } from "./library-use.js";
import { migrationsModule } from "./migrations.js";
import { namingModule } from "./naming.js";
import { packageTopologyModule } from "./package-topology.js";
import { rolesModule } from "./roles.js";
import { serverlessModule } from "./serverless.js";
import { testLayoutModule } from "./test-layout.js";
import { transactionsModule } from "./transactions.js";
import { useCasesModule } from "./use-cases.js";
import type { ClaimTemplate, MeasureModule } from "./module.js";

export const MEASURE_MODULES: readonly MeasureModule[] = [
  adrContentModule,
  configLayoutModule,
  docsConventionsModule,
  errorTypesModule,
  externalDepsModule,
  featureSlicesModule,
  implementersModule,
  infraModule,
  libraryUseModule,
  migrationsModule,
  namingModule,
  packageTopologyModule,
  rolesModule,
  serverlessModule,
  testLayoutModule,
  transactionsModule,
  useCasesModule,
];

/** Every registered module's templates in module-id order, whatever its status (a hidden module simply emits no items). */
export const registryTemplates = (modules: readonly MeasureModule[] = MEASURE_MODULES): ClaimTemplate[] => modules.flatMap((m) => [...m.templates]);
