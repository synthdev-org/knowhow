import { describe, expect, it } from "vitest";

import {
  bucketDedupSource,
  clampDedupTimeoutMs,
  computeIngestFingerprint,
  contentSha256,
  decideDedup,
} from "./dedup.js";
import type { DedupState, FingerprintInputs } from "./dtos.js";
import { defaultEnrichmentLayerConfig } from "./enrichment-layer-defaults.js";

const BASE: FingerprintInputs = {
  contentSha256: contentSha256("hello"),
  format: "markdown",
  contextDefaults: { scopes: ["b", "a"], trustTier: 2, sensitivity: "internal" },
  assertedAt: "2026-01-01T00:00:00.000Z",
  embedderModel: "model-a",
  layerConfig: { layer2Enabled: true, layer4Enabled: true },
  chunkerId: "default-v1",
  salt: "",
};

const fp = (o: Partial<FingerprintInputs> = {}) => computeIngestFingerprint({ ...BASE, ...o });

describe("computeIngestFingerprint visibility", () => {
  it("is byte-identical for org and absent visibility", () => {
    expect(fp({ visibility: "org", ownerSubject: "user:a" })).toBe(fp());
  });
  it("differs for private, and for a changed owner", () => {
    const priv = fp({ visibility: "private", ownerSubject: "user:a" });
    expect(priv).not.toBe(fp());
    expect(fp({ visibility: "private", ownerSubject: "user:b" })).not.toBe(priv);
  });
});

describe("computeIngestFingerprint share stamp", () => {
  it("is unchanged when unshared, and changes with sharedAt or sharedBy", () => {
    expect(fp({ sharedBy: null, sharedAt: null })).toBe(fp());
    const shared = fp({ visibility: "org", sharedBy: "user:a", sharedAt: "2026-12-27T10:00:00.000Z" });
    expect(shared).not.toBe(fp({ visibility: "org" }));
    expect(fp({ visibility: "org", sharedBy: "user:a", sharedAt: "2026-12-27T11:00:00.000Z" })).not.toBe(shared);
    expect(fp({ visibility: "org", sharedBy: "user:b", sharedAt: "2026-12-27T10:00:00.000Z" })).not.toBe(shared);
  });
});

describe("computeIngestFingerprint", () => {
  it("is deterministic", () => {
    expect(fp()).toBe(fp());
  });

  it.each<[string, Partial<FingerprintInputs>]>([
    ["content hash", { contentSha256: contentSha256("hello!") }],
    ["format", { format: "html" }],
    ["sensitivity", { contextDefaults: { ...BASE.contextDefaults, sensitivity: "restricted" } }],
    ["scopes", { contextDefaults: { ...BASE.contextDefaults, scopes: ["a"] } }],
    ["trust tier", { contextDefaults: { ...BASE.contextDefaults, trustTier: 3 } }],
    ["assertedAt", { assertedAt: "2026-01-02T00:00:00.000Z" }],
    ["embedder model", { embedderModel: "model-b" }],
    ["layer2", { layerConfig: { layer2Enabled: false, layer4Enabled: true } }],
    ["layer4", { layerConfig: { layer2Enabled: true, layer4Enabled: false } }],
    ["a cast-added layer-config key", { layerConfig: { layer2Enabled: true, layer4Enabled: true, layer9: true } }],
    ["chunker id", { chunkerId: "default-v2" }],
    ["salt", { salt: "v2" }],
    ["an added containerKey", { containerKey: "org/repo" }],
  ])("changes when %s changes", (_name, override) => {
    expect(fp(override)).not.toBe(fp());
  });

  it("changes when containerKey changes and is deterministic per key", () => {
    expect(fp({ containerKey: "a" })).not.toBe(fp({ containerKey: "b" }));
    expect(fp({ containerKey: "a" })).toBe(fp({ containerKey: "a" }));
  });

  it("is insensitive to scope order and layer-config key order", () => {
    expect(fp({ contextDefaults: { ...BASE.contextDefaults, scopes: ["a", "b"] } })).toBe(fp());
    expect(fp({ layerConfig: { layer4Enabled: true, layer2Enabled: true } })).toBe(fp());
  });

  it("a group row hashes its group id, so retargeting identical text to another group never dedup-skips; org/private stamps are unchanged", () => {
    const G1 = "11111111-1111-1111-1111-111111111111";
    const G2 = "22222222-2222-2222-2222-222222222222";
    const group = (groupId: string) => fp({ visibility: "group", ownerSubject: "user:a", groupId });
    expect(group(G1)).not.toBe(group(G2));
    expect(group(G1)).toBe(group(G1));
    expect(group(G1)).not.toBe(fp({ visibility: "private", ownerSubject: "user:a" }));
    expect(group(G1)).not.toBe(fp({ visibility: "org" }));
    expect(fp({ visibility: "org", groupId: undefined })).toBe(fp());
    expect(fp({ visibility: "private", ownerSubject: "user:a" })).toBe(fp({ visibility: "private", ownerSubject: "user:a", groupId: undefined }));
  });

  it("does not collide across adjacent-field boundaries (uniquely decodable)", () => {
    expect(fp({ chunkerId: "ab", salt: "c" })).not.toBe(fp({ chunkerId: "a", salt: "bc" }));
  });
});

describe("fingerprint backward compatibility (review pass 4 #1, #8)", () => {
  const ON = { llmEnrichment: true, layer2Enabled: true, layer4Enabled: true };

  it("an LLM-on key-less document hashes the same as one without llmEnrichment (pinned)", () => {
    expect(fp({ layerConfig: ON })).toBe(fp());
    expect(fp()).toBe("1b7cd1a8ed08001201862793b5a44c75e7b6f39f061800fe4686bb62c8b1dcd6");
  });

  it("llmEnrichment=false changes the fingerprint", () => {
    expect(fp({ layerConfig: { ...ON, llmEnrichment: false } })).not.toBe(fp({ layerConfig: ON }));
  });

  it("containerKey is hashed trimmed; blank/undefined equal key-less; a real key changes it", () => {
    expect(fp({ containerKey: " foo " })).toBe(fp({ containerKey: "foo" }));
    expect(fp({ containerKey: "" })).toBe(fp());
    expect(fp({ containerKey: "   " })).toBe(fp({ containerKey: undefined }));
    expect(fp({ containerKey: "foo" })).not.toBe(fp());
  });
});

describe("resolved layer config shape", () => {
  it("is a flat object of primitives for every source, so sorted entries are stable", () => {
    for (const source of ["confluence", "code", "slack", "github", "webhook"]) {
      for (const value of Object.values(defaultEnrichmentLayerConfig(source, "typescript"))) {
        expect(["boolean", "string", "number"]).toContain(typeof value);
      }
    }
  });
});

describe("decideDedup", () => {
  const state = (o: Partial<DedupState> = {}): DedupState => ({
    documentId: "d1",
    ingestFingerprint: "F",
    rowMatches: true,
    chunkCount: 4,
    ...o,
  });

  it("is unchanged only when stamp, row equality and chunks all hold", () => {
    expect(decideDedup("F", state())).toEqual({ kind: "unchanged", documentId: "d1", chunkCount: 4 });
  });

  it("writes with no_state when no row exists", () => {
    expect(decideDedup("F", null)).toEqual({ kind: "write", reason: "no_state" });
  });

  it("writes with fingerprint_null for an unstamped row", () => {
    expect(decideDedup("F", state({ ingestFingerprint: null }))).toEqual({ kind: "write", reason: "fingerprint_null" });
  });

  it("writes with fingerprint_changed when the stamp differs", () => {
    expect(decideDedup("G", state())).toEqual({ kind: "write", reason: "fingerprint_changed" });
  });

  it("writes with stored_row_mismatch when same pipeline but the row differs", () => {
    expect(decideDedup("F", state({ rowMatches: false }))).toEqual({ kind: "write", reason: "stored_row_mismatch" });
  });

  it("writes with no_chunks for a stamped row whose chunkCount is 0 (self-heal)", () => {
    expect(decideDedup("F", state({ chunkCount: 0 }))).toEqual({ kind: "write", reason: "no_chunks" });
  });

  it("applies fixed precedence: a stale stamp wins over a row mismatch", () => {
    expect(decideDedup("G", state({ rowMatches: false, chunkCount: 0 }))).toEqual({
      kind: "write",
      reason: "fingerprint_changed",
    });
  });
});

describe("bucketDedupSource", () => {
  it.each(["confluence", "github", "slack", "code", "webhook", "notion"])("keeps known source %s", (s) => {
    expect(bucketDedupSource(s)).toBe(s);
  });

  it("maps an unknown source to other", () => {
    expect(bucketDedupSource("tenant-123-custom")).toBe("other");
  });
});

describe("clampDedupTimeoutMs", () => {
  it("keeps an integer in 1..10000 and falls back otherwise", () => {
    expect(clampDedupTimeoutMs(1, 2000)).toBe(1);
    expect(clampDedupTimeoutMs(10_000, 2000)).toBe(10_000);
    expect(clampDedupTimeoutMs(0, 2000)).toBe(2000);
    expect(clampDedupTimeoutMs(10_001, 2000)).toBe(2000);
    expect(clampDedupTimeoutMs(2.5, 2000)).toBe(2000);
  });
});
