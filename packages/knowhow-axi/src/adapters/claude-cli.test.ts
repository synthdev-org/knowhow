import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { createClaudeCli } from "./claude-cli.js";

describe("createClaudeCli", () => {
  it("reports success, failure, and a missing binary", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "axi-claude-"));
    try {
      const stub = path.join(dir, "claude");
      writeFileSync(stub, '#!/bin/sh\n[ "$1" = fail ] && exit 3\necho "args:$*"\n');
      chmodSync(stub, 0o755);
      expect(await createClaudeCli(stub).run(["mcp", "get"])).toEqual({ ok: true, stdout: "args:mcp get\n" });
      expect(await createClaudeCli(stub).run(["fail"])).toMatchObject({ ok: false });
      expect(await createClaudeCli(path.join(dir, "absent")).run(["x"])).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
