import type { AuditAdminPort } from "@knowhow/tier1-ports";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { guardAuditAdmin } from "./audit-admin-guard.js";

const UNAVAILABLE = { ok: false, reason: "unavailable" };
const port = (over: Partial<Record<keyof AuditAdminPort, unknown>>): AuditAdminPort => ({ ...over }) as unknown as AuditAdminPort;

describe("guardAuditAdmin", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("passes a real answer and its arguments through", async () => {
    const status = vi.fn(() => Promise.resolve({ ok: true, status: { backlog: 1, parkedRanges: 0 } }));

    expect(await guardAuditAdmin(port({ status })).status("t1")).toEqual({ ok: true, status: { backlog: 1, parkedRanges: 0 } });
    expect(status).toHaveBeenCalledWith("t1");
  });

  it("answers unavailable for a rejection and a synchronous throw", async () => {
    const guarded = guardAuditAdmin(port({ status: () => Promise.reject(new Error("x")), getSiem: () => { throw new Error("y"); } }));

    expect(await guarded.status("t")).toEqual(UNAVAILABLE);
    expect(await guarded.getSiem("t")).toEqual(UNAVAILABLE);
  });

  it("answers unavailable when the call hangs past the budget", async () => {
    const guarded = guardAuditAdmin(port({ status: () => new Promise(() => undefined) }), { timeoutMs: 100 });

    const answer = guarded.status("t");
    await vi.advanceTimersByTimeAsync(100);

    expect(await answer).toEqual(UNAVAILABLE);
  });
});
