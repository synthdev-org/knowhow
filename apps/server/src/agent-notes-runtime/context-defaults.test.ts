import { describe, expect, it, vi } from "vitest";

import { withAgentNotesContextDefaults } from "./context-defaults.js";

const WEBHOOK = { scopes: ["project:x"], trustTier: 1 as const, sensitivity: "restricted" as const };

describe("withAgentNotesContextDefaults (D2 reserved-ref branch)", () => {
  it("returns the notes defaults for the reserved ref without consulting the webhook lookup", async () => {
    const webhook = vi.fn(async () => WEBHOOK);
    const d = await withAgentNotesContextDefaults(webhook)("agent-notes");
    expect(d).toEqual({ scopes: ["note:_"], trustTier: 3, sensitivity: "internal" });
    expect(webhook).not.toHaveBeenCalled();
  });

  it("returns the same note:_ defaults for the belief ref", async () => {
    const webhook = vi.fn(async () => WEBHOOK);
    expect(await withAgentNotesContextDefaults(webhook)("agent-beliefs")).toEqual({ scopes: ["note:_"], trustTier: 3, sensitivity: "internal" });
    expect(webhook).not.toHaveBeenCalled();
  });

  it("never grants global or project scope and returns a fresh object each time (no shared mutable state)", async () => {
    const f = withAgentNotesContextDefaults(async () => WEBHOOK);
    const a = await f("agent-notes");
    a.scopes.push("global");
    expect((await f("agent-notes")).scopes).toEqual(["note:_"]);
  });

  it.each(["9b2f0c1e-1111-4222-8333-444455556666", "agent-notes2", "Agent-Notes", "", " agent-notes"])("webhook branch unchanged for %j: delegates with the same ref and returns its result verbatim", async (ref) => {
    const webhook = vi.fn(async () => WEBHOOK);
    expect(await withAgentNotesContextDefaults(webhook)(ref)).toBe(WEBHOOK);
    expect(webhook).toHaveBeenCalledWith(ref);
  });

  it("propagates a webhook lookup failure (no silent fallback to notes defaults)", async () => {
    await expect(withAgentNotesContextDefaults(async () => Promise.reject(new Error("no container")))("some-ref")).rejects.toThrow("no container");
  });
});
