// Port for turning an already-JSON-safe value into its TOON-encoded string
// (docs/plans/plan-axi-mcp-adaptation.md Phase 3; spec-axi.md R1.1-R1.4).
// Owned by domain/ (architecture rule 3 — ports are interfaces owned by the
// domain, not the adapter); `adapters/toon-encoding.ts`'s `encodeToon`-backed
// instance is the sole production implementation, mirroring
// `embedding/domain/embedder.ts`'s `Embedder` port / `XenovaEmbedder`
// adapter split.
//
// Extracted specifically so `tool-registrations.test.ts` can fake an encode
// FAILURE at this port instead of overriding `adapters/toon-encoding.ts`'s
// `encodeToon` — a same-module function — via an ad hoc test-only parameter
// (rule-testing rule 4: "fakes/mocks only at ports... never mock a type you
// own outright inside the same module — refactor instead so the boundary is
// testable"; code-review finding on the prior `ResponseFormatOptions.encode`
// escape hatch).
export interface ToonEncoderPort {
  encode(value: unknown): string;
}
