// Source guard (same technique as indexing-policy-sources-guard.test.ts): the composition root must hand the
// reserved agent-notes container ref to the webhook admin, or a tenant admin could create a webhook container named
// like it (spec-agent-notes.md D2). main.ts is too large to boot in a unit test, so the wiring is asserted textually.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

describe("main.ts reserved-ref wiring", () => {
  it("passes the agent-notes container ref to WebhookContainerAdminService", () => {
    const main = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "main.ts"), "utf8");
    const call = /new WebhookContainerAdminService\(\{[^}]*\}\)/s.exec(main)?.[0] ?? "";
    expect(call).toContain("reservedContainerRefs: [agentNotesSourcedPushSource.containerRef]");
  });
});
