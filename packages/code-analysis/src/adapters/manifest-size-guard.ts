// Shared manifest size-cap guard (docs/plans/plan-extend-graph.md Phase 9 — Workstream C, JVM
// cluster) — a build manifest (`pom.xml`, `build.gradle(.kts)`, and later `.csproj`/
// `Package.swift`) is untrusted content read from an indexed repository, so it must be
// size-checked BEFORE being handed to either an XML parser or a regex extractor, mirroring
// `tree-sitter-code-parser.ts`'s own pre-parse byte/line guard for source files. One shared, pure
// function — proven correct exactly once here — so every later manifest-reading resolver reuses
// it unmodified rather than re-implementing the same boundary check per manifest format.
//
// Pure and synchronous: no I/O, no logging (the caller knows which
// tenant/container/file/manifestKind the check was for; this function doesn't).

/** UTF-8 byte length, not `content.length` (which undercounts any multi-byte character — an
 *  attacker-controlled manifest is exactly the case where that gap matters). */
export function manifestByteLength(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

export interface ManifestSizeCapResult {
  withinCap: boolean;
  byteLength: number;
}

/** Inclusive boundary: a manifest exactly at `maxBytes` is within the cap; one byte over is not. */
export function checkManifestSizeCap(content: string, maxBytes: number): ManifestSizeCapResult {
  const byteLength = manifestByteLength(content);
  return { withinCap: byteLength <= maxBytes, byteLength };
}
