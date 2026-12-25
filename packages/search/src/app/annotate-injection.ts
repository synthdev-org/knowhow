/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Read-time injection annotator (plan-rag-gaps-2026-12.md Phase 5, S1: an independent function called in order from
// `Search.executeUnobserved`, with its own flag). Annotate only (INV-I1): it never reorders, filters, drops or alters content, and its
// verdict is never an input to ranking, dedup or the cursor. A key is added ONLY on a detection (INV-I5), so a clean page is untouched.
// Kinds are the detector's closed pattern ids and go to the caller's log only, never onto a result.
import { detectInjection, type InjectionKind, type InjectionVerdict, type ScanOptions } from "@knowhow/injection-shapes";

import type { Ref, ScoredResult } from "../domain/ranking-policy.js";
import { refMarkKey } from "./source-marking.js";

const ANNOTATION: ScanOptions = { profile: "annotation" };

/** Telemetry hooks are best-effort (INV-O1): a throwing counter must never drop an annotation. */
export const bestEffort =
  <A extends unknown[]>(hook: ((...args: A) => void) | undefined): ((...args: A) => void) | undefined =>
  hook === undefined
    ? undefined
    : (...args) => {
        try {
          hook(...args);
        } catch {
          // swallowed on purpose
        }
      };

/** The detector seam: defaults to the shared leaf; tests inject a throwing or counting one. */
export type InjectionDetector = (text: string, options?: ScanOptions) => InjectionVerdict;

export interface InjectionFlag {
  ref: Ref;
  kinds: InjectionKind[];
  /** Raw document source ("" when unresolved); the composition root buckets it into a closed label set. */
  source: string;
}

export interface InjectionAnnotation {
  results: ScoredResult[];
  flagged: InjectionFlag[];
}

/**
 * Scans each hit's content (first `INJECTION_SCAN_CAP` characters, so a page costs at most cap times its length: INV-I3). Returns `undefined`
 * when nothing fired, so the caller leaves the page untouched. Throws if the detector throws; the caller degrades.
 */
export function annotateInjection(
  page: readonly ScoredResult[],
  sources: ReadonlyMap<string, string>,
  detect: InjectionDetector = detectInjection,
  onScanned?: (characters: number) => void,
): InjectionAnnotation | undefined {
  const flagged: InjectionFlag[] = [];
  onScanned = bestEffort(onScanned);
  const results = page.map((item) => {
    const verdict = detect(item.content, onScanned === undefined ? ANNOTATION : { ...ANNOTATION, onScanned });
    if (!verdict.suspected) return item;
    flagged.push({ ref: item.ref, kinds: verdict.kinds, source: sources.get(refMarkKey(item.ref)) ?? "" });
    return { ...item, injectionSuspected: true as const };
  });
  return flagged.length === 0 ? undefined : { results, flagged };
}
