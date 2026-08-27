import { describe, expect, it, vi } from "vitest";

import { ValidationError, WebhookContainerNotFoundError } from "../domain/errors.js";
import type { FieldMapping } from "../domain/field-mapping.js";
import type { UpdateWebhookContainerInput } from "../domain/webhook-container-admin.js";
import type { WebhookContainer } from "../domain/webhook-container.js";
import type { SigningSecretCipher } from "../domain/signing-secret-cipher.js";
import type { UpdateWebhookContainerRecord } from "../domain/webhook-container-store.js";
import { UpdateWebhookContainer } from "./update-webhook-container.js";

const VALID_MAPPING: FieldMapping = { sourceId: "data.id", content: "data.body" };

const VALID_INPUT: UpdateWebhookContainerInput = {
  tenantId: "tenant-1",
  id: "container-1",
  name: "Renamed feed",
  fieldMapping: VALID_MAPPING,
  format: "plaintext",
  scopes: ["general"],
  trustTier: 2,
  sensitivity: "restricted",
};

const EXISTING_CONTAINER_NO_SECRET: WebhookContainer = {
  tenantId: "tenant-1",
  id: "container-1",
  name: "Original feed",
  fieldMapping: VALID_MAPPING,
  format: "markdown",
  scopes: ["general"],
  trustTier: 3,
  sensitivity: "internal",
  status: "active",
  signingSecretCiphertext: null,
  signingHeaderName: null,
  signingToleranceSeconds: 300,
  fullSyncEnabled: false,
  lastReconciliationAt: null,
  lastReconciliationDeletedCount: null,
  lastReconciliationError: null,
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

const EXISTING_CONTAINER_WITH_SECRET: WebhookContainer = {
  ...EXISTING_CONTAINER_NO_SECRET,
  signingSecretCiphertext: Buffer.from("existing-ciphertext"),
  signingHeaderName: "x-webhook-signature",
  signingToleranceSeconds: 120,
};

function fakeCipher(): { cipher: Pick<SigningSecretCipher, "encrypt">; encrypt: ReturnType<typeof vi.fn> } {
  const encrypt = vi.fn((plaintext: string): Buffer => Buffer.from(`encrypted:${plaintext}`));
  return { cipher: { encrypt }, encrypt };
}

function containerFromRecord(input: UpdateWebhookContainerRecord): WebhookContainer {
  return {
    tenantId: input.tenantId,
    id: input.id,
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
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
  };
}

type FindByIdMock = ReturnType<typeof vi.fn<(tenantId: string, id: string) => Promise<WebhookContainer | null>>>;
type UpdateMock = ReturnType<typeof vi.fn<(input: UpdateWebhookContainerRecord) => Promise<WebhookContainer | null>>>;

function buildUseCase(overrides?: {
  findById?: FindByIdMock;
  update?: UpdateMock;
  cipher?: Pick<SigningSecretCipher, "encrypt">;
}): { useCase: UpdateWebhookContainer; update: UpdateMock; findById: FindByIdMock; encrypt?: ReturnType<typeof vi.fn> } {
  const findById: FindByIdMock = overrides?.findById ?? vi.fn(async () => EXISTING_CONTAINER_NO_SECRET);
  const update: UpdateMock = overrides?.update ?? vi.fn(async (input: UpdateWebhookContainerRecord) => containerFromRecord(input));
  const { cipher, encrypt } = overrides?.cipher ? { cipher: overrides.cipher, encrypt: undefined } : fakeCipher();
  const useCase = new UpdateWebhookContainer({ webhookContainerStore: { findById, update }, signingSecretCipher: cipher });
  return { useCase, update, findById, encrypt };
}

describe("UpdateWebhookContainer", () => {
  it("updates and returns the container on valid input, defaulting no-secret-configured fields", async () => {
    const { useCase, update } = buildUseCase();

    const result = await useCase.execute(VALID_INPUT);

    expect(update).toHaveBeenCalledWith({
      ...VALID_INPUT,
      signingSecretCiphertext: null,
      signingHeaderName: null,
      signingToleranceSeconds: 300,
      fullSyncEnabled: false,
    });
    expect(result.name).toBe("Renamed feed");
  });

  it("throws WebhookContainerNotFoundError when findById reports a miss, without ever calling update", async () => {
    const findById = vi.fn(async (): Promise<WebhookContainer | null> => null);
    const update = vi.fn(async (input: UpdateWebhookContainerRecord) => containerFromRecord(input));
    const { useCase } = buildUseCase({ findById, update });

    await expect(useCase.execute(VALID_INPUT)).rejects.toBeInstanceOf(WebhookContainerNotFoundError);
    expect(update).not.toHaveBeenCalled();
  });

  it("throws ValidationError (not WebhookContainerNotFoundError) when both the input is invalid and the container id doesn't exist — validation wins the precedence", async () => {
    const findById = vi.fn(async (): Promise<WebhookContainer | null> => null);
    const update = vi.fn(async (input: UpdateWebhookContainerRecord) => containerFromRecord(input));
    const { useCase } = buildUseCase({ findById, update });

    await expect(useCase.execute({ ...VALID_INPUT, scopes: [] })).rejects.toBeInstanceOf(ValidationError);
    expect(update).not.toHaveBeenCalled();
  });

  it("throws WebhookContainerNotFoundError when the store reports a miss on the write itself (a row deleted between findById and update)", async () => {
    const update = vi.fn(async (): Promise<WebhookContainer | null> => null);
    const { useCase } = buildUseCase({ update });

    await expect(useCase.execute(VALID_INPUT)).rejects.toBeInstanceOf(WebhookContainerNotFoundError);
  });

  it("rejects invalid input before ever calling the store's update", async () => {
    const { useCase, update } = buildUseCase();

    await expect(useCase.execute({ ...VALID_INPUT, scopes: [] })).rejects.toBeInstanceOf(ValidationError);
    expect(update).not.toHaveBeenCalled();
  });

  // plan-webhook-completion.md Phase 2/4 — HMAC signing fields, now with
  // read-then-write "leave unchanged" semantics.
  describe("HMAC signing fields", () => {
    it("encrypts a valid signingSecret via the injected cipher before ever reaching the store (rotating)", async () => {
      const { useCase, update, encrypt } = buildUseCase();

      await useCase.execute({ ...VALID_INPUT, signingSecret: "sixteen-char-secret", signingHeaderName: "x-webhook-signature" });

      expect(encrypt).toHaveBeenCalledWith("sixteen-char-secret");
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          signingSecretCiphertext: Buffer.from("encrypted:sixteen-char-secret"),
          signingHeaderName: "x-webhook-signature",
        }),
      );
    });

    it("an omitted signingSecret on a container with an EXISTING secret leaves it unchanged (never calls encrypt)", async () => {
      const findById = vi.fn(async () => EXISTING_CONTAINER_WITH_SECRET);
      const { useCase, update, encrypt } = buildUseCase({ findById });

      await useCase.execute(VALID_INPUT);

      expect(encrypt).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          signingSecretCiphertext: EXISTING_CONTAINER_WITH_SECRET.signingSecretCiphertext,
          signingHeaderName: EXISTING_CONTAINER_WITH_SECRET.signingHeaderName,
          signingToleranceSeconds: EXISTING_CONTAINER_WITH_SECRET.signingToleranceSeconds,
        }),
      );
    });

    it("an omitted signingSecret on a container with NO existing secret means 'no secret on the resulting row'", async () => {
      const { useCase, update, encrypt } = buildUseCase();

      await useCase.execute(VALID_INPUT);

      expect(encrypt).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ signingSecretCiphertext: null }));
    });

    it("clearSigningSecret: true nulls an existing secret, even if signingSecret is also (contradictorily) supplied", async () => {
      const findById = vi.fn(async () => EXISTING_CONTAINER_WITH_SECRET);
      const { useCase, update, encrypt } = buildUseCase({ findById });

      await useCase.execute({ ...VALID_INPUT, clearSigningSecret: true, signingSecret: "sixteen-char-secret", signingHeaderName: "x-webhook-signature" });

      expect(encrypt).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ signingSecretCiphertext: null, signingHeaderName: null, signingToleranceSeconds: 300 }),
      );
    });

    it("rejects a signingSecret shorter than 16 characters without touching the store", async () => {
      const { useCase, update } = buildUseCase();

      await expect(
        useCase.execute({ ...VALID_INPUT, signingSecret: "too-short", signingHeaderName: "x-webhook-signature" }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(update).not.toHaveBeenCalled();
    });

    it("rejects a signingSecret with no signingHeaderName at all", async () => {
      const { useCase, update } = buildUseCase();

      await expect(useCase.execute({ ...VALID_INPUT, signingSecret: "sixteen-char-secret" })).rejects.toBeInstanceOf(ValidationError);
      expect(update).not.toHaveBeenCalled();
    });

    it("rejects setting signingHeaderName alone on a container with no existing secret and no signingSecret in this call", async () => {
      // The resulting row would have a header pointed at nothing to verify —
      // hasResultingSigningSecret is false here (current has no secret, and
      // this call isn't rotating one in), so this must be rejected, not
      // silently persisted as an inconsistent header-without-secret state.
      const { useCase, update } = buildUseCase(); // findById defaults to EXISTING_CONTAINER_NO_SECRET

      await expect(useCase.execute({ ...VALID_INPUT, signingHeaderName: "x-webhook-signature" })).rejects.toBeInstanceOf(ValidationError);
      expect(update).not.toHaveBeenCalled();
    });

    it("rejects a non-positive signingToleranceSeconds without touching the store", async () => {
      const { useCase, update } = buildUseCase();

      await expect(useCase.execute({ ...VALID_INPUT, signingToleranceSeconds: -1 })).rejects.toBeInstanceOf(ValidationError);
      expect(update).not.toHaveBeenCalled();
    });
  });

  // plan-webhook-completion.md Phase 4 — the three itemized validation cases
  // the plan's own Tests section names for this file.
  describe("full-sync reconciliation opt-in", () => {
    it("(a) sets fullSyncEnabled: true while omitting signingSecret on a container that ALREADY HAS a secret — succeeds via the 'leave unchanged' read path", async () => {
      const findById = vi.fn(async () => EXISTING_CONTAINER_WITH_SECRET);
      const { useCase, update } = buildUseCase({ findById });

      const result = await useCase.execute({ ...VALID_INPUT, fullSyncEnabled: true });

      expect(result.fullSyncEnabled).toBe(true);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ fullSyncEnabled: true, signingSecretCiphertext: EXISTING_CONTAINER_WITH_SECRET.signingSecretCiphertext }),
      );
    });

    it("(b) sets fullSyncEnabled: true while omitting signingSecret on a container with NO existing secret — rejects with 400-shaped ValidationError", async () => {
      const { useCase, update } = buildUseCase();

      try {
        await useCase.execute({ ...VALID_INPUT, fullSyncEnabled: true });
        expect.fail("expected execute to reject");
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).field).toBe("fullSyncEnabled");
      }
      expect(update).not.toHaveBeenCalled();
    });

    it("(c) clearSigningSecret: true while fullSyncEnabled remains true on the resulting row — rejects", async () => {
      const findById = vi.fn(async () => EXISTING_CONTAINER_WITH_SECRET);
      const { useCase, update } = buildUseCase({ findById });

      try {
        await useCase.execute({ ...VALID_INPUT, fullSyncEnabled: true, clearSigningSecret: true });
        expect.fail("expected execute to reject");
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).field).toBe("fullSyncEnabled");
      }
      expect(update).not.toHaveBeenCalled();
    });

    it("succeeds when fullSyncEnabled: true is paired with a signingSecret rotated on this same call, for a container with no prior secret", async () => {
      const { useCase, update } = buildUseCase();

      await useCase.execute({ ...VALID_INPUT, fullSyncEnabled: true, signingSecret: "sixteen-char-secret", signingHeaderName: "x-webhook-signature" });

      expect(update).toHaveBeenCalledWith(expect.objectContaining({ fullSyncEnabled: true }));
    });

    it("defaults fullSyncEnabled to false when omitted, even on a container that already has a secret", async () => {
      const findById = vi.fn(async () => EXISTING_CONTAINER_WITH_SECRET);
      const { useCase, update } = buildUseCase({ findById });

      await useCase.execute(VALID_INPUT);

      expect(update).toHaveBeenCalledWith(expect.objectContaining({ fullSyncEnabled: false }));
    });
  });
});
