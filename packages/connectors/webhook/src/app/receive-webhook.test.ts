import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import type { Credential, IdentityResolver, Resolved } from "@knowhow/identity";
import type { SyncEvent } from "@knowhow/connectors-runtime";

import type { FieldMapping } from "../domain/field-mapping.js";
import type { WebhookContainer } from "../domain/webhook-container.js";
import { ReceiveWebhook, type ReceiveWebhookDeps, type WebhookRequestHeaders } from "./receive-webhook.js";

const CREDENTIAL: Credential = { kind: "webhook_token", token: "raw-token" };

const MAPPING: FieldMapping = { sourceId: "data.id", content: "data.body" };

const ACTIVE_CONTAINER: WebhookContainer = {
  tenantId: "tenant-1",
  id: "container-1",
  name: "Zapier feed",
  fieldMapping: MAPPING,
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

const NO_HEADERS: WebhookRequestHeaders = {};

function resolvedOk(subject = "webhook:container-1"): Resolved {
  return { ok: true, principal: { tenantId: "tenant-1", accessLevel: "public", subject } };
}

function buildDeps(overrides?: Partial<ReceiveWebhookDeps>): ReceiveWebhookDeps {
  return {
    identityResolver: { resolve: vi.fn(async () => resolvedOk()) },
    webhookContainerStore: { findById: vi.fn(async () => ACTIVE_CONTAINER), recordReceived: vi.fn(async () => undefined) },
    ingestPushEvent: { execute: vi.fn(async () => undefined) },
    clock: { now: () => new Date("2026-08-05T12:00:00.000Z") },
    batch: { enabled: true, maxItems: 100 },
    signingSecretCipher: { decrypt: vi.fn(() => "should-not-be-called") },
    enqueueManifestReconciliation: { execute: vi.fn(async () => undefined) },
    manifest: { maxItems: 5000 },
    ...overrides,
  };
}

/** Every pre-Phase-2 test in this file calls `execute` with no interest in
 *  `rawBody`/`headers` — this wrapper supplies deterministic defaults
 *  (`rawBody` derived from `JSON.stringify(body)`, empty headers) so those
 *  tests don't have to restate them, while the dedicated "signature
 *  verification" describe block below calls `useCase.execute` directly with
 *  real values it cares about. */
function exec(
  useCase: ReceiveWebhook,
  body: unknown,
  opts?: { rawBody?: string; headers?: WebhookRequestHeaders },
): ReturnType<ReceiveWebhook["execute"]> {
  return useCase.execute(CREDENTIAL, body, opts?.rawBody ?? JSON.stringify(body), opts?.headers ?? NO_HEADERS);
}

describe("ReceiveWebhook", () => {
  it("hands the mapped event to IngestPushEvent on the happy path", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute } });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, { data: { id: "42", body: "hello" } });

    expect(result).toEqual({ ok: true, tenantId: "tenant-1", containerRef: "container-1" });
    expect(ingestExecute).toHaveBeenCalledWith("tenant-1", "container-1", {
      type: "upsert",
      document: expect.objectContaining({ sourceId: "42", content: "hello" }),
    });
  });

  it("returns unauthenticated when IdentityResolver rejects the credential", async () => {
    const identityResolver = { resolve: vi.fn(async (): Promise<Resolved> => ({ ok: false, reason: "unauthenticated" })) };
    const ingestExecute = vi.fn(async () => undefined);
    const deps = buildDeps({ identityResolver, ingestPushEvent: { execute: ingestExecute } });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, { data: { id: "1", body: "x" } });

    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
    expect(ingestExecute).not.toHaveBeenCalled();
  });

  it("returns unauthenticated when the tenant is unusable", async () => {
    const identityResolver = { resolve: vi.fn(async (): Promise<Resolved> => ({ ok: false, reason: "tenant_unusable" })) };
    const deps = buildDeps({ identityResolver });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, { data: { id: "1", body: "x" } });

    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("returns unauthenticated (never a 404-shaped result) when the container is missing", async () => {
    const webhookContainerStore = { findById: vi.fn(async () => null), recordReceived: vi.fn(async () => undefined) };
    const ingestExecute = vi.fn(async () => undefined);
    const deps = buildDeps({ webhookContainerStore, ingestPushEvent: { execute: ingestExecute } });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, { data: { id: "1", body: "x" } });

    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
    expect(ingestExecute).not.toHaveBeenCalled();
  });

  it("returns unauthenticated (uniform, no information leak) when the container is disabled", async () => {
    const webhookContainerStore = {
      findById: vi.fn(async () => ({ ...ACTIVE_CONTAINER, status: "disabled" as const })),
      recordReceived: vi.fn(async () => undefined),
    };
    const ingestExecute = vi.fn(async () => undefined);
    const deps = buildDeps({ webhookContainerStore, ingestPushEvent: { execute: ingestExecute } });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, { data: { id: "1", body: "x" } });

    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
    expect(ingestExecute).not.toHaveBeenCalled();
  });

  it("returns a mapping_error result (with problems) on a structural mapping failure, without calling IngestPushEvent", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute } });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, { data: { body: "no id here" } });

    expect(result.ok).toBe(false);
    if (!result.ok && result.reason === "mapping_error") {
      expect(result.problems.some((p) => p.field === "sourceId")).toBe(true);
    } else {
      expect.fail("expected a mapping_error result");
    }
    expect(ingestExecute).not.toHaveBeenCalled();
  });

  it("propagates an IngestPushEvent rejection instead of resolving ok:true (architecture rule 12 — the one write is handled like a remote call)", async () => {
    const ingestFailure = new Error("inbox insert failed");
    const ingestExecute = vi.fn(async () => {
      throw ingestFailure;
    });
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute } });
    const useCase = new ReceiveWebhook(deps);

    await expect(exec(useCase, { data: { id: "42", body: "hello" } })).rejects.toBe(ingestFailure);
    expect(ingestExecute).toHaveBeenCalledTimes(1);
  });

  it("calls recordReceived with the resolved tenantId/containerId and the clock's receivedAt after a successful ingest", async () => {
    const recordReceived = vi.fn(async () => undefined);
    const deps = buildDeps({ webhookContainerStore: { findById: vi.fn(async () => ACTIVE_CONTAINER), recordReceived } });
    const useCase = new ReceiveWebhook(deps);

    await exec(useCase, { data: { id: "42", body: "hello" } });

    expect(recordReceived).toHaveBeenCalledWith("tenant-1", "container-1", "2026-08-05T12:00:00.000Z");
  });

  it("still returns ok:true even when recordReceived rejects — the event is already durably accepted, a telemetry-write failure must not turn a 202 into an error", async () => {
    const recordReceived = vi.fn(async () => {
      throw new Error("health-field update failed");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = buildDeps({ webhookContainerStore: { findById: vi.fn(async () => ACTIVE_CONTAINER), recordReceived } });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, { data: { id: "42", body: "hello" } });

    expect(result).toEqual({ ok: true, tenantId: "tenant-1", containerRef: "container-1" });
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("defaults assertedAt to the injected clock's time when unconfigured", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute }, clock: { now: () => new Date("2030-01-01T00:00:00.000Z") } });
    const useCase = new ReceiveWebhook(deps);

    await exec(useCase, { data: { id: "1", body: "hi" } });

    expect(ingestExecute).toHaveBeenCalledWith(
      "tenant-1",
      "container-1",
      expect.objectContaining({ document: expect.objectContaining({ assertedAt: "2030-01-01T00:00:00.000Z" }) }),
    );
  });
});

// Phase 1 (plan-webhook-completion.md) — array-body batch fan-out.
describe("ReceiveWebhook — batch payloads", () => {
  function batchBody(n: number): unknown[] {
    return Array.from({ length: n }, (_, i) => ({ data: { id: String(i), body: `item-${i}` } }));
  }

  it("fans out N well-formed items to N ordered IngestPushEvent calls and reports upserted: N", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute } });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, batchBody(5));

    expect(result).toEqual({ ok: true, tenantId: "tenant-1", containerRef: "container-1", upserted: 5 });
    expect(ingestExecute).toHaveBeenCalledTimes(5);
    for (let i = 0; i < 5; i++) {
      expect(ingestExecute).toHaveBeenNthCalledWith(i + 1, "tenant-1", "container-1", {
        type: "upsert",
        document: expect.objectContaining({ sourceId: String(i), content: `item-${i}` }),
      });
    }
  });

  it("rejects the whole batch and enqueues nothing when one item fails to map, naming the failing index", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const onBatchRejected = vi.fn();
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute }, onBatchRejected });
    const useCase = new ReceiveWebhook(deps);
    const items = batchBody(3);
    items[2] = { data: { body: "no id here" } };

    const result = await exec(useCase, items);

    expect(result.ok).toBe(false);
    if (!result.ok && result.reason === "mapping_error") {
      expect(result.problems).toEqual([{ field: "sourceId", path: "items[2].data.id", problem: "missing" }]);
    } else {
      expect.fail("expected a mapping_error result");
    }
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(onBatchRejected).toHaveBeenCalledWith("item_mapping_failed");
  });

  it("rejects a batch item that is itself an array, naming the failing index — never falls through to numeric-index field resolution", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const onBatchRejected = vi.fn();
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute }, onBatchRejected });
    const useCase = new ReceiveWebhook(deps);
    const items = batchBody(3);
    items[1] = ["src-1", "content-1"];

    const result = await exec(useCase, items);

    expect(result.ok).toBe(false);
    if (!result.ok && result.reason === "mapping_error") {
      expect(result.problems).toEqual([{ field: "body", path: "items[1]", problem: "array_body" }]);
    } else {
      expect.fail("expected a mapping_error result");
    }
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(onBatchRejected).toHaveBeenCalledWith("item_mapping_failed");
  });

  it("rejects an empty array with batch_rejected empty_batch and bumps the counter", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const onBatchRejected = vi.fn();
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute }, onBatchRejected });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, []);

    expect(result).toEqual({ ok: false, reason: "batch_rejected", problem: "empty_batch", tenantId: "tenant-1", containerRef: "container-1" });
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(onBatchRejected).toHaveBeenCalledWith("empty_batch");
  });

  it("rejects a batch over maxItems with batch_rejected batch_too_large and bumps the counter", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const onBatchRejected = vi.fn();
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute }, onBatchRejected, batch: { enabled: true, maxItems: 2 } });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, batchBody(3));

    expect(result).toEqual({ ok: false, reason: "batch_rejected", problem: "batch_too_large", tenantId: "tenant-1", containerRef: "container-1" });
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(onBatchRejected).toHaveBeenCalledWith("batch_too_large");
  });

  it("falls back to the old single-object-only behavior (array_body mapping_error) when batch.enabled is false", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const onBatchRejected = vi.fn();
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute }, onBatchRejected, batch: { enabled: false, maxItems: 100 } });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, batchBody(2));

    expect(result).toEqual({
      ok: false,
      reason: "mapping_error",
      problems: [{ field: "body", path: "", problem: "array_body" }],
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(onBatchRejected).not.toHaveBeenCalled();
  });

  it("propagates a mid-loop IngestPushEvent rejection on item k, leaving items 1..k-1 already passed to execute (no rollback)", async () => {
    const failure = new Error("inbox insert failed on item 2");
    const ingestExecute = vi.fn(async (_tenantId: string, _containerRef: string, event: SyncEvent) => {
      if (event.type === "upsert" && event.document.sourceId === "2") {
        throw failure;
      }
    });
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute } });
    const useCase = new ReceiveWebhook(deps);

    await expect(exec(useCase, batchBody(5))).rejects.toBe(failure);

    // Items 0 and 1 (indices before the failing item 2) were already passed
    // to execute; items 3 and 4 (after the throw) never were.
    expect(ingestExecute).toHaveBeenCalledTimes(3);
    expect(ingestExecute).toHaveBeenNthCalledWith(1, "tenant-1", "container-1", expect.objectContaining({ document: expect.objectContaining({ sourceId: "0" }) }));
    expect(ingestExecute).toHaveBeenNthCalledWith(2, "tenant-1", "container-1", expect.objectContaining({ document: expect.objectContaining({ sourceId: "1" }) }));
    expect(ingestExecute).toHaveBeenNthCalledWith(3, "tenant-1", "container-1", expect.objectContaining({ document: expect.objectContaining({ sourceId: "2" }) }));
  });
});

// Phase 2 (plan-webhook-completion.md) — HMAC signature verification.
describe("ReceiveWebhook — signature verification", () => {
  const SECRET = "a-signing-secret-at-least-16-chars";
  const HEADER_NAME = "x-webhook-signature";
  const SIGNED_CONTAINER: WebhookContainer = {
    ...ACTIVE_CONTAINER,
    signingSecretCiphertext: Buffer.from("fake-ciphertext"),
    signingHeaderName: HEADER_NAME,
    signingToleranceSeconds: 300,
  };
  const NOW = new Date("2026-08-05T12:00:00.000Z");
  const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
  const BODY = { data: { id: "42", body: "hello" } };
  const RAW_BODY = JSON.stringify(BODY);

  function signedHeaderValue(secret: string, tsSeconds: number, rawBody: string): string {
    const digest = createHmac("sha256", secret).update(`${tsSeconds}.${rawBody}`).digest("hex");
    return `t=${tsSeconds},v1=${digest}`;
  }

  function buildSignedDeps(overrides?: Partial<ReceiveWebhookDeps>): ReceiveWebhookDeps {
    return buildDeps({
      webhookContainerStore: { findById: vi.fn(async () => SIGNED_CONTAINER), recordReceived: vi.fn(async () => undefined) },
      signingSecretCipher: { decrypt: vi.fn(() => SECRET) },
      clock: { now: () => NOW },
      ...overrides,
    });
  }

  it("skips verification entirely (never calls decrypt) when no secret is configured — unchanged pre-Phase-2 behavior", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const decrypt = vi.fn();
    // buildDeps' own webhookContainerStore fake resolves ACTIVE_CONTAINER,
    // which has signingSecretCiphertext: null.
    const deps = buildDeps({ ingestPushEvent: { execute: ingestExecute }, signingSecretCipher: { decrypt } });
    const useCase = new ReceiveWebhook(deps);

    const result = await useCase.execute(CREDENTIAL, { data: { id: "1", body: "x" } }, JSON.stringify({ data: { id: "1", body: "x" } }), {});

    expect(result.ok).toBe(true);
    expect(decrypt).not.toHaveBeenCalled();
  });

  it("proceeds to mapping/ingest when the signature is valid within tolerance", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const header = signedHeaderValue(SECRET, NOW_SECONDS, RAW_BODY);
    const deps = buildSignedDeps({ ingestPushEvent: { execute: ingestExecute } });
    const useCase = new ReceiveWebhook(deps);

    const result = await useCase.execute(CREDENTIAL, BODY, RAW_BODY, { [HEADER_NAME]: header });

    expect(result).toEqual({ ok: true, tenantId: "tenant-1", containerRef: "container-1" });
    expect(ingestExecute).toHaveBeenCalledTimes(1);
  });

  it("rejects with a signature_rejected/signature_missing outcome and enqueues nothing when the header is absent", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const onSignatureFailure = vi.fn();
    const deps = buildSignedDeps({ ingestPushEvent: { execute: ingestExecute }, onSignatureFailure });
    const useCase = new ReceiveWebhook(deps);

    const result = await useCase.execute(CREDENTIAL, BODY, RAW_BODY, {});

    expect(result).toEqual({
      ok: false,
      reason: "signature_rejected",
      problem: "signature_missing",
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(onSignatureFailure).toHaveBeenCalledWith("signature_missing");
  });

  it("rejects with problem signature_invalid for a wrong-secret signature, enqueuing nothing", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const onSignatureFailure = vi.fn();
    const wrongHeader = signedHeaderValue("a-totally-different-secret-value", NOW_SECONDS, RAW_BODY);
    const deps = buildSignedDeps({ ingestPushEvent: { execute: ingestExecute }, onSignatureFailure });
    const useCase = new ReceiveWebhook(deps);

    const result = await useCase.execute(CREDENTIAL, BODY, RAW_BODY, { [HEADER_NAME]: wrongHeader });

    expect(result).toEqual({
      ok: false,
      reason: "signature_rejected",
      problem: "signature_invalid",
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(onSignatureFailure).toHaveBeenCalledWith("signature_invalid");
  });

  it("rejects with problem signature_stale for a timestamp outside tolerance, enqueuing nothing", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const onSignatureFailure = vi.fn();
    const staleHeader = signedHeaderValue(SECRET, NOW_SECONDS - 301, RAW_BODY);
    const deps = buildSignedDeps({ ingestPushEvent: { execute: ingestExecute }, onSignatureFailure });
    const useCase = new ReceiveWebhook(deps);

    const result = await useCase.execute(CREDENTIAL, BODY, RAW_BODY, { [HEADER_NAME]: staleHeader });

    expect(result).toEqual({
      ok: false,
      reason: "signature_rejected",
      problem: "signature_stale",
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(onSignatureFailure).toHaveBeenCalledWith("signature_stale");
  });

  it("looks up the configured header case-insensitively (mixed-case signingHeaderName against Node's always-lowercased headers map)", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const header = signedHeaderValue(SECRET, NOW_SECONDS, RAW_BODY);
    const mixedCaseContainer: WebhookContainer = { ...SIGNED_CONTAINER, signingHeaderName: "X-Webhook-Signature" };
    const deps = buildSignedDeps({
      ingestPushEvent: { execute: ingestExecute },
      webhookContainerStore: { findById: vi.fn(async () => mixedCaseContainer), recordReceived: vi.fn(async () => undefined) },
    });
    const useCase = new ReceiveWebhook(deps);

    // Real Node IncomingMessage.headers keys are always already-lowercased.
    const result = await useCase.execute(CREDENTIAL, BODY, RAW_BODY, { "x-webhook-signature": header });

    expect(result.ok).toBe(true);
  });
});

// Phase 4 (plan-webhook-completion.md) — manifest reconciliation.
describe("ReceiveWebhook — manifest reconciliation", () => {
  const FULL_SYNC_CONTAINER: WebhookContainer = { ...ACTIVE_CONTAINER, fullSyncEnabled: true };

  function manifestBody(sourceIds: readonly string[]): unknown {
    return { full_sync: true, events: sourceIds.map((id) => ({ data: { id, body: `body-${id}` } })) };
  }

  it("rejects with manifest_rejected/full_sync_not_enabled and never enqueues when the container has fullSyncEnabled: false", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const enqueueExecute = vi.fn(async () => undefined);
    const onManifestRejected = vi.fn();
    const deps = buildDeps({
      ingestPushEvent: { execute: ingestExecute },
      enqueueManifestReconciliation: { execute: enqueueExecute },
      onManifestRejected,
    });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, manifestBody(["1"]));

    expect(result).toEqual({
      ok: false,
      reason: "manifest_rejected",
      problem: "full_sync_not_enabled",
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(enqueueExecute).not.toHaveBeenCalled();
    expect(onManifestRejected).toHaveBeenCalledWith("full_sync_not_enabled");
  });

  it("rejects with manifest_rejected/invalid_manifest_shape when events is missing", async () => {
    const enqueueExecute = vi.fn(async () => undefined);
    const onManifestRejected = vi.fn();
    const deps = buildDeps({
      webhookContainerStore: { findById: vi.fn(async () => FULL_SYNC_CONTAINER), recordReceived: vi.fn(async () => undefined) },
      enqueueManifestReconciliation: { execute: enqueueExecute },
      onManifestRejected,
    });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, { full_sync: true });

    expect(result).toEqual({
      ok: false,
      reason: "manifest_rejected",
      problem: "invalid_manifest_shape",
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
    expect(enqueueExecute).not.toHaveBeenCalled();
    expect(onManifestRejected).toHaveBeenCalledWith("invalid_manifest_shape");
  });

  it("rejects with manifest_rejected/invalid_manifest_shape when events is not an array", async () => {
    const deps = buildDeps({
      webhookContainerStore: { findById: vi.fn(async () => FULL_SYNC_CONTAINER), recordReceived: vi.fn(async () => undefined) },
    });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, { full_sync: true, events: "not-an-array" });

    expect(result).toEqual({
      ok: false,
      reason: "manifest_rejected",
      problem: "invalid_manifest_shape",
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
  });

  it("rejects with manifest_rejected/manifest_too_large over the configured cap", async () => {
    const enqueueExecute = vi.fn(async () => undefined);
    const onManifestRejected = vi.fn();
    const deps = buildDeps({
      webhookContainerStore: { findById: vi.fn(async () => FULL_SYNC_CONTAINER), recordReceived: vi.fn(async () => undefined) },
      enqueueManifestReconciliation: { execute: enqueueExecute },
      onManifestRejected,
      manifest: { maxItems: 2 },
    });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, manifestBody(["1", "2", "3"]));

    expect(result).toEqual({
      ok: false,
      reason: "manifest_rejected",
      problem: "manifest_too_large",
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
    expect(enqueueExecute).not.toHaveBeenCalled();
    expect(onManifestRejected).toHaveBeenCalledWith("manifest_too_large");
  });

  it("accepts an empty events: [] as a valid complete manifest (nothing is live anymore)", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const enqueueExecute = vi.fn(async () => undefined);
    const deps = buildDeps({
      webhookContainerStore: { findById: vi.fn(async () => FULL_SYNC_CONTAINER), recordReceived: vi.fn(async () => undefined) },
      ingestPushEvent: { execute: ingestExecute },
      enqueueManifestReconciliation: { execute: enqueueExecute },
    });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, { full_sync: true, events: [] });

    expect(result).toEqual({ ok: true, tenantId: "tenant-1", containerRef: "container-1", upserted: 0, reconciliation: "scheduled" });
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(enqueueExecute).toHaveBeenCalledWith("tenant-1", "container-1", []);
  });

  it("rejects the whole manifest (mapping_error) and enqueues nothing when one event fails to map", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const enqueueExecute = vi.fn(async () => undefined);
    const onManifestRejected = vi.fn();
    const deps = buildDeps({
      webhookContainerStore: { findById: vi.fn(async () => FULL_SYNC_CONTAINER), recordReceived: vi.fn(async () => undefined) },
      ingestPushEvent: { execute: ingestExecute },
      enqueueManifestReconciliation: { execute: enqueueExecute },
      onManifestRejected,
    });
    const useCase = new ReceiveWebhook(deps);
    const body = { full_sync: true, events: [{ data: { id: "1", body: "ok" } }, { data: { body: "no id here" } }] };

    const result = await exec(useCase, body);

    expect(result.ok).toBe(false);
    if (!result.ok && result.reason === "mapping_error") {
      expect(result.problems).toEqual([{ field: "sourceId", path: "items[1].data.id", problem: "missing" }]);
    } else {
      expect.fail("expected a mapping_error result");
    }
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(enqueueExecute).not.toHaveBeenCalled();
    expect(onManifestRejected).toHaveBeenCalledWith("item_mapping_failed");
  });

  it("rejects a manifest event that is itself an array, naming the failing index — never falls through to numeric-index field resolution", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const enqueueExecute = vi.fn(async () => undefined);
    const onManifestRejected = vi.fn();
    const deps = buildDeps({
      webhookContainerStore: { findById: vi.fn(async () => FULL_SYNC_CONTAINER), recordReceived: vi.fn(async () => undefined) },
      ingestPushEvent: { execute: ingestExecute },
      enqueueManifestReconciliation: { execute: enqueueExecute },
      onManifestRejected,
    });
    const useCase = new ReceiveWebhook(deps);
    const body = { full_sync: true, events: [{ data: { id: "1", body: "ok" } }, ["src-2", "content-2"]] };

    const result = await exec(useCase, body);

    expect(result.ok).toBe(false);
    if (!result.ok && result.reason === "mapping_error") {
      expect(result.problems).toEqual([{ field: "body", path: "items[1]", problem: "array_body" }]);
    } else {
      expect.fail("expected a mapping_error result");
    }
    expect(ingestExecute).not.toHaveBeenCalled();
    expect(enqueueExecute).not.toHaveBeenCalled();
    expect(onManifestRejected).toHaveBeenCalledWith("item_mapping_failed");
  });

  it("happy path: N execute calls plus exactly one enqueueManifestReconciliation call, reporting upserted:N/reconciliation:scheduled", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const enqueueExecute = vi.fn(async () => undefined);
    const deps = buildDeps({
      webhookContainerStore: { findById: vi.fn(async () => FULL_SYNC_CONTAINER), recordReceived: vi.fn(async () => undefined) },
      ingestPushEvent: { execute: ingestExecute },
      enqueueManifestReconciliation: { execute: enqueueExecute },
    });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, manifestBody(["1", "2", "3"]));

    expect(result).toEqual({ ok: true, tenantId: "tenant-1", containerRef: "container-1", upserted: 3, reconciliation: "scheduled" });
    expect(ingestExecute).toHaveBeenCalledTimes(3);
    expect(enqueueExecute).toHaveBeenCalledTimes(1);
    expect(enqueueExecute).toHaveBeenCalledWith("tenant-1", "container-1", ["1", "2", "3"]);
  });

  it("still delivers a delete-type mapped event via IngestPushEvent, but excludes it from the enqueued live set (spec 'Deletion correctness' — the safety net must not treat a declared delete as still live)", async () => {
    const ingestExecute = vi.fn(async () => undefined);
    const enqueueExecute = vi.fn(async () => undefined);
    // MAPPING has no eventTypePath configured, so every mapped event
    // elsewhere in this describe block is still an "upsert" — this test
    // proves the delete-variant handling directly, via a container whose
    // mapping declares one.
    const deleteMapping: FieldMapping = { sourceId: "data.id", content: "data.body", eventTypePath: "data.op" };
    const deleteContainer: WebhookContainer = { ...FULL_SYNC_CONTAINER, fieldMapping: deleteMapping };
    const deps = buildDeps({
      webhookContainerStore: { findById: vi.fn(async () => deleteContainer), recordReceived: vi.fn(async () => undefined) },
      ingestPushEvent: { execute: ingestExecute },
      enqueueManifestReconciliation: { execute: enqueueExecute },
    });
    const useCase = new ReceiveWebhook(deps);

    const result = await exec(useCase, {
      full_sync: true,
      events: [{ data: { id: "del-1", op: "delete" } }, { data: { id: "up-1", op: "upsert", body: "content" } }],
    });

    expect(result).toEqual({ ok: true, tenantId: "tenant-1", containerRef: "container-1", upserted: 2, reconciliation: "scheduled" });
    expect(ingestExecute).toHaveBeenCalledTimes(2);
    expect(enqueueExecute).toHaveBeenCalledWith("tenant-1", "container-1", ["up-1"]);
  });
});
