// OpenTelemetry instruments behind ProjectsRuntimeMetrics (plan-project-onboarding Phase 3 observability).
import type { Meter } from "@opentelemetry/api";

import type { MirrorMetrics } from "@knowhow/connectors-code";
import type { GithubMetrics, ProjectsMetrics, SecretMetrics } from "@knowhow/projects";

import type { ProjectsRuntimeMetrics } from "./projects-instance-source.js";

export function createProjectsRuntimeMetrics(meter: Meter): ProjectsRuntimeMetrics {
  const active = meter.createGauge("projects_runtime_active_sources", { description: "Active project sources the connector runtime currently sees.", unit: "{source}" });
  const failures = meter.createCounter("projects_instance_source_refresh_failures_total", {
    description: "Refreshes of the project sources that failed (the last good read is served).",
  });
  return {
    activeSources: (count) => {
      active.record(count);
    },
    refreshFailed: () => failures.add(1),
    patExpiring: createPatExpiringRecorder(meter),
  };
}

/** The Phase 2 write-side counters; handed to `ProjectAdminService` where Phase 5 constructs it. Reasons are the bounded `RejectionReason` set. */
export function createProjectsMetrics(meter: Meter): ProjectsMetrics {
  const created = meter.createCounter("projects_created_total", { description: "Projects created." });
  const rejected = meter.createCounter("projects_source_rejected_total", { description: "Project sources rejected at write time, by bounded reason." });
  const deleted = meter.createCounter("projects_deleted_total", { description: "Projects deleted, by whether their indexed data was purged." });
  const purgedDocs = meter.createCounter("projects_purge_documents_total", { description: "Indexed documents deleted by a project purge." });
  return {
    projectDeleted: (purged) => deleted.add(1, { purged }),
    purgedDocuments: (count) => purgedDocs.add(count),
    projectCreated: () => created.add(1),
    sourceRejected: (reason) => rejected.add(1, { reason }),
  };
}

/** Phase 4: counts project-policy lookups that failed (each one failed the document's LLM layers closed). */
export function createProjectPolicyLookupFailureRecorder(meter: Meter): () => void {
  const failures = meter.createCounter("projects_policy_lookup_failures_total", {
    description: "Project policy lookups that failed for a project-capable source; the document was indexed with every LLM layer off.",
  });
  return () => failures.add(1);
}

/** Phases 7A-7C: secret-open failures, installation-token requests, and the mirror's fetch outcomes and size. Bounded labels only. */
export function createGithubMetrics(meter: Meter): { secrets: SecretMetrics; github: GithubMetrics; mirror: MirrorMetrics } {
  const openFailures = meter.createCounter("projects_secret_open_failures_total", { description: "Sealed secrets that could not be opened, by kind. A bad or rotated key degrades one source." });
  const tokenRequests = meter.createCounter("projects_github_token_requests_total", { description: "Installation token requests, by outcome (ok, revoked, error)." });
  const apiRequests = meter.createCounter("projects_github_api_requests_total", { description: "GitHub API requests, by operation and outcome (ok or the bounded error kind)." });
  const fetches = meter.createCounter("projects_mirror_fetch_total", { description: "Repository mirror fetches, by outcome and whether the caller got a fresh copy, the last good (stale) copy, or none." });
  const bytes = meter.createGauge("projects_mirror_bytes", { description: "Disk used by a tenant's repository mirrors, recorded after every sync attempt and removal.", unit: "By" });
  const gitDuration = meter.createHistogram("projects_mirror_git_duration_ms", {
    description: "Wall time of one git clone or fetch, by outcome. Time waiting for a slot is excluded.",
    unit: "ms",
    advice: { explicitBucketBoundaries: [500, 1_000, 5_000, 15_000, 30_000, 60_000, 180_000, 300_000, 600_000, 900_000] },
  });
  const slotWaiting = meter.createGauge("projects_mirror_slot_waiting", { description: "Git runs queued behind the mirror's concurrency cap.", unit: "{run}" });
  return {
    secrets: { secretOpenFailed: (kind) => openFailures.add(1, { kind }) },
    github: { tokenRequest: (outcome) => tokenRequests.add(1, { outcome }), apiRequest: (operation, outcome) => apiRequests.add(1, { operation, outcome }) },
    mirror: {
      fetch: (outcome, served) => {
      fetches.add(1, { outcome, served });
    },
      bytes: (tenant, n) => bytes.record(n, { tenant }),
      gitDuration: (op, outcome, ms) => gitDuration.record(ms, { op, outcome }),
      slotWaiting: (n) => slotWaiting.record(n),
    },
  };
}

/** Phase 7D: pasted tokens that expire within the warning window. Recomputed whenever the project sources are refreshed. */
export function createPatExpiringRecorder(meter: Meter): (count: number) => void {
  const gauge = meter.createGauge("projects_pat_expiring", { description: "Pasted GitHub tokens that expire within 14 days.", unit: "{token}" });
  return (count) => gauge.record(count);
}
