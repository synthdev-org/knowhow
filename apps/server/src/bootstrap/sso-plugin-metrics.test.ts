import { describe, expect, it } from "vitest";
import type { Meter } from "@opentelemetry/api";

import { MAX_INSTRUMENTS, MAX_LABEL_KEYS, MAX_LABEL_VALUE_LENGTH, MAX_SERIES_PER_COUNTER, makePluginCounter, registerSsoPluginInfo } from "./sso-plugin-metrics.js";

function fakeMeter() {
  const adds: Array<[string, Record<string, string> | undefined]> = [];
  const gauges: Array<[string, Record<string, string> | undefined, number]> = [];
  const meter = {
    createCounter: (name: string) => ({ add: (_v: number, a?: Record<string, string>) => void adds.push([name, a]) }),
    createObservableGauge: (name: string) => ({ addCallback: (cb: (r: { observe: (v: number, a?: Record<string, string>) => void }) => void) => cb({ observe: (v, a) => void gauges.push([name, a, v]) }) }),
  } as unknown as Meter;
  return { meter, adds, gauges };
}

describe("makePluginCounter", () => {
  it("prefixes the name and drops a trailing _total", () => {
    const m = fakeMeter();
    const counter = makePluginCounter(m.meter);
    counter("login_total", { outcome: "ok" });
    counter("load");
    expect(m.adds).toEqual([["knowhow.sso.plugin.login", { outcome: "ok" }], ["knowhow.sso.plugin.load", undefined]]);
  });

  it("drops an invalid name and reports why", () => {
    const m = fakeMeter();
    const drops: string[] = [];
    makePluginCounter(m.meter, (r) => void drops.push(r))("Bad Name!");
    expect(m.adds).toEqual([]);
    expect(drops).toEqual(["invalid_name"]);
  });

  it("stops creating instruments past the cap", () => {
    const m = fakeMeter();
    const drops: string[] = [];
    const counter = makePluginCounter(m.meter, (r) => void drops.push(r));
    for (let i = 0; i < MAX_INSTRUMENTS + 1; i++) counter(`c${i}`);
    expect(m.adds).toHaveLength(MAX_INSTRUMENTS);
    expect(drops).toEqual(["too_many_instruments"]);
  });

  it("truncates label values, caps label keys, and collapses series past the cap into overflow", () => {
    const m = fakeMeter();
    const counter = makePluginCounter(m.meter);
    counter("c", Object.fromEntries(Array.from({ length: MAX_LABEL_KEYS + 3 }, (_, i) => [`k${i}`, "x".repeat(MAX_LABEL_VALUE_LENGTH + 10)])));
    const first = m.adds[0]![1]!;
    expect(Object.keys(first)).toHaveLength(MAX_LABEL_KEYS);
    expect(first["k0"]).toHaveLength(MAX_LABEL_VALUE_LENGTH);
    m.adds.length = 0;
    for (let i = 0; i < MAX_SERIES_PER_COUNTER + 1; i++) counter("c", { id: String(i) });
    expect(m.adds.at(-1)).toEqual(["knowhow.sso.plugin.c", { overflow: "true" }]);
    counter("c", { id: "5" });
    expect(m.adds.at(-1)).toEqual(["knowhow.sso.plugin.c", { id: "5" }]);
  });
});

describe("registerSsoPluginInfo", () => {
  it("reports the plugin identity as a constant 1", () => {
    const m = fakeMeter();
    registerSsoPluginInfo(m.meter, { name: "@x/p", version: "1.2.3" }, 1);
    expect(m.gauges).toEqual([["knowhow.sso.plugin.info", { name: "@x/p", version: "1.2.3", api_version: "1" }, 1]]);
  });

  it("registers nothing when no plugin is loaded", () => {
    const m = fakeMeter();
    registerSsoPluginInfo(m.meter, null, 1);
    expect(m.gauges).toEqual([]);
  });
});
