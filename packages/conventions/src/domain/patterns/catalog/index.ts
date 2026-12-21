// The pattern catalog: the plan's signature table, one file per pattern, listed in id order. Subsumption DAG (data, on the signatures):
// clean-onion -> hexagonal -> layered; multi-deployable contradicts modular-monolith; the rest are independent. No exclusive group.
import type { PatternSignature } from "../engine.js";
import { cleanOnionPattern } from "./clean-onion.js";
import { decoratorWrapperPattern } from "./decorator-wrapper.js";
import { hexagonalPattern } from "./hexagonal.js";
import { layeredPattern } from "./layered.js";
import { modularMonolithPattern } from "./modular-monolith.js";
import { multiDeployablePattern } from "./multi-deployable.js";
import { mvcPattern } from "./mvc.js";
import { packagePerModulePattern } from "./package-per-module.js";
import { pluginMicrokernelPattern } from "./plugin-microkernel.js";
import { repositoryPattern } from "./repository.js";
import { serverlessPattern } from "./serverless.js";
import { strategyAdapterPattern } from "./strategy-adapter.js";
import { useCaseClassesPattern } from "./use-case-classes.js";
import { verticalSlicePattern } from "./vertical-slice.js";

export const PATTERN_CATALOG: readonly PatternSignature[] = [
  cleanOnionPattern, decoratorWrapperPattern, hexagonalPattern, layeredPattern, modularMonolithPattern, multiDeployablePattern, mvcPattern,
  packagePerModulePattern, pluginMicrokernelPattern, repositoryPattern, serverlessPattern, strategyAdapterPattern, useCaseClassesPattern, verticalSlicePattern,
].sort((a, b) => (a.id < b.id ? -1 : 1));
