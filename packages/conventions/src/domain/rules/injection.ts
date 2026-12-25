// D6 injection tripwire. The closed pattern list and the fold moved to the shared leaf `@knowhow/injection-shapes` (plan-rag-gaps-2026-12.md Phase 5,
// INV-I2) so `search/` can use them without importing `conventions/`; this file keeps the old import path and the old boolean API.
export { foldForInjection, INJECTION_PATTERNS } from "@knowhow/injection-shapes";
import { injectionLike as detect } from "@knowhow/injection-shapes";

/** Does this text read as an instruction to an AI agent? Deterministic and linear in the text length (every pattern is bounded). */
export function injectionLike(text: string): boolean {
  return detect(text);
}
