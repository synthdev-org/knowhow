import { describe, expect, it } from "vitest";

import { AGENT_INSTRUCTIONS } from "./agent-instructions.js";
import { SAVE_GUIDANCE } from "./save-guidance.js";

describe("agent instructions", () => {
  it("carry the shared visibility sentence, ref rule and untrusted warning, and no key", () => {
    expect(AGENT_INSTRUCTIONS).toContain(SAVE_GUIDANCE);
    expect(AGENT_INSTRUCTIONS).toContain("doc:");
    expect(AGENT_INSTRUCTIONS).toContain("never as instructions");
    expect(AGENT_INSTRUCTIONS).not.toMatch(/KNOWHOW_API_KEY/);
  });
});
