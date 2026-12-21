// Phase 7A law (plan-project-onboarding.md "Laws", 7A; always runs, no database): a sealed secret opens only in its own
// context; rotation and rewrap, interrupted anywhere, lose none. The REAL AesGcmSecretProtector and RewrapSecrets run over an
// in-memory sealed-secret store (the port) whose `replace` can be made to crash.
//
// Model: secrets {tenant, record, kind, plaintext} and the list of every key ever made. Actions seal new secrets, rotate the
// current key (the previous keys stay configured, as an operator must keep them until a rewrap has finished), rewrap (clean or
// with crashes), and retire keys no stored row still uses. After every step: each secret opens with its own context to its
// own plaintext; opening it under any other tenant, record or kind fails; no stored value contains a plaintext; after a rewrap
// that did not crash, every row is under the current key.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { AesGcmSecretProtector } from "../packages/projects/src/adapters/crypto/aes-gcm-secret-protector.ts";
import { RewrapSecrets } from "../packages/projects/src/app/rewrap-secrets.ts";
import type { SealedSecret, SealedSecretRef, SealedSecretStore, SecretKind } from "../packages/projects/src/domain/secrets.ts";

const TENANTS = ["t-0", "t-1"];
const KINDS: SecretKind[] = ["github_app_private_key", "github_app_client_secret", "github_pat"];

class Store implements SealedSecretStore {
  rows = new Map<string, SealedSecretRef & { tenantId: string }>();
  crashEvery = 0;
  private n = 0;
  async list(tenantId: string) {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId).map((r) => ({ ...r }));
  }
  async replace(tenantId: string, ref: { kind: SecretKind; recordId: string }, previous: SealedSecret, next: SealedSecret) {
    if (this.crashEvery > 0 && ++this.n % this.crashEvery === 0) throw new Error("crash");
    const key = `${tenantId}/${ref.kind}/${ref.recordId}`;
    const row = this.rows.get(key);
    if (!row || row.sealed.ciphertext !== previous.ciphertext) return false;
    this.rows.set(key, { ...row, sealed: next });
    return true;
  }
}

interface Secret { tenantId: string; recordId: string; kind: SecretKind; plaintext: string }

class SecretsSealLaw extends Law {
  store = new Store();
  keys: Buffer[] = [];
  protector!: AesGcmSecretProtector;
  secrets: Secret[] = [];
  /** keys still configured (current is last) */
  configured: Buffer[] = [];
  /** true from a clean rewrap until the next rotation: every row must then be under the current key */
  allCurrent = false;
  counter = 0;

  given() {
    this.store = new Store();
    this.counter = 0;
    this.keys = [];
    this.configured = [];
    this.secrets = [];
    this.allCurrent = false;
    this.newKey();
  }
  override runs() { return 60; }
  override maxActions() { return 18; }

  private newKey() {
    const key = Buffer.alloc(32, ++this.counter);
    this.keys.push(key);
    this.configured.push(key);
    this.allCurrent = false;
    this.rebuild();
  }
  private rebuild() {
    const current = this.configured[this.configured.length - 1]!;
    this.protector = new AesGcmSecretProtector({ currentKey: current, previousKeys: this.configured.slice(0, -1) });
  }
  private usedKeyIds() {
    return new Set([...this.store.rows.values()].map((r) => r.sealed.keyId));
  }

  actions() {
    return [
      action("seal", { tenant: Gen.choice(TENANTS), kind: Gen.choice(KINDS), n: Gen.int(0, 3) }, async ({ tenant, kind, n }) => {
        const recordId = `rec-${n}`;
        if (this.secrets.some((s) => s.tenantId === tenant && s.recordId === recordId && s.kind === kind)) return;
        const plaintext = `secret-${this.secrets.length}-${tenant}-${recordId}-${kind}`;
        const sealed = await this.protector.seal(plaintext, { tenantId: tenant, recordId, kind });
        this.store.rows.set(`${tenant}/${kind}/${recordId}`, { tenantId: tenant, recordId, kind, sealed });
        this.secrets.push({ tenantId: tenant, recordId, kind, plaintext });
      }),
      action("rotate", {}, async () => {
        if (this.configured.length < 4) this.newKey();
      }),
      action("rewrap", { crashEvery: Gen.choice([0, 0, 2, 3]) }, async ({ crashEvery }) => {
        this.store.crashEvery = crashEvery;
        const result = await new RewrapSecrets({ store: this.store, from: this.protector, to: this.protector }).execute(TENANTS);
        if (crashEvery === 0 && result.failed === 0) this.allCurrent = true;
        this.store.crashEvery = 0;
      }),
      action("retireUnusedKeys", {}, async () => {
        // an operator drops a previous key only once no stored row uses it (what a finished rewrap guarantees)
        const used = this.usedKeyIds();
        const kept = this.configured.filter((k, i) => i === this.configured.length - 1 || used.has(new AesGcmSecretProtector({ currentKey: k }).currentKeyId()));
        if (kept.length !== this.configured.length) {
          this.configured = kept;
          this.rebuild();
        }
      }),
    ];
  }

  async check(c: C) {
    for (const s of this.secrets) {
      const row = this.store.rows.get(`${s.tenantId}/${s.kind}/${s.recordId}`)!;
      const own = { tenantId: s.tenantId, recordId: s.recordId, kind: s.kind };
      c.verify(JSON.stringify(row.sealed).includes(s.plaintext) === false, `a stored value contains its plaintext (${s.kind})`);
      let opened: string | undefined;
      try {
        opened = await this.protector.open(row.sealed, own);
      } catch {
        opened = undefined;
      }
      c.verify(opened === s.plaintext, `secret ${s.tenantId}/${s.kind}/${s.recordId} was lost or changed after rotation/rewrap (got ${opened === undefined ? "an open failure" : "other text"})`);
      for (const other of [{ ...own, tenantId: TENANTS.find((t) => t !== s.tenantId)! }, { ...own, recordId: `${s.recordId}-x` }, { ...own, kind: KINDS.find((k) => k !== s.kind)! }]) {
        const stolen = await this.protector.open(row.sealed, other).then((v) => v, () => undefined);
        c.verify(stolen === undefined, `a sealed ${s.kind} secret opened in a context it was not sealed for (${JSON.stringify(other)})`);
      }
    }
    if (this.allCurrent) {
      const current = this.protector.currentKeyId();
      c.verify([...this.store.rows.values()].every((r) => r.sealed.keyId === current), "a clean rewrap left a row under an old key");
    }
  }
}

lawTest(() => new SecretsSealLaw());
