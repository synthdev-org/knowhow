// Plain evidence shapes (docs/plans/plan-codebase-conventions.md Phase 1). No LLM anywhere in these
// types (PRD R4); every item carries the file that proves it.
import type { CodeFileAnalysis } from "@knowhow/code-analysis";

import type { SkippedTooLarge } from "./caps.js";
import type { RedactionCounts } from "./redaction.js";

export type FrameworkKind = "language" | "framework" | "package-manager" | "build-tool" | "test-tool" | "lint-tool" | "ci" | "container" | "workspace" | "iac" | "orchestrator" | "serverless" | "docs";

export interface FrameworkEvidence {
  kind: FrameworkKind;
  name: string;
  /** The file that proves it (smallest path when several do). */
  proofPath: string;
  /** Redacted, content-derived detail (a CI command, a base image); absent when none. */
  detail?: string;
}

/** One file as the extractor sees it: content only for the manifest/config files the caller loaded. */
export interface EvidenceFile {
  path: string;
  language: string;
  content?: string;
}

export interface ExtractFrameworksResult {
  frameworks: FrameworkEvidence[];
  skipped: SkippedTooLarge[];
  redactions: RedactionCounts;
}

/** A file-to-file import edge with the unit (package or layer) each end belongs to. */
export interface LayerEdge {
  fromPath: string;
  toPath: string;
  from: string;
  to: string;
}

export interface LayeringPair {
  /** `a` < `b` lexicographically, so the pair never depends on edge order. */
  a: string;
  b: string;
  aToB: number;
  bToA: number;
  /** `one-way`: edges in one direction only; `dominant`: both, one larger; `mutual`: both, equal (R2 tie rule). */
  relation: "one-way" | "dominant" | "mutual";
  dominant?: "a->b" | "b->a";
  violations: number;
  /** Up to 3 importing files in the minority direction, sorted. */
  examples: string[];
}

export interface LayeringResult {
  /** Distinct file-to-file edges between different units. */
  crossUnitEdges: number;
  violations: number;
  /** `violations / crossUnitEdges`; 0 when there are no cross-unit edges (no measurement). */
  violationShare: number;
  pairs: LayeringPair[];
}

export type IdiomShapeType = "implements" | "extends" | "methods";

export interface IdiomMember {
  path: string;
  name: string;
}

export interface CandidateIdiom {
  /** The layer directory the members share (`domain`, `app`, `adapters`), or `.`. */
  role: string;
  shapeType: IdiomShapeType;
  /** The interface, base type, or comma-joined sorted method names. */
  shape: string;
  memberCount: number;
  /** First 3 members by path, then name. */
  exemplars: IdiomMember[];
}

/**
 * One measured convention fact with its scope: `numerator` of `denominator` units satisfy the property `label`
 * states. A claim about it is only as wide as this ratio (see `checkClaimScope`). Ids are `<family>:<detail>`.
 */
export interface MeasuredItem {
  id: string;
  label: string;
  numerator: number;
  denominator: number;
  /** Up to 5 sorted, redacted examples (paths or names), never content. */
  examples: string[];
  /**
   * Set by the module at measure time when THIS item's fact is predicted by a manifest, the tree or file names (see module.ts,
   * "nonDiscoverable derivation"). Render computes `nonDiscoverable = template.nonDiscoverable && !discoverable`.
   */
  discoverable?: true;
}

/** A source or manifest file as the measured extractors see it. */
export interface RepoFile {
  path: string;
  language: string;
  content?: string;
  /** Present when the file was parsed; carries raw import specifiers and declared symbols. */
  analysis?: CodeFileAnalysis;
}

export interface PackageGraph {
  packages: number;
  /** Distinct importing-package -> imported-package pairs. */
  edges: number;
  /** Strongly connected components of two or more packages (members sorted), sorted. */
  cycles: string[][];
}
