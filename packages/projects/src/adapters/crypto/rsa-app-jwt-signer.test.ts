import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import { AesGcmSecretProtector } from "./aes-gcm-secret-protector.js";
import { RsaAppJwtSigner } from "./rsa-app-jwt-signer.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

describe("RsaAppJwtSigner", () => {
  it("signs an RS256 JWT the app's public key verifies, with the sealed key opened only for that connection", async () => {
    const protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 3) });
    const ref = { tenantId: "t", connectionId: "c" };
    const sealed = await protector.seal(privateKey, { tenantId: "t", recordId: "c", kind: "github_app_private_key" });
    const signer = new RsaAppJwtSigner({ protector, loadSealedKey: async (r) => (r.connectionId === "c" ? sealed : undefined) });

    const jwt = await signer.sign(ref, { iss: "7", iat: 1, exp: 2 });
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toEqual({ iss: "7", iat: 1, exp: 2 });
    const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(createPublicKey(privateKey), Buffer.from(s!, "base64url"));
    expect(ok).toBe(true);
  });

  it("refuses a key sealed for a different connection (context-bound)", async () => {
    const protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 3) });
    const sealedForOther = await protector.seal(privateKey, { tenantId: "t", recordId: "other", kind: "github_app_private_key" });
    const signer = new RsaAppJwtSigner({ protector, loadSealedKey: async () => sealedForOther });
    await expect(signer.sign({ tenantId: "t", connectionId: "c" }, {})).rejects.toThrow(/could not be opened/);
  });

  it("fails when the connection has no key", async () => {
    const signer = new RsaAppJwtSigner({ protector: new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 3) }), loadSealedKey: async () => undefined });
    await expect(signer.sign({ tenantId: "t", connectionId: "c" }, {})).rejects.toThrow(/no GitHub App key/);
  });
});
