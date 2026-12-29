// AES-256-GCM `SecretProtector` over @knowhow/crypto, keyed by PROJECTS_CREDENTIAL_ENCRYPTION_KEY (own env var, read and
// validated at the composition root; this adapter never reads process.env, rule 13). The context is bound as additional
// authenticated data, so a row copied to another tenant, record or kind cannot be opened.

import { createHash } from "node:crypto";

import { AES_256_GCM_KEY_BYTES, decryptAes256Gcm, encryptAes256Gcm } from "@knowhow/crypto";

import { NOOP_SECRET_METRICS, SecretOpenError, type SealedSecret, type SecretContext, type SecretMetrics, type SecretProtector } from "../../domain/secrets.js";

export interface AesGcmSecretProtectorDeps {
  readonly currentKey: Buffer;
  /** Older keys that still open rows sealed before a rotation. */
  readonly previousKeys?: readonly Buffer[];
  readonly metrics?: SecretMetrics;
}

/** Stable id of a key, derived from it: the first 8 hex of its SHA-256 (not reversible, safe to store beside the ciphertext). */
export function keyIdOf(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 8);
}

/** JSON-encoded array, so ("a","bc") and ("ab","c") can never produce the same bytes. */
export function contextAad(context: SecretContext): Buffer {
  return Buffer.from(JSON.stringify([context.tenantId, context.recordId, context.kind]), "utf8");
}

export class AesGcmSecretProtector implements SecretProtector {
  private readonly keys = new Map<string, Buffer>();
  private readonly current: { id: string; key: Buffer };

  constructor(private readonly deps: AesGcmSecretProtectorDeps) {
    for (const key of [deps.currentKey, ...(deps.previousKeys ?? [])]) {
      if (key.length !== AES_256_GCM_KEY_BYTES) throw new Error(`AesGcmSecretProtector: every key must be exactly ${AES_256_GCM_KEY_BYTES} bytes`);
    }
    this.current = { id: keyIdOf(deps.currentKey), key: deps.currentKey };
    for (const key of deps.previousKeys ?? []) this.keys.set(keyIdOf(key), key);
    this.keys.set(this.current.id, this.current.key);
  }

  currentKeyId(): string {
    return this.current.id;
  }

  seal(plaintext: string, context: SecretContext): Promise<SealedSecret> {
    return Promise.resolve({ keyId: this.current.id, ciphertext: encryptAes256Gcm(this.current.key, plaintext, contextAad(context)).toString("base64") });
  }

  async open(sealed: SealedSecret, context: SecretContext): Promise<string> {
    try {
      const key = this.keys.get(sealed.keyId);
      if (!key) throw new Error("unknown key id");
      return decryptAes256Gcm(key, Buffer.from(sealed.ciphertext, "base64"), contextAad(context));
    } catch {
      (this.deps.metrics ?? NOOP_SECRET_METRICS).secretOpenFailed(context.kind);
      throw new SecretOpenError(context.kind);
    }
  }
}
