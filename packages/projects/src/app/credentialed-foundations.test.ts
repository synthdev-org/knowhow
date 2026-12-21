// Phase 8A: the credential foundations every credentialed source type builds on (sealing per kind, the opener the
// per-connector resolvers read through, replace -> retry, presence flag). A fake descriptor stands in for 8B-8D's.
import { describe, expect, it } from "vitest";

import { AesGcmSecretProtector } from "../adapters/crypto/aes-gcm-secret-protector.js";
import { ValidationError } from "../domain/errors.js";
import { SOURCE_SECRET_KIND, SecretOpenError, type SecretKind } from "../domain/secrets.js";
import type { SourceTypeDescriptor } from "../domain/ports.js";
import { projectInstanceKey } from "../domain/project.js";
import { ProjectAdminService } from "./project-admin-service.js";
import { ProjectSourceCredentialOpener } from "./source-credential-opener.js";
import { InMemoryProjectStore, RecordingContainerPolicyClearer } from "./test-support.js";

const TYPES = ["confluence", "slack", "github"] as const;
const TOKEN = "xoxb-super-secret-token-value";
const TOKEN2 = "xoxb-another-secret-token-value";

function fakeDescriptor(source: string): SourceTypeDescriptor {
  return {
    source,
    async validate(config) {
      const token = typeof config.token === "string" ? config.token : "";
      if (token === "") throw new ValidationError("token", "is required");
      return { containerKey: String(config.key ?? "K1"), config: { key: config.key ?? "K1" }, secret: { kind: SOURCE_SECRET_KIND[source]!, value: token } };
    },
  };
}

function world(opts: { retrier?: (t: string, i: string, k: string) => Promise<void> } = {}) {
  const store = new InMemoryProjectStore();
  const protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 5) });
  const warnings: Array<[string, unknown]> = [];
  const service = new ProjectAdminService({
    store,
    descriptors: new Map(TYPES.map((t) => [t, fakeDescriptor(t)])),
    reservedKeys: { list: async () => [] },
    containerPolicy: new RecordingContainerPolicyClearer(),
    secrets: protector,
    retrier: opts.retrier ? { retry: opts.retrier } : undefined,
    logger: { warn: (event, fields) => void warnings.push([event, fields]) },
  });
  return { service, store, protector, warnings, opener: new ProjectSourceCredentialOpener({ store, protector }) };
}
const src = (source: string, token = TOKEN, key = "K1") => ({ source, config: { token, key }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const });

describe("credentialed sources: sealing per kind", () => {
  it.each(TYPES)("%s: seals under its own kind, bound to tenant and source id, never in the stored source", async (type) => {
    const { service, store, protector } = world();
    const { project } = await service.create({ tenantId: "t1", name: "p", policy: { llmEnrichment: false }, sources: [src(type)] });
    const source = (await service.get("t1", project.id)).sources[0]!;
    const kind = SOURCE_SECRET_KIND[type]!;
    expect(JSON.stringify(source)).not.toContain(TOKEN);
    const sealed = (await store.getSourceSecret("t1", source.id))!;
    expect(JSON.stringify(sealed)).not.toContain(TOKEN);
    expect(await protector.open(sealed, { tenantId: "t1", recordId: source.id, kind })).toBe(TOKEN);
    for (const other of ["github_pat", ...Object.values(SOURCE_SECRET_KIND)].filter((k) => k !== kind) as SecretKind[]) {
      await expect(protector.open(sealed, { tenantId: "t1", recordId: source.id, kind: other })).rejects.toThrow();
    }
    await expect(protector.open(sealed, { tenantId: "t2", recordId: source.id, kind })).rejects.toThrow();
  });

  it("with no protector wired the credential is rejected, never stored", async () => {
    const store = new InMemoryProjectStore();
    const service = new ProjectAdminService({ store, descriptors: new Map([["slack", fakeDescriptor("slack")]]), reservedKeys: { list: async () => [] }, containerPolicy: new RecordingContainerPolicyClearer() });
    await expect(service.create({ tenantId: "t1", name: "p", policy: { llmEnrichment: false }, sources: [src("slack")] })).rejects.toThrow(/not enabled/);
    expect(store.secrets.size).toBe(0);
  });
});

describe("ProjectSourceCredentialOpener", () => {
  it("opens a source's credential with the kind its type implies", async () => {
    const { service, opener } = world();
    const { project } = await service.create({ tenantId: "t1", name: "p", policy: { llmEnrichment: false }, sources: [src("slack")] });
    const s = (await service.get("t1", project.id)).sources[0]!;
    expect(await opener.open({ tenantId: "t1", id: s.id, source: "slack" })).toBe(TOKEN);
  });

  it("fails closed: another tenant, the wrong type (kind), a source with no secret, an unknown type", async () => {
    const { service, opener } = world();
    const { project } = await service.create({ tenantId: "t1", name: "p", policy: { llmEnrichment: false }, sources: [src("slack")] });
    const s = (await service.get("t1", project.id)).sources[0]!;
    await expect(opener.open({ tenantId: "t2", id: s.id, source: "slack" })).rejects.toBeInstanceOf(SecretOpenError);
    await expect(opener.open({ tenantId: "t1", id: s.id, source: "confluence" })).rejects.toBeInstanceOf(SecretOpenError);
    await expect(opener.open({ tenantId: "t1", id: "nope", source: "slack" })).rejects.toBeInstanceOf(SecretOpenError);
    await expect(opener.open({ tenantId: "t1", id: s.id, source: "notion" })).rejects.toThrow(/no credential kind/);
  });

  it("an open failure carries no secret or ciphertext", async () => {
    const { service, opener, store } = world();
    const { project } = await service.create({ tenantId: "t1", name: "p", policy: { llmEnrichment: false }, sources: [src("slack")] });
    const s = (await service.get("t1", project.id)).sources[0]!;
    const sealed = (await store.getSourceSecret("t1", s.id))!;
    const error = await opener.open({ tenantId: "t2", id: s.id, source: "slack" }).catch((e: unknown) => e as Error);
    expect(String(error)).not.toContain(TOKEN);
    expect(String(error)).not.toContain(sealed.ciphertext);
  });
});

describe("replacing a credential", () => {
  it("clears the quarantine through the retrier, keyed by the project's instance and the container", async () => {
    const calls: string[][] = [];
    const { service } = world({ retrier: async (...a) => void calls.push(a) });
    const { project } = await service.create({ tenantId: "t1", name: "p", policy: { llmEnrichment: false }, sources: [src("slack")] });
    const s = (await service.get("t1", project.id)).sources[0]!;
    await service.updateSource({ tenantId: "t1", projectId: project.id, sourceId: s.id, config: { token: TOKEN2, key: "K1" } });
    expect(calls).toEqual([["t1", projectInstanceKey(project.id, "slack"), "K1"]]);
  });

  it("a retrier failure is logged without detail and never fails the write", async () => {
    const { service, store, protector, warnings } = world({ retrier: async () => { throw new Error(`boom ${TOKEN2}`); } });
    const { project } = await service.create({ tenantId: "t1", name: "p", policy: { llmEnrichment: false }, sources: [src("slack")] });
    const s = (await service.get("t1", project.id)).sources[0]!;
    await service.updateSource({ tenantId: "t1", projectId: project.id, sourceId: s.id, config: { token: TOKEN2, key: "K1" } });
    expect(await protector.open((await store.getSourceSecret("t1", s.id))!, { tenantId: "t1", recordId: s.id, kind: "slack_bot_token" })).toBe(TOKEN2);
    expect(warnings.map(([e]) => e)).toEqual(["project_source_retry_failed"]);
    expect(JSON.stringify(warnings)).not.toContain(TOKEN2);
  });

  it("an update with no new credential does not retry", async () => {
    const calls: string[][] = [];
    const { service } = world({ retrier: async (...a) => void calls.push(a) });
    const { project } = await service.create({ tenantId: "t1", name: "p", policy: { llmEnrichment: false }, sources: [src("slack")] });
    const s = (await service.get("t1", project.id)).sources[0]!;
    await service.updateSource({ tenantId: "t1", projectId: project.id, sourceId: s.id, status: "disabled" });
    expect(calls).toEqual([]);
  });
});

describe("sourceIdsWithSecret", () => {
  it("lists only this tenant's sources that hold a credential (a flag, not a value)", async () => {
    const { service } = world();
    const a = await service.create({ tenantId: "t1", name: "a", policy: { llmEnrichment: false }, sources: [src("slack")] });
    await service.create({ tenantId: "t2", name: "b", policy: { llmEnrichment: false }, sources: [src("slack")] });
    const ids = await service.sourceIdsWithSecret("t1");
    expect([...ids]).toEqual([a.sources[0]!.id]);
  });
});
