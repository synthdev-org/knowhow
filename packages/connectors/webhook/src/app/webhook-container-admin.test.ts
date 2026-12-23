// Proves WebhookContainerAdminService actually satisfies the WebhookContainerAdmin
// port it declares `implements` — i.e. that accounts/app's Phase 3 wrappers
// (which depend on WebhookContainerAdmin) can be composed with this module's
// real implementation, not just a hand-written fake.

import { describe, expect, it, vi } from "vitest";

import { ValidationError, WebhookContainerNotFoundError } from "../domain/errors.js";
import type { FieldMapping } from "../domain/field-mapping.js";
import type { CreateWebhookContainerInput, UpdateWebhookContainerInput } from "../domain/webhook-container-admin.js";
import type { WebhookContainer } from "../domain/webhook-container.js";
import type { SigningSecretCipher } from "../domain/signing-secret-cipher.js";
import type { CreateWebhookContainerRecord, UpdateWebhookContainerRecord, WebhookContainerStore } from "../domain/webhook-container-store.js";
import { WebhookContainerAdminService } from "./webhook-container-admin.js";

const VALID_MAPPING: FieldMapping = { sourceId: "data.id", content: "data.body" };

const VALID_CREATE_INPUT: CreateWebhookContainerInput = {
  tenantId: "tenant-1",
  name: "Zapier feed",
  fieldMapping: VALID_MAPPING,
  format: "markdown",
  scopes: ["general"],
  trustTier: 3,
  sensitivity: "internal",
};

function containerFrom(input: CreateWebhookContainerRecord | UpdateWebhookContainerRecord, id = "container-1"): WebhookContainer {
  return {
    tenantId: input.tenantId,
    id,
    name: input.name,
    fieldMapping: input.fieldMapping,
    format: input.format,
    scopes: input.scopes,
    trustTier: input.trustTier,
    sensitivity: input.sensitivity,
    status: "active",
    signingSecretCiphertext: input.signingSecretCiphertext ?? null,
    signingHeaderName: input.signingHeaderName ?? null,
    signingToleranceSeconds: input.signingToleranceSeconds ?? 300,
    fullSyncEnabled: input.fullSyncEnabled ?? false,
    lastReconciliationAt: null,
    lastReconciliationDeletedCount: null,
    lastReconciliationError: null,
    createdAt: "2026-08-05T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
  };
}

function fakeCipher(): Pick<SigningSecretCipher, "encrypt"> & { encrypt: ReturnType<typeof vi.fn> } {
  return { encrypt: vi.fn((plaintext: string): Buffer => Buffer.from(`encrypted:${plaintext}`)) };
}

function fakeStore(): {
  store: Pick<WebhookContainerStore, "insert" | "update" | "disable" | "findById">;
  insert: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  disable: ReturnType<typeof vi.fn>;
  findById: ReturnType<typeof vi.fn>;
} {
  const insert = vi.fn(async (input: CreateWebhookContainerRecord) => containerFrom(input));
  const update = vi.fn(async (input: UpdateWebhookContainerRecord) => containerFrom(input));
  const disable = vi.fn(async () => true);
  // update() (plan-webhook-completion.md Phase 4) now reads the current row
  // first — every test in this file exercises a container with NO existing
  // signing secret, so a fixed "no secret configured" row is a faithful
  // default for the tests below (none of which assert on the "leave
  // unchanged" resolution itself — that behavior has its own dedicated
  // coverage in update-webhook-container.test.ts).
  const findById = vi.fn(async () => containerFrom({ tenantId: "tenant-1", name: "existing", fieldMapping: VALID_MAPPING, format: "markdown", scopes: ["general"], trustTier: 3, sensitivity: "internal" }));
  return { store: { insert, update, disable, findById }, insert, update, disable, findById };
}

describe("WebhookContainerAdminService", () => {
  it("satisfies the WebhookContainerAdmin port shape (structural — compiles only if create/update/disable are all present)", () => {
    const { store } = fakeStore();
    const admin: import("../domain/webhook-container-admin.js").WebhookContainerAdmin = new WebhookContainerAdminService({
      webhookContainerStore: store,
      signingSecretCipher: fakeCipher(),
    });
    expect(admin.create).toBeInstanceOf(Function);
    expect(admin.update).toBeInstanceOf(Function);
    expect(admin.disable).toBeInstanceOf(Function);
  });

  it("delegates create() to CreateWebhookContainer's own write-time validation and store insert", async () => {
    const { store, insert } = fakeStore();
    const admin = new WebhookContainerAdminService({ webhookContainerStore: store, signingSecretCipher: fakeCipher() });

    const result = await admin.create(VALID_CREATE_INPUT);

    expect(insert).toHaveBeenCalledWith({
      ...VALID_CREATE_INPUT,
      signingSecretCiphertext: null,
      signingHeaderName: null,
      signingToleranceSeconds: 300,
      fullSyncEnabled: false,
    });
    expect(result.id).toBe("container-1");

    await expect(admin.create({ ...VALID_CREATE_INPUT, scopes: [] })).rejects.toBeInstanceOf(ValidationError);
  });

  it("forwards reservedContainerRefs so create() rejects a reserved name without inserting", async () => {
    const { store, insert } = fakeStore();
    const admin = new WebhookContainerAdminService({
      webhookContainerStore: store,
      signingSecretCipher: fakeCipher(),
      reservedContainerRefs: ["agent-notes"],
    });

    await expect(admin.create({ ...VALID_CREATE_INPUT, name: "Agent-Notes" })).rejects.toBeInstanceOf(ValidationError);
    expect(insert).not.toHaveBeenCalled();
  });

  it("delegates update() to UpdateWebhookContainer, propagating a not-found miss", async () => {
    const { store, update } = fakeStore();
    const admin = new WebhookContainerAdminService({ webhookContainerStore: store, signingSecretCipher: fakeCipher() });
    const updateInput: UpdateWebhookContainerInput = { ...VALID_CREATE_INPUT, id: "container-1" };

    const result = await admin.update(updateInput);

    expect(update).toHaveBeenCalledWith({
      ...updateInput,
      signingSecretCiphertext: null,
      signingHeaderName: null,
      signingToleranceSeconds: 300,
      fullSyncEnabled: false,
    });
    expect(result.id).toBe("container-1");

    update.mockResolvedValueOnce(null);
    await expect(admin.update(updateInput)).rejects.toBeInstanceOf(WebhookContainerNotFoundError);
  });

  it("delegates disable() to DisableWebhookContainer, propagating a not-found miss", async () => {
    const { store, disable } = fakeStore();
    const admin = new WebhookContainerAdminService({ webhookContainerStore: store, signingSecretCipher: fakeCipher() });

    await admin.disable({ tenantId: "tenant-1", id: "container-1" });
    expect(disable).toHaveBeenCalledWith("tenant-1", "container-1");

    disable.mockResolvedValueOnce(false);
    await expect(admin.disable({ tenantId: "tenant-1", id: "missing" })).rejects.toBeInstanceOf(WebhookContainerNotFoundError);
  });

  it("shares one injected SigningSecretCipher across both create and update", async () => {
    const { store } = fakeStore();
    const cipher = fakeCipher();
    const admin = new WebhookContainerAdminService({ webhookContainerStore: store, signingSecretCipher: cipher });

    await admin.create({ ...VALID_CREATE_INPUT, signingSecret: "sixteen-char-secret", signingHeaderName: "x-webhook-signature" });
    await admin.update({ ...VALID_CREATE_INPUT, id: "container-1", signingSecret: "another-sixteen-char", signingHeaderName: "x-webhook-signature" });

    expect(cipher.encrypt).toHaveBeenCalledTimes(2);
    expect(cipher.encrypt).toHaveBeenNthCalledWith(1, "sixteen-char-secret");
    expect(cipher.encrypt).toHaveBeenNthCalledWith(2, "another-sixteen-char");
  });
});
