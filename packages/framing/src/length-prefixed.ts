// Shared byte-framing primitive (architecture.md's own "skip ceremony for a
// plain function with no plausible second backing technology" carve-out —
// same non-module-exception status as `crypto/` and `net-guards/`, not a
// module from spec-modules.md's list). A 4-byte big-endian length prefix
// ahead of `buffer` makes concatenating an arbitrary number of
// variable-length buffers uniquely decodable: no two distinct splits of the
// same total bytes can ever collide onto the same framed sequence (a plain
// delimiter-joined concatenation would — e.g. `["x y", "z"]` and `["x",
// "y z"]` both join to `"x y z"`).
//
// Extracted here because `search/domain/cursor.ts`'s meta-buffer framing
// and `reranking/adapters/memoizing-reranker.ts`'s per-field cache-key
// hashing both need exactly this guarantee and previously reimplemented it
// independently — a future change to the framing convention (e.g. a
// different length encoding) would silently drift the two apart with no
// compiler or test signal connecting them (code-review finding, fixed
// 2026-08-13). This is the one shared primitive both now build on; each
// caller still owns what it does with the framed bytes (JSON meta-blob
// payload assembly for cursor.ts, FNV-1a folding for memoizing-reranker.ts).
export function lengthPrefixed(buffer: Buffer): Buffer {
  const lengthBuffer = Buffer.alloc(4);
  lengthBuffer.writeUInt32BE(buffer.length, 0);
  return Buffer.concat([lengthBuffer, buffer]);
}
