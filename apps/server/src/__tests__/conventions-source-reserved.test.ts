// Plan Phase 2 / Phase 2 law: no caller path other than conventions/ can produce `source = 'conventions'`.
// Every DocumentIngest writer outside conventions/ stamps a fixed source literal: the pull connectors declare theirs
// in their connector file, and push ingestion stamps "webhook" (never a payload or admin-supplied value). This test
// is the drift alarm: a connector that declared the reserved source, or a runtime that took it from input, fails it.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PROFILE_SOURCE } from "@knowhow/conventions";
import { describe, expect, it } from "vitest";

const PACKAGES = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../packages/connectors");

describe("source 'conventions' is reserved to conventions/", () => {
  it("no connector declares it, and push ingestion stamps a fixed literal", () => {
    const declared: string[] = [];
    for (const dir of readdirSync(PACKAGES)) {
      const adapters = path.join(PACKAGES, dir, "src/adapters");
      let files: string[];
      try {
        files = readdirSync(adapters).filter((f) => f.endsWith("-connector.ts"));
      } catch {
        continue;
      }
      for (const file of files) {
        const match = /^\s*source: "([^"]+)",/m.exec(readFileSync(path.join(adapters, file), "utf-8"));
        if (match) declared.push(match[1]);
      }
    }
    expect(declared.length).toBeGreaterThanOrEqual(5);
    expect(declared).not.toContain(PROFILE_SOURCE);
    const push = readFileSync(path.join(PACKAGES, "runtime/src/app/ingest-push-event.ts"), "utf-8");
    expect(push).toMatch(/const WEBHOOK_PUSH_SOURCE = "webhook";/);
    expect(push).toMatch(/source: WEBHOOK_PUSH_SOURCE,/);
  });
});
