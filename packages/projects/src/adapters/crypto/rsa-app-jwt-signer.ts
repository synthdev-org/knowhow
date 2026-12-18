// `AppJwtSigner` adapter for the env-key deployment: opens the connection's sealed private key just long enough to sign,
// then lets it go out of scope. A vault adapter replaces this with a sign-only call and the key never enters the process.

import { createSign } from "node:crypto";

import type { AppJwtSigner, AppKeyRef, SealedSecret, SecretProtector } from "../../domain/secrets.js";

export interface RsaAppJwtSignerDeps {
  readonly protector: Pick<SecretProtector, "open">;
  /** The connection's sealed private key; undefined = no such connection. */
  readonly loadSealedKey: (ref: AppKeyRef) => Promise<SealedSecret | undefined>;
}

const b64url = (input: Buffer | string): string => Buffer.from(input).toString("base64url");

export class RsaAppJwtSigner implements AppJwtSigner {
  constructor(private readonly deps: RsaAppJwtSignerDeps) {}

  async sign(ref: AppKeyRef, claims: Readonly<Record<string, unknown>>): Promise<string> {
    const sealed = await this.deps.loadSealedKey(ref);
    if (!sealed) throw new Error("no GitHub App key for this connection");
    const pem = await this.deps.protector.open(sealed, { tenantId: ref.tenantId, recordId: ref.connectionId, kind: "github_app_private_key" });
    const signingInput = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
    return `${signingInput}.${b64url(createSign("RSA-SHA256").update(signingInput).sign(pem))}`;
  }
}
