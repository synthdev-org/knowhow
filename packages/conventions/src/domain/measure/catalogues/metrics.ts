// Metrics libraries (entry 35). Data only; see `library-entry.ts`. `@opentelemetry/api` is deliberately absent: it is mostly tracing.
import type { LibraryEntry } from "./library-entry.js";

export const METRICS_LABEL = "a metrics library";
export const METRICS: readonly LibraryEntry[] = [
  { name: "prom-client", family: "js", specs: ["prom-client"] },
  { name: "hot-shots", family: "js", specs: ["hot-shots"] },
  { name: "datadog-metrics", family: "js", specs: ["datadog-metrics"] },
  { name: "statsd-client", family: "js", specs: ["statsd-client"] },
  { name: "@opentelemetry/sdk-metrics", family: "js", specs: ["@opentelemetry/sdk-metrics", "@opentelemetry/api-metrics"] },
  { name: "github.com/prometheus/client_golang", family: "go", specs: ["github.com/prometheus/client_golang"] },
  { name: "prometheus_client", family: "py", specs: ["prometheus_client"] },
  { name: "statsd", family: "py", specs: ["statsd"] },
];
