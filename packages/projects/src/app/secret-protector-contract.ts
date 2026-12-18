// Contract suite every `SecretProtector` adapter must pass (a vault adapter is tested by running it). Framework-free:
// the caller registers each case with its own test runner.

import type { SecretContext, SecretProtector } from "../domain/secrets.js";

export interface ContractCase {
  readonly name: string;
  run(): Promise<void>;
}

const ctx: SecretContext = { tenantId: "t1", recordId: "r1", kind: "github_pat" };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function rejects(run: () => Promise<unknown>, message: string): Promise<void> {
  let failed = false;
  try {
    await run();
  } catch {
    failed = true;
  }
  assert(failed, message);
}

export function secretProtectorContract(make: () => SecretProtector): readonly ContractCase[] {
  return [
    {
      name: "opens what it sealed, in the same context",
      run: async () => {
        const p = make();
        assert((await p.open(await p.seal("s3cret", ctx), ctx)) === "s3cret", "round trip");
      },
    },
    {
      name: "never carries the plaintext in the sealed value",
      run: async () => {
        const sealed = await make().seal("s3cret-plaintext", ctx);
        assert(!JSON.stringify(sealed).includes("s3cret-plaintext"), "plaintext leaked into the sealed value");
      },
    },
    {
      name: "does not open in another tenant, record or kind",
      run: async () => {
        const p = make();
        const sealed = await p.seal("s3cret", ctx);
        await rejects(() => p.open(sealed, { ...ctx, tenantId: "t2" }), "opened for another tenant");
        await rejects(() => p.open(sealed, { ...ctx, recordId: "r2" }), "opened for another record");
        await rejects(() => p.open(sealed, { ...ctx, kind: "github_app_private_key" }), "opened for another kind");
      },
    },
    {
      name: "fails closed on an unknown keyId",
      run: async () => {
        const p = make();
        const sealed = await p.seal("s3cret", ctx);
        await rejects(() => p.open({ ...sealed, keyId: "nope" }, ctx), "opened under an unknown key id");
      },
    },
    {
      name: "fails closed on a tampered ciphertext",
      run: async () => {
        const p = make();
        const sealed = await p.seal("s3cret", ctx);
        const bytes = Buffer.from(sealed.ciphertext, "base64");
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
        await rejects(() => p.open({ ...sealed, ciphertext: bytes.toString("base64") }, ctx), "opened a tampered value");
      },
    },
    {
      name: "reports the key id it seals under",
      run: async () => {
        const p = make();
        assert((await p.seal("x", ctx)).keyId === p.currentKeyId(), "keyId mismatch");
      },
    },
  ];
}
