// R26: one source class throwing is isolated; the rest of the harvest is unaffected and the failure names only the class.
import { describe, expect, it, vi } from "vitest";

vi.mock("./extract-config.js", async (orig) => ({ ...(await orig<typeof import("./extract-config.js")>()), extractEslint: () => { throw new Error("boom with CANARYsecret"); } }));

import { harvestRules } from "./harvest.js";

describe("per-class failure isolation (R26)", () => {
  it("a throwing class is reported by name only and the others still harvest", () => {
    const r = harvestRules(
      [
        { path: "eslint.config.js", content: "export default [];" },
        { path: "tsconfig.json", content: '{\n "strict": true\n}' },
      ],
      { includeExperimental: true, explain: true },
    );
    expect(r.failedClasses).toEqual(["eslint"]);
    expect(r.units.map((u) => u.sourceClass)).toEqual(["tsconfig"]);
    expect(JSON.stringify(r)).not.toContain("CANARYsecret");
  });
});
