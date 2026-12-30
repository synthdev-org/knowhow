// lexlegis law (structural) (spec-shared-memory.md finding 11; LL14): metrics added for shared memory follow the
// owning-module prefix rule and a closed label set.
//  - every instrument registered anywhere under apps/server/src or packages/*/src is lower snake_case (dotted OTel/SSO namespaces allowed);
//  - the two Phase 1 metrics named after another module are documented in that module's source (the owner), so the prefix
//    maps to a real module path;
//  - no instrument call (`.add/.record/.observe`) carries a member, owner, subject, note or content attribute, and every
//    `viewer_kind` value is the closed set {member, none, member_with_groups, member_no_groups} (or a variable typed by it);
//  - liveness: the scan must find the registrations it exists to police.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { action, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

const ROOT = join(import.meta.dirname, "..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return ["node_modules", "dist", "coverage"].includes(name) ? [] : walk(p);
    return /\.ts$/.test(name) && !/\.(test|spec)\.ts$|\.d\.ts$/.test(name) ? [p] : [];
  });
}

const files = [join(ROOT, "apps/server/src"), ...readdirSync(join(ROOT, "packages")).flatMap((d) => [join(ROOT, "packages", d, "src"), ...(d === "connectors" ? readdirSync(join(ROOT, "packages", d)).map((s) => join(ROOT, "packages", d, s, "src")) : [])])]
  .filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } })
  .flatMap(walk);
const read = (f: string) => readFileSync(f, "utf8");

// Also matches the local `counter("name", ...)` / `histogram("name", ...)` wrappers around meter.create* (createMemoryCostingInstruments).
const REGISTER = /(?:\.create(?:Counter|Histogram|ObservableGauge|UpDownCounter|Gauge)|(?<![.\w])(?:counter|histogram))\(\s*"([^"]+)"/g;
const registrations = files.flatMap((f) => [...read(f).matchAll(REGISTER)].map((m) => ({ f, name: m[1]! })));

// A metric named for module M must be documented in M's own source (the owner), not only in the composition root.
const OWNED: Record<string, string> = {
  connectors_push_inbox_deliver_lag_seconds: "packages/connectors/runtime/src/",
  indexing_enrichment_blocked_total: "packages/indexing/src/",
  indexing_policy_stamp_errors_total: "packages/indexing/src/",
};

const MEMORY_METRICS = ["memory_group_lookup_total", "memory_visibility_reads_total", "memory_viewer_missing_total", "memory_budget_stop_total", "memory_observations_corpus_notes", "memory_settings_changed_total", "memory_observations_runs_total", "memory_observations_run_duration_seconds", "memory_observations_llm_calls_total", "memory_observations_groups_total", "memory_observations_evidence_dropped_total", "memory_observations_rejected_total", "memory_observations_run_tokens", "memory_observations_scheduler_info", "memory_reflect_calls_total", "memory_reflect_duration_seconds", "memory_reflect_sources_used", ...Object.keys(OWNED)];

const FORBIDDEN_LABEL = /\b(member_?id|owner(_?subject)?|subject|note_?id|author|content|body|title|principal|group(_?id|_?name|s)?)\b\s*[:,}]/i;
const CALL = /\.(?:add|record|observe)\(\s*[^,()]+,\s*(\{[\s\S]*?\})\s*\)/g;

class MetricNamingCardinalityLaw extends Law {
  given() {}

  override runs() {
    return 1;
  }

  actions() {
    return [action("scan", {}, async () => {})];
  }

  check(c: C) {
    for (const name of MEMORY_METRICS) {
      c.verify(registrations.some((r) => r.name === name), `liveness: no createCounter/createHistogram registration of ${name}`);
    }
    // The prefix of a snake_case name maps to an existing module, or to a documented exception.
    const PREFIX_EXCEPTIONS: Record<string, string> = { memory: "cross-module read-side visibility counters (spec-shared-memory.md finding 11), built at the composition root; the owner is not one module" };
    const modules = new Set([...readdirSync(join(ROOT, "packages")), ...readdirSync(join(ROOT, "packages/connectors")).map((s) => `connectors_${s}`)]);
    for (const name of MEMORY_METRICS) {
      const prefix = name.split("_")[0]!;
      c.verify(modules.has(prefix) || [...modules].some((m) => m.replace(/-/g, "_").startsWith(prefix)) || prefix in PREFIX_EXCEPTIONS, `${name}: prefix ${prefix} is not a module or a documented exception`);
    }
    // Dotted names are OTel semantic conventions (gen_ai.*) or the SSO plugin namespace (knowhow.sso.*).
    for (const { f, name } of registrations) c.verify(/^[a-z][a-z0-9_.]*[a-z0-9]$/.test(name), `${f}: metric ${name} is not lower snake_case`);
    for (const [name, dir] of Object.entries(OWNED)) {
      // The owner exposes a callback and names the metric; the instrument itself is built at the composition root (registration liveness above).
      c.verify(files.some((f) => f.startsWith(join(ROOT, dir)) && read(f).includes(name)), `${name} is not named in its owning module (${dir})`);
    }
    for (const f of files) {
      const src = read(f);
      for (const m of src.matchAll(CALL)) c.verify(!FORBIDDEN_LABEL.test(m[1]!), `${f}: instrument call carries a forbidden label: ${m[1]}`);
      for (const m of src.matchAll(/viewer_kind\s*:\s*("[^"]*"|'[^']*')/g)) c.verify(/^["'](member|none|member_with_groups|member_no_groups)["']$/.test(m[1]!), `${f}: viewer_kind literal outside the closed set: ${m[1]}`);
    }
  }
}

lawTest(() => new MetricNamingCardinalityLaw());
