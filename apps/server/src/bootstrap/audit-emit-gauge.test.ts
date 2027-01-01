import { AUDIT_MAX_IN_FLIGHT } from "@knowhow/accounts";
import type { Meter, ObservableResult } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";

import { registerAuditEmitInFlightGauge } from "./audit-emit-gauge.js";

describe("registerAuditEmitInFlightGauge", () => {
  it("observes the emitter's held slots with no labels each time it is read", () => {
    const callbacks: Array<(r: ObservableResult) => void> = [];
    const names: string[] = [];
    const descriptions: string[] = [];
    const meter = { createObservableGauge: (name: string, o: { description: string }) => (names.push(name), descriptions.push(o.description), { addCallback: (cb: (r: ObservableResult) => void) => void callbacks.push(cb) }) } as unknown as Meter;
    const emitter = { inFlightSlots: 3 };
    registerAuditEmitInFlightGauge(meter, emitter);

    const seen: Array<[number, unknown]> = [];
    const read = () => callbacks[0]!({ observe: (v: number, a?: unknown) => void seen.push([v, a]) } as ObservableResult);
    read();
    emitter.inFlightSlots = 0;
    read();

    expect(names).toEqual(["knowhow.accounts.audit.emit.in_flight"]);
    expect(descriptions[0]).toContain(`cap: ${AUDIT_MAX_IN_FLIGHT})`);
    expect(seen).toEqual([[3, undefined], [0, undefined]]);
  });
});
