// Phase 4 laws (always run: no database). Properties in support/conventions-generation-law.ts.
import { lawTest } from "@quodlex/lexlegis/vitest";

import { ConventionsGenerationLaw } from "./support/conventions-generation-law.ts";

lawTest(() => new ConventionsGenerationLaw());
