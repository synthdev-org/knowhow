import { describe, expect, it, vi } from "vitest";

import { ValidationError } from "../domain/errors.js";
import type { FieldMapping } from "../domain/field-mapping.js";
import type { SigningSecretCipher } from "../domain/signing-secret-cipher.js";
import type { CreateWebhookContainerInput } from "../domain/webhook-container-admin.js";
import type { WebhookContainer } from "../domain/webhook-container.js";
import type { CreateWebhookContainerRecord, WebhookContainerStore } from "../domain/webhook-container-store.js";
import { CreateWebhookContainer } from "./create-webhook-container.js";

const VALID_MAPPING: FieldMapping = { sourceId: "data.id", content: "data.body" };

const VALID_INPUT: CreateWebhookContainerInput = {
  tenantId: "tenant-1",
  name: "Zapier feed",
  fieldMapping: VALID_MAPPING,
  format: "markdown",
  scopes: ["general"],
  trustTier: 3,
  sensitivity: "internal",
};

function fakeCipher(): { cipher: Pick<SigningSecretCipher, "encrypt">; encrypt: ReturnType<typeof vi.fn> } {
  const encrypt = vi.fn((plaintext: string): Buffer => Buffer.from(`encrypted:${plaintext}`));
  return { cipher: { encrypt }, encrypt };
}

function fakeStore(overrides?: Partial<WebhookContainer>): { store: Pick<WebhookContainerStore, "insert">; insert: ReturnType<typeof vi.fn> } {
  const insert = vi.fn(async (input: CreateWebhookContainerRecord): Promise<WebhookContainer> => ({
    tenantId: input.tenantId,
    id: "container-1",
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
    ...overrides,
  }));
  return { store: { insert }, insert };
}

describe("CreateWebhookContainer", () => {
  it("inserts and returns the container on valid input, defaulting no-secret-configured fields", async () => {
    const { store, insert } = fakeStore();
    const { cipher, encrypt } = fakeCipher();
    const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

    const result = await useCase.execute(VALID_INPUT);

    expect(insert).toHaveBeenCalledWith({
      ...VALID_INPUT,
      signingSecretCiphertext: null,
      signingHeaderName: null,
      signingToleranceSeconds: 300,
      fullSyncEnabled: false,
    });
    expect(encrypt).not.toHaveBeenCalled();
    expect(result.id).toBe("container-1");
    expect(result.status).toBe("active");
  });

  it("rejects an empty name without touching the store", async () => {
    const { store, insert } = fakeStore();
    const { cipher } = fakeCipher();
    const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

    await expect(useCase.execute({ ...VALID_INPUT, name: "  " })).rejects.toBeInstanceOf(ValidationError);
    expect(insert).not.toHaveBeenCalled();
  });

  it("rejects an invalid fieldMapping path without touching the store", async () => {
    const { store, insert } = fakeStore();
    const { cipher } = fakeCipher();
    const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

    await expect(useCase.execute({ ...VALID_INPUT, fieldMapping: { sourceId: "a..b", content: "data.body" } })).rejects.toBeInstanceOf(ValidationError);
    expect(insert).not.toHaveBeenCalled();
  });

  it("rejects empty scopes without touching the store", async () => {
    const { store, insert } = fakeStore();
    const { cipher } = fakeCipher();
    const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

    await expect(useCase.execute({ ...VALID_INPUT, scopes: [] })).rejects.toBeInstanceOf(ValidationError);
    expect(insert).not.toHaveBeenCalled();
  });

  it("rejects an out-of-range trustTier without touching the store", async () => {
    const { store, insert } = fakeStore();
    const { cipher } = fakeCipher();
    const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

    // @ts-expect-error — deliberately out-of-range to prove the runtime guard fires
    await expect(useCase.execute({ ...VALID_INPUT, trustTier: 7 })).rejects.toBeInstanceOf(ValidationError);
    expect(insert).not.toHaveBeenCalled();
  });

  it("rejects an out-of-range sensitivity without touching the store", async () => {
    const { store, insert } = fakeStore();
    const { cipher } = fakeCipher();
    const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

    // @ts-expect-error — deliberately invalid to prove the runtime guard fires
    await expect(useCase.execute({ ...VALID_INPUT, sensitivity: "top-secret" })).rejects.toBeInstanceOf(ValidationError);
    expect(insert).not.toHaveBeenCalled();
  });

  it("names the offending field on rejection", async () => {
    const { store } = fakeStore();
    const { cipher } = fakeCipher();
    const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

    try {
      await useCase.execute({ ...VALID_INPUT, scopes: [] });
      expect.fail("expected execute to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).field).toBe("scopes");
    }
  });

  // plan-webhook-completion.md Phase 2 — HMAC signing fields.
  describe("HMAC signing fields", () => {
    it("encrypts a valid signingSecret via the injected cipher before ever reaching the store", async () => {
      const { store, insert } = fakeStore();
      const { cipher, encrypt } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      await useCase.execute({ ...VALID_INPUT, signingSecret: "sixteen-char-secret", signingHeaderName: "x-webhook-signature" });

      expect(encrypt).toHaveBeenCalledWith("sixteen-char-secret");
      expect(insert).toHaveBeenCalledWith(
        expect.objectContaining({
          signingSecretCiphertext: Buffer.from("encrypted:sixteen-char-secret"),
          signingHeaderName: "x-webhook-signature",
          signingToleranceSeconds: 300,
        }),
      );
    });

    it("honors an explicit signingToleranceSeconds override instead of the 300s default", async () => {
      const { store, insert } = fakeStore();
      const { cipher } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      await useCase.execute({
        ...VALID_INPUT,
        signingSecret: "sixteen-char-secret",
        signingHeaderName: "x-webhook-signature",
        signingToleranceSeconds: 60,
      });

      expect(insert).toHaveBeenCalledWith(expect.objectContaining({ signingToleranceSeconds: 60 }));
    });

    it("rejects a signingSecret shorter than 16 characters without touching the store or the cipher", async () => {
      const { store, insert } = fakeStore();
      const { cipher, encrypt } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      await expect(
        useCase.execute({ ...VALID_INPUT, signingSecret: "too-short", signingHeaderName: "x-webhook-signature" }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(insert).not.toHaveBeenCalled();
      expect(encrypt).not.toHaveBeenCalled();
    });

    it("names signingSecret as the offending field for a too-short secret", async () => {
      const { store } = fakeStore();
      const { cipher } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      try {
        await useCase.execute({ ...VALID_INPUT, signingSecret: "short", signingHeaderName: "x-webhook-signature" });
        expect.fail("expected execute to reject");
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).field).toBe("signingSecret");
      }
    });

    it("rejects an empty signingHeaderName without touching the store", async () => {
      const { store, insert } = fakeStore();
      const { cipher } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      await expect(
        useCase.execute({ ...VALID_INPUT, signingSecret: "sixteen-char-secret", signingHeaderName: "   " }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(insert).not.toHaveBeenCalled();
    });

    it("rejects a signingSecret with no signingHeaderName at all — a secret with nowhere to look can never be verified", async () => {
      const { store, insert } = fakeStore();
      const { cipher } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      try {
        await useCase.execute({ ...VALID_INPUT, signingSecret: "sixteen-char-secret" });
        expect.fail("expected execute to reject");
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).field).toBe("signingHeaderName");
      }
      expect(insert).not.toHaveBeenCalled();
    });

    it("rejects a signingHeaderName with no signingSecret at all — a header with nothing behind it is a dead configuration knob", async () => {
      const { store, insert } = fakeStore();
      const { cipher } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      try {
        await useCase.execute({ ...VALID_INPUT, signingHeaderName: "x-webhook-signature" });
        expect.fail("expected execute to reject");
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).field).toBe("signingHeaderName");
      }
      expect(insert).not.toHaveBeenCalled();
    });

    it("rejects a non-positive signingToleranceSeconds without touching the store", async () => {
      const { store, insert } = fakeStore();
      const { cipher } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      await expect(useCase.execute({ ...VALID_INPUT, signingToleranceSeconds: 0 })).rejects.toBeInstanceOf(ValidationError);
      expect(insert).not.toHaveBeenCalled();
    });

    it("rejects a non-integer signingToleranceSeconds without touching the store", async () => {
      const { store, insert } = fakeStore();
      const { cipher } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      await expect(useCase.execute({ ...VALID_INPUT, signingToleranceSeconds: 1.5 })).rejects.toBeInstanceOf(ValidationError);
      expect(insert).not.toHaveBeenCalled();
    });
  });

  // plan-webhook-completion.md Phase 4 — the HMAC-required-for-full-sync
  // invariant's app-level pre-check. A create always starts from nothing, so
  // "does the resulting row have a signing secret" is simply "did THIS call
  // supply one" — no read-then-write ambiguity, unlike update (see that
  // file's own dedicated test suite for the richer cases).
  describe("full-sync reconciliation opt-in", () => {
    it("succeeds when fullSyncEnabled: true is paired with a signingSecret on the same call", async () => {
      const { store, insert } = fakeStore();
      const { cipher } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      await useCase.execute({ ...VALID_INPUT, fullSyncEnabled: true, signingSecret: "sixteen-char-secret", signingHeaderName: "x-webhook-signature" });

      expect(insert).toHaveBeenCalledWith(expect.objectContaining({ fullSyncEnabled: true }));
    });

    it("rejects fullSyncEnabled: true with no signingSecret on this call, naming fullSyncEnabled as the offending field", async () => {
      const { store, insert } = fakeStore();
      const { cipher } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      try {
        await useCase.execute({ ...VALID_INPUT, fullSyncEnabled: true });
        expect.fail("expected execute to reject");
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).field).toBe("fullSyncEnabled");
      }
      expect(insert).not.toHaveBeenCalled();
    });

    it("defaults fullSyncEnabled to false when omitted", async () => {
      const { store, insert } = fakeStore();
      const { cipher } = fakeCipher();
      const useCase = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      await useCase.execute(VALID_INPUT);

      expect(insert).toHaveBeenCalledWith(expect.objectContaining({ fullSyncEnabled: false }));
    });
  });

  describe("reserved container refs", () => {
    it("rejects a name equal to an injected reserved ref, case-insensitively, without inserting", async () => {
      const { store, insert } = fakeStore();
      const { cipher } = fakeCipher();
      const useCase = new CreateWebhookContainer({
        webhookContainerStore: store,
        signingSecretCipher: cipher,
        reservedContainerRefs: ["agent-notes"],
      });

      await expect(useCase.execute({ ...VALID_INPUT, name: " Agent-Notes " })).rejects.toMatchObject({
        name: "ValidationError",
        field: "name",
      });
      expect(insert).not.toHaveBeenCalled();
    });

    it("accepts any other name when reserved refs are injected, and when none are", async () => {
      const { store, insert } = fakeStore();
      const { cipher } = fakeCipher();
      const withReserved = new CreateWebhookContainer({
        webhookContainerStore: store,
        signingSecretCipher: cipher,
        reservedContainerRefs: ["agent-notes"],
      });
      const without = new CreateWebhookContainer({ webhookContainerStore: store, signingSecretCipher: cipher });

      await withReserved.execute(VALID_INPUT);
      await without.execute({ ...VALID_INPUT, name: "agent-notes" });

      expect(insert).toHaveBeenCalledTimes(2);
    });
  });
});
