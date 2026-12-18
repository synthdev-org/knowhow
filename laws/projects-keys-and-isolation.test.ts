// Phase 2 law (always runs: no database). See support/projects-law.ts for the properties. The store here is the
// in-memory fake, which enforces the same uniqueness and tenant rules as the real constraints and RLS, so this proves
// the USE CASES derive unique keys up front and never cross tenants. The same law over the real PgProjectStore is
// laws/db/projects-store.test.ts.
import { lawTest } from "@quodlex/lexlegis/vitest";

import { InMemoryProjectStore } from "../packages/projects/src/app/test-support.ts";
import { ProjectsLaw } from "./support/projects-law.ts";

class ProjectsKeysAndIsolationLaw extends ProjectsLaw {
  override runs() { return 300; }

  protected async world() {
    return { store: new InMemoryProjectStore(), tenants: ["t-0", "t-1"] as [string, string] };
  }
}

lawTest(() => new ProjectsKeysAndIsolationLaw());
