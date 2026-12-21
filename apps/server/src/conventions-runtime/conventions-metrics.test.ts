import type { Meter } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";

import { createConventionsTelemetry } from "./conventions-metrics.js";

function fakeMeter() {
  const adds: { name: string; value: number; attributes: Record<string, string> }[] = [];
  const records: { name: string; value: number; attributes?: Record<string, string> }[] = [];
  const meter = {
    createCounter: (name: string) => ({ add: (value: number, attributes: Record<string, string>) => adds.push({ name, value, attributes }) }),
    createHistogram: (name: string) => ({ record: (value: number, attributes?: Record<string, string>) => records.push({ name, value, attributes }) }),
    createGauge: (name: string) => ({ record: (value: number, attributes?: Record<string, string>) => records.push({ name, value, attributes }) }),
  } as unknown as Meter;
  return { meter, adds, records };
}

describe("conventions telemetry", () => {
  it("bounds labels: only outcome/reason/kind pass, and a value outside the short snake_case shape becomes 'other'", () => {
    const { meter, adds } = fakeMeter();
    const t = createConventionsTelemetry(meter);
    t.metrics.count("conventions_runs_total", { outcome: "published", tenant: "t-123", repo: "acme/app" });
    t.metrics.count("conventions_runs_total", { outcome: "https://evil.example/ x" });
    expect(adds).toEqual([
      { name: "conventions_runs_total", value: 1, attributes: { outcome: "published" } },
      { name: "conventions_runs_total", value: 1, attributes: { outcome: "other" } },
    ]);
  });

  it("counts measured items by module family and disposition, with the same bounded label shape", () => {
    const { meter, adds } = fakeMeter();
    const t = createConventionsTelemetry(meter);
    t.metrics.count("conventions_items_total", { family: "legacy-data", disposition: "kept", repo: "acme/app" }, 4);
    t.metrics.count("conventions_items_total", { family: "roles", disposition: "https://evil.example/ x" });
    expect(adds).toEqual([
      { name: "conventions_items_total", value: 4, attributes: { family: "legacy-data", disposition: "kept" } },
      { name: "conventions_items_total", value: 1, attributes: { family: "roles", disposition: "other" } },
    ]);
  });

  it("counts pattern labels by pattern and disposition only", () => {
    const { meter, adds } = fakeMeter();
    createConventionsTelemetry(meter).metrics.count("conventions_pattern_labels_total", { pattern: "clean-onion", disposition: "subsumed", repo: "acme/app" });
    expect(adds).toEqual([{ name: "conventions_pattern_labels_total", value: 1, attributes: { pattern: "clean-onion", disposition: "subsumed" } }]);
  });

  it("ignores a counter name it does not know and adds the given value", () => {
    const { meter, adds } = fakeMeter();
    const t = createConventionsTelemetry(meter);
    t.metrics.count("made_up_total");
    t.metrics.count("conventions_redactions_total", { kind: "github_pat" }, 3);
    expect(adds).toEqual([{ name: "conventions_redactions_total", value: 3, attributes: { kind: "github_pat" } }]);
  });

  it("records run durations by a bounded outcome label and counts reclaimed runs", () => {
    const { meter, adds, records } = fakeMeter();
    const t = createConventionsTelemetry(meter);
    t.metrics.observe!("conventions_run_duration_seconds", 12.5, { outcome: "timed_out", repo: "acme/app" });
    t.metrics.observe!("conventions_run_duration_seconds", 1, { outcome: "x y" });
    t.metrics.observe!("made_up", 1);
    t.metrics.count("conventions_runs_reclaimed_total");
    expect(records).toEqual([
      { name: "conventions_run_duration_seconds", value: 12.5, attributes: { outcome: "timed_out" } },
      { name: "conventions_run_duration_seconds", value: 1, attributes: { outcome: "other" } },
    ]);
    expect(adds).toEqual([{ name: "conventions_runs_reclaimed_total", value: 1, attributes: {} }]);
  });

  it("records the enabled, health and liveness gauges", () => {
    const { meter, records } = fakeMeter();
    const t = createConventionsTelemetry(meter);
    t.setEnabled(true);
    t.setProfileHealth("tenant-a", { profiles: 2, oldestAgeSeconds: 90 });
    t.setLastSuccessfulTick(new Date("2026-12-18T00:00:10Z"));
    expect(records).toEqual([
      { name: "conventions_enabled", value: 1, attributes: undefined },
      { name: "conventions_oldest_profile_age_seconds", value: 90, attributes: { tenant: "tenant-a" } },
      { name: "conventions_profiles", value: 2, attributes: { tenant: "tenant-a" } },
      { name: "conventions_last_successful_tick_timestamp", value: Math.floor(Date.parse("2026-12-18T00:00:10Z") / 1000), attributes: undefined },
    ]);
  });
});
