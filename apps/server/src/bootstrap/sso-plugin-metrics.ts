import type { Meter } from "@opentelemetry/api";
import type { SsoPluginDeps } from "@knowhow/tier1-ports";

// The plugin is third-party code behind `deps.counter`: the host owns naming and cardinality, so a buggy or hostile
// plugin cannot flood the metrics backend with instruments or label values.
const NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export const PREFIX = "knowhow.sso.plugin.";
export const MAX_INSTRUMENTS = 64;
export const MAX_LABEL_KEYS = 8;
export const MAX_LABEL_VALUE_LENGTH = 64;
export const MAX_SERIES_PER_COUNTER = 100;

type Labels = Record<string, string> | undefined;

/** `name` becomes `knowhow.sso.plugin.<name>`; a trailing `_total` is dropped (the Prometheus exporter appends its own). */
export function makePluginCounter(meter: Meter, onDrop: (reason: string, name: string) => void = () => undefined): SsoPluginDeps["counter"] {
  const instruments = new Map<string, { add: (v: number, a?: Record<string, string>) => void; series: Set<string> }>();
  return (rawName, rawLabels) => {
    const name = rawName.replace(/_total$/, "");
    if (!NAME_PATTERN.test(name)) return onDrop("invalid_name", rawName);
    let entry = instruments.get(name);
    if (entry === undefined) {
      if (instruments.size >= MAX_INSTRUMENTS) return onDrop("too_many_instruments", name);
      const counter = meter.createCounter(PREFIX + name);
      entry = { add: (v, a) => counter.add(v, a), series: new Set() };
      instruments.set(name, entry);
    }
    const labels = boundLabels(rawLabels);
    const key = JSON.stringify(labels ?? {});
    if (!entry.series.has(key)) {
      // Past the cap, new label sets collapse into one overflow series instead of being lost.
      if (entry.series.size >= MAX_SERIES_PER_COUNTER) return entry.add(1, { overflow: "true" });
      entry.series.add(key);
    }
    entry.add(1, labels);
  };
}

function boundLabels(labels: Labels): Labels {
  if (labels === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(labels)
      .slice(0, MAX_LABEL_KEYS)
      .map(([k, v]) => [k, String(v).slice(0, MAX_LABEL_VALUE_LENGTH)]),
  );
}

/**
 * `knowhow.sso.plugin.info` = 1, labelled with the loaded plugin's identity (build_info style), so a support question
 * about one instance can be answered from metrics after the boot log has rotated. Nothing is registered with no plugin.
 */
export function registerSsoPluginInfo(meter: Meter, manifest: { name: string; version: string } | null, apiVersion: number): void {
  if (manifest === null) return;
  const attributes = { name: manifest.name, version: manifest.version, api_version: String(apiVersion) };
  meter.createObservableGauge("knowhow.sso.plugin.info").addCallback((r) => {
    r.observe(1, attributes);
  });
}
