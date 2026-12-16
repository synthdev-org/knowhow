import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { metrics as sdk } from "@opentelemetry/sdk-node";
import { describe, expect, it } from "vitest";

import { buildDedupDeps, createDedupOutcomeRecorder, DEDUP_LOOKUP_BUCKETS, dedupSaltId } from "./dedup-observability.js";

function fakeMeter() {
  const counters: Record<string, Array<{ v: number; a: Record<string, string> }>> = {};
  const hists: Record<string, { opts: { unit?: string; advice?: { explicitBucketBoundaries?: number[] } }; values: number[] }> = {};
  return {
    counters,
    hists,
    createCounter(name: string) {
      counters[name] = [];
      return { add: (v: number, a: Record<string, string>) => void counters[name]!.push({ v, a }) };
    },
    createHistogram(name: string, opts: { unit?: string; advice?: { explicitBucketBoundaries?: number[] } }) {
      hists[name] = { opts, values: [] };
      return { record: (v: number) => void hists[name]!.values.push(v) };
    },
  };
}

describe("createDedupOutcomeRecorder", () => {
  it("counts one decision with decision|stamp|source labels and no error_class", () => {
    const m = fakeMeter();
    createDedupOutcomeRecorder(m)({ decision: "shadow_would_skip", stamp: "none", source: "github", contentBytes: 10 } as never);
    expect(m.counters.indexing_dedup_total).toEqual([{ v: 1, a: { decision: "shadow_would_skip", stamp: "none", source: "github" } }]);
  });

  it("adds error_class only when present", () => {
    const m = fakeMeter();
    createDedupOutcomeRecorder(m)({ decision: "error_open", stamp: "error", source: "webhook", errorClass: "timeout", contentBytes: 1 } as never);
    expect(m.counters.indexing_dedup_total![0]!.a).toEqual({ decision: "error_open", stamp: "error", source: "webhook", error_class: "timeout" });
  });

  it("records content bytes by {decision, source} only", () => {
    const m = fakeMeter();
    createDedupOutcomeRecorder(m)({ decision: "error_open", stamp: "error", source: "slack", errorClass: "other", contentBytes: 2048 } as never);
    expect(m.counters.indexing_dedup_content_bytes_total).toEqual([{ v: 2048, a: { decision: "error_open", source: "slack" } }]);
  });

  it("records lookup seconds only when a lookup ran, with explicit buckets in seconds", () => {
    const m = fakeMeter();
    const rec = createDedupOutcomeRecorder(m);
    rec({ decision: "error_open", stamp: "none", source: "slack", contentBytes: 1 } as never);
    expect(m.hists.indexing_dedup_lookup_seconds!.values).toEqual([]);
    rec({ decision: "error_open", stamp: "none", source: "slack", contentBytes: 1, lookupSeconds: 0.03 } as never);
    expect(m.hists.indexing_dedup_lookup_seconds!.values).toEqual([0.03]);
    expect(m.hists.indexing_dedup_lookup_seconds!.opts.unit).toBe("s");
    expect(m.hists.indexing_dedup_lookup_seconds!.opts.advice?.explicitBucketBoundaries).toEqual(DEDUP_LOOKUP_BUCKETS);
  });
});

describe("buildDedupDeps", () => {
  const store = { getDedupState: async () => ({}) } as never;
  const base = { store, chunkerId: "c" };

  it("is undefined and creates no instruments when the switch is off", () => {
    const m = fakeMeter();
    expect(buildDedupDeps({ skipUnchanged: "off", dedupSalt: "x" }, { ...base, meter: m })).toBeUndefined();
    expect(buildDedupDeps({}, { ...base, meter: m })).toBeUndefined();
    expect(m.counters).toEqual({});
  });

  it("in shadow returns every dedup field and an onDedupOutcome that increments the counter", () => {
    const m = fakeMeter();
    const deps = buildDedupDeps({ skipUnchanged: "shadow", dedupSalt: "s" }, { ...base, meter: m })!;
    expect(deps.dedup).toEqual({ store, chunkerId: "c", salt: "s", mode: "shadow" });
    deps.onDedupOutcome({ decision: "shadow_would_skip", stamp: "none", source: "github", contentBytes: 1 } as never);
    expect(m.counters.indexing_dedup_total).toHaveLength(1);
  });

  it("passes enforce through", () => {
    expect(buildDedupDeps({ skipUnchanged: "enforce" }, { ...base, meter: fakeMeter() })!.dedup.mode).toBe("enforce");
  });

  it("defaults the salt to the empty string", () => {
    expect(buildDedupDeps({ skipUnchanged: "shadow" }, { ...base, meter: fakeMeter() })!.dedup.salt).toBe("");
  });
});

describe("dedupSaltId", () => {
  it("is the first 8 hex of sha256(salt) and never contains the salt", () => {
    const id = dedupSaltId("super-secret-salt");
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(id).not.toContain("super");
    expect(dedupSaltId("")).toBe("e3b0c442");
  });
});

describe("installed OTel SDK", () => {
  const outcome = { decision: "error_open", stamp: "none", source: "slack", contentBytes: 7, lookupSeconds: 0.03 } as never;
  const require_ = createRequire(realpathSync(createRequire(import.meta.url).resolve("@opentelemetry/sdk-node")));

  it("honours the histogram advice explicit bucket boundaries (D14)", async () => {
    const exporter = new sdk.InMemoryMetricExporter(sdk.AggregationTemporality.CUMULATIVE);
    const reader = new sdk.PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
    const provider = new sdk.MeterProvider({ readers: [reader] });
    createDedupOutcomeRecorder(provider.getMeter("t"))(outcome);
    await reader.forceFlush();
    const m = exporter.getMetrics().flatMap((r) => r.scopeMetrics.flatMap((sm) => sm.metrics));
    const h = m.find((x) => x.descriptor.name === "indexing_dedup_lookup_seconds")!;
    expect((h.dataPoints[0]!.value as { buckets: { boundaries: number[] } }).buckets.boundaries).toEqual(DEDUP_LOOKUP_BUCKETS);
    await provider.shutdown();
  });

  it("exports the three dedup instruments to Prometheus under the documented names", async () => {
    const { PrometheusExporter } = require_("@opentelemetry/exporter-prometheus") as {
      PrometheusExporter: new (c: { preventServerStart: boolean }) => sdk.MetricReader & { getMetricsRequestHandler(req: never, res: never): void };
    };
    const exporter = new PrometheusExporter({ preventServerStart: true });
    const provider = new sdk.MeterProvider({ readers: [exporter] });
    createDedupOutcomeRecorder(provider.getMeter("t"))(outcome);
    const body = await new Promise<string>((resolve) =>
      exporter.getMetricsRequestHandler({} as never, { statusCode: 0, setHeader() {}, end: resolve } as never),
    );
    expect(body).toContain("indexing_dedup_total");
    expect(body).toContain("indexing_dedup_content_bytes_total");
    expect(body).toContain("indexing_dedup_lookup_seconds_bucket");
    expect(body).toContain('le="0.025"');
    await provider.shutdown();
  });
});
