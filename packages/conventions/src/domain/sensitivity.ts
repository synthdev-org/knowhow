// Sensitivity inheritance, fail closed (PRD R29). A profile is never less restrictive than the most restrictive
// document of its container. Any failure to learn that level is "unavailable", which callers treat as "unpublish".
import type { CodeContainerReader, CodeContainerScope, ContextDefaults } from "@knowhow/indexing";
import { sensitivityRank } from "@knowhow/indexing";
import { withTimeout } from "@knowhow/timeouts";

import { SENSITIVITY_TIMEOUT_MS } from "./caps.js";

export type SensitivityRead =
  | { kind: "ok"; defaults: ContextDefaults }
  /** The container has no documents at all (nothing to inherit from, nothing to publish). */
  | { kind: "empty" }
  | { kind: "unavailable"; reason: string };

const KNOWN: ReadonlySet<string> = new Set(["public", "internal", "restricted", "confidential"]);

export async function readContainerSensitivity(reader: Pick<CodeContainerReader, "readMetadata">, scope: CodeContainerScope): Promise<SensitivityRead> {
  try {
    // One file is enough: the context defaults are an aggregate over the WHOLE container, excluded files included.
    const metadata = await withTimeout(reader.readMetadata(scope, 1), SENSITIVITY_TIMEOUT_MS, "conventions sensitivity read");
    if (metadata.contextDefaults === null) return { kind: "empty" };
    if (!KNOWN.has(metadata.contextDefaults.sensitivity)) return { kind: "unavailable", reason: "unknown_level" };
    return { kind: "ok", defaults: metadata.contextDefaults };
  } catch (error) {
    return { kind: "unavailable", reason: error instanceof Error ? error.name : "unknown" };
  }
}

/** True when a profile stamped at `stamped` is LESS restrictive than its container's `current` (the unsafe direction). */
export function isLooserThan(stamped: ContextDefaults["sensitivity"] | null, current: ContextDefaults["sensitivity"]): boolean {
  return stamped === null || sensitivityRank(stamped) < sensitivityRank(current);
}
