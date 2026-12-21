import { describe, expect, it } from "vitest";

import { secretProtectorContract } from "../../app/secret-protector-contract.js";
import { SecretOpenError, type SecretContext } from "../../domain/secrets.js";
import { AesGcmSecretProtector, keyIdOf } from "./aes-gcm-secret-protector.js";

const k = (n: number) => Buffer.alloc(32, n);
const ctx: SecretContext = { tenantId: "t", recordId: "r", kind: "github_pat" };

describe("AesGcmSecretProtector passes the SecretProtector contract", () => {
  for (const c of secretProtectorContract(() => new AesGcmSecretProtector({ currentKey: k(1) }))) it(c.name, c.run);
});

describe("AesGcmSecretProtector: every Phase 8 kind is its own AAD", () => {
  const kinds = ["github_pat", "confluence_api_token", "slack_bot_token", "github_issues_token"] as const;
  it.each(kinds)("a %s secret opens only as that kind", async (kind) => {
    const p = new AesGcmSecretProtector({ currentKey: k(1) });
    const sealed = await p.seal("v", { ...ctx, kind });
    expect(await p.open(sealed, { ...ctx, kind })).toBe("v");
    for (const other of kinds.filter((o) => o !== kind)) await expect(p.open(sealed, { ...ctx, kind: other })).rejects.toThrow();
  });
});

describe("AesGcmSecretProtector", () => {
  it("opens a row sealed under a previous key, and seals new ones under the current key", async () => {
    const old = new AesGcmSecretProtector({ currentKey: k(1) });
    const sealed = await old.seal("v", ctx);
    const rotated = new AesGcmSecretProtector({ currentKey: k(2), previousKeys: [k(1)] });
    expect(await rotated.open(sealed, ctx)).toBe("v");
    expect((await rotated.seal("v", ctx)).keyId).toBe(keyIdOf(k(2)));
  });

  it("fails closed once the previous key is dropped", async () => {
    const sealed = await new AesGcmSecretProtector({ currentKey: k(1) }).seal("v", ctx);
    await expect(new AesGcmSecretProtector({ currentKey: k(2) }).open(sealed, ctx)).rejects.toBeInstanceOf(SecretOpenError);
  });

  it("counts a failed open by kind and never puts the value or ciphertext in the error", async () => {
    const failures: string[] = [];
    const p = new AesGcmSecretProtector({ currentKey: k(1), metrics: { secretOpenFailed: (kind) => failures.push(kind) } });
    const sealed = await p.seal("very-secret", ctx);
    const error = await p.open(sealed, { ...ctx, tenantId: "other" }).catch((e: Error) => e);
    expect(failures).toEqual(["github_pat"]);
    expect(String(error)).not.toContain("very-secret");
    expect(String(error)).not.toContain(sealed.ciphertext);
  });

  it("rejects a key of the wrong length", () => {
    expect(() => new AesGcmSecretProtector({ currentKey: Buffer.alloc(16) })).toThrow(/32 bytes/);
    expect(() => new AesGcmSecretProtector({ currentKey: k(1), previousKeys: [Buffer.alloc(5)] })).toThrow(/32 bytes/);
  });

  it("derives a key id that is stable and is not the key", () => {
    expect(keyIdOf(k(1))).toBe(keyIdOf(k(1)));
    expect(keyIdOf(k(1))).not.toBe(keyIdOf(k(2)));
    expect(keyIdOf(k(1))).toMatch(/^[0-9a-f]{8}$/);
  });
});
