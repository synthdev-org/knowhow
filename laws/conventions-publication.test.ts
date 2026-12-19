// Phase 2 law (plan-codebase-conventions.md; always runs: no database). See support/conventions-law.ts for the
// properties. The real PublishProfile and ReconcileProfiles run over in-memory ports with failure injection. The same law
// over the real DocumentIngest and Postgres is laws/db/conventions-publication.test.ts.
import { lawTest } from "@quodlex/lexlegis/vitest";

import { FakeIngest, FakeReader, InMemoryRunStore } from "../packages/conventions/src/testing/in-memory.ts";
import { PROFILE_SOURCE, profileSourceId } from "../packages/conventions/src/domain/profile-identity.ts";
import { CONTAINERS, ConventionsLaw } from "./support/conventions-law.ts";

const TENANT = "t-conventions";

class ConventionsPublicationLaw extends ConventionsLaw {
  protected async world() {
    const ingest = new FakeIngest();
    const reader = new FakeReader();
    return {
      tenantId: TENANT,
      ingest,
      reader,
      store: new InMemoryRunStore(),
      setSensitivity: async (i: number, level: "public" | "internal" | "restricted" | "confidential") => reader.set(CONTAINERS[i]!.repo, CONTAINERS[i]!.branch, level),
      profile: async (i: number) => {
        const d = ingest.get(TENANT, PROFILE_SOURCE, profileSourceId(CONTAINERS[i]!.repo, CONTAINERS[i]!.branch));
        return d ? { sensitivity: d.contextDefaults.sensitivity, content: d.content } : null;
      },
    };
  }
}

lawTest(() => new ConventionsPublicationLaw());
