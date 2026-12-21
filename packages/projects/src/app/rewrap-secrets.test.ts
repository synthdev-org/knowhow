import { describe, expect, it } from "vitest";

import { AesGcmSecretProtector } from "../adapters/crypto/aes-gcm-secret-protector.js";
import type { SealedSecret, SealedSecretRef, SealedSecretStore, SecretKind } from "../domain/secrets.js";
import { RewrapSecrets } from "./rewrap-secrets.js";

class MemoryStore implements SealedSecretStore {
  rows = new Map<string, SealedSecretRef & { tenantId: string }>();
  failReplaceOnce = false;
  async list(tenantId: string) {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId);
  }
  async replace(tenantId: string, ref: { kind: SecretKind; recordId: string }, previous: SealedSecret, next: SealedSecret) {
    const row = this.rows.get(`${tenantId}/${ref.kind}/${ref.recordId}`);
    if (this.failReplaceOnce) {
      this.failReplaceOnce = false;
      throw new Error("db down");
    }
    if (!row || row.sealed.ciphertext !== previous.ciphertext) return false;
    this.rows.set(`${tenantId}/${ref.kind}/${ref.recordId}`, { ...row, sealed: next });
    return true;
  }
}

const k = (n: number) => Buffer.alloc(32, n);

async function seeded() {
  const old = new AesGcmSecretProtector({ currentKey: k(1) });
  const store = new MemoryStore();
  for (const [tenantId, recordId, kind] of [["t1", "a", "github_pat"], ["t1", "b", "github_app_private_key"], ["t2", "c", "github_pat"]] as const) {
    store.rows.set(`${tenantId}/${kind}/${recordId}`, { tenantId, recordId, kind, sealed: await old.seal(`secret-${recordId}`, { tenantId, recordId, kind }) });
  }
  const rotated = new AesGcmSecretProtector({ currentKey: k(2), previousKeys: [k(1)] });
  return { store, rotated };
}

describe("RewrapSecrets: Phase 8 kinds", () => {
  it.each(["confluence_api_token", "slack_bot_token", "github_issues_token"] as const)("rewraps a %s row and it still opens in its own context", async (kind) => {
    const old = new AesGcmSecretProtector({ currentKey: k(1) });
    const store = new MemoryStore();
    store.rows.set(`t1/${kind}/a`, { tenantId: "t1", recordId: "a", kind, sealed: await old.seal("tok", { tenantId: "t1", recordId: "a", kind }) });
    const rotated = new AesGcmSecretProtector({ currentKey: k(2), previousKeys: [k(1)] });
    expect(await new RewrapSecrets({ store, from: rotated, to: rotated }).execute(["t1"])).toEqual({ rewrapped: 1, alreadyCurrent: 0, failed: 0 });
    expect(await rotated.open(store.rows.get(`t1/${kind}/a`)!.sealed, { tenantId: "t1", recordId: "a", kind })).toBe("tok");
  });
});

describe("RewrapSecrets", () => {
  it("moves every row to the current key and every secret still opens", async () => {
    const { store, rotated } = await seeded();
    const result = await new RewrapSecrets({ store, from: rotated, to: rotated }).execute(["t1", "t2"]);
    expect(result).toEqual({ rewrapped: 3, alreadyCurrent: 0, failed: 0 });
    for (const row of store.rows.values()) {
      expect(row.sealed.keyId).toBe(rotated.currentKeyId());
      expect(await rotated.open(row.sealed, { tenantId: row.tenantId, recordId: row.recordId, kind: row.kind })).toBe(`secret-${row.recordId}`);
    }
  });

  it("is idempotent: a second run changes nothing", async () => {
    const { store, rotated } = await seeded();
    const job = new RewrapSecrets({ store, from: rotated, to: rotated });
    await job.execute(["t1", "t2"]);
    expect(await job.execute(["t1", "t2"])).toEqual({ rewrapped: 0, alreadyCurrent: 3, failed: 0 });
  });

  it("survives an interruption: a failed row keeps its old seal, a re-run finishes it", async () => {
    const { store, rotated } = await seeded();
    store.failReplaceOnce = true;
    const job = new RewrapSecrets({ store, from: rotated, to: rotated });
    expect((await job.execute(["t1", "t2"])).failed).toBe(1);
    for (const row of store.rows.values()) expect(await rotated.open(row.sealed, { tenantId: row.tenantId, recordId: row.recordId, kind: row.kind })).toBeTruthy();
    expect(await job.execute(["t1", "t2"])).toMatchObject({ failed: 0 });
    expect([...store.rows.values()].every((r) => r.sealed.keyId === rotated.currentKeyId())).toBe(true);
  });

  it("counts a row it cannot open as failed and leaves it as it was", async () => {
    const { store } = await seeded();
    const unrelated = new AesGcmSecretProtector({ currentKey: k(9) });
    const before = JSON.stringify([...store.rows.values()]);
    expect(await new RewrapSecrets({ store, from: unrelated, to: unrelated }).execute(["t1", "t2"])).toMatchObject({ rewrapped: 0, failed: 3 });
    expect(JSON.stringify([...store.rows.values()])).toBe(before);
  });

  it("does not replace a row a concurrent writer changed", async () => {
    const { store, rotated } = await seeded();
    const [first] = await store.list("t1");
    expect(await store.replace("t1", first!, { keyId: first!.sealed.keyId, ciphertext: "stale" }, first!.sealed)).toBe(false);
  });
});
