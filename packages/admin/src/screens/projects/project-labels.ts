import type { ProjectDto, ProjectSourceDto } from "../../api/client";

/** Text for every runtime status, so state is never conveyed by colour alone. */
export const RUNTIME_STATUS: Record<string, { label: string; tone: "danger" | "neutral" | "success" }> = {
  pending_first_sync: { label: "Waiting for first sync", tone: "neutral" },
  syncing: { label: "Syncing", tone: "neutral" },
  healthy: { label: "Healthy", tone: "success" },
  failing: { label: "Failing", tone: "danger" },
  quarantined: { label: "Quarantined", tone: "danger" },
  shadowed: { label: "Shadowed by server configuration", tone: "danger" },
  runtime_disabled: { label: "Projects are off on this server", tone: "neutral" },
  unavailable: { label: "This source type is switched off on this server", tone: "neutral" },
};

export function describeRuntimeStatus(source: ProjectSourceDto): { label: string; tone: "danger" | "neutral" | "success" } {
  if (source.status === "disabled") return { label: "Disabled", tone: "neutral" };
  return RUNTIME_STATUS[source.runtimeStatus ?? ""] ?? { label: "Status unknown", tone: "neutral" };
}

export function policySummary(policy: ProjectDto["policy"]): string {
  if (!policy.llmEnrichment) return "LLM off";
  const layers = [policy.layer2Enabled === false ? null : "propositions", policy.layer4Enabled === false ? null : "entity graph"].filter(Boolean);
  return `LLM on${layers.length ? ` (${layers.join(", ")})` : ""}`;
}

/** Mirrors projects/'s `projectInstanceKey`; the admin package cannot import the module. */
export const projectInstanceKey = (projectId: string, source: string) => `project-${projectId}-${source}`;
