// ReceiveWebhook — the request-path use case (spec-webhook-connector.md
// "Request flow" steps 2-5). `adapters/http`'s receiver has already enforced
// method/content-type/size caps and the per-token rate limit, and has
// already JSON.parsed the body, before this use case is ever called (this
// file's own doc: "this use case assumes those checks already passed").
//
// Returns a plain discriminated result — `adapters/http` maps it to the
// actual HTTP status (rule 4: a use case must not know about transport
// status codes). `IngestPushEvent`'s call completing IS what "durably
// accepted" means (its own doc comment); this use case's `execute` resolving
// with `{ok: true}` is what tells `adapters/http` it may answer `202`.

import type { Credential, IdentityResolver } from "@knowhow/identity";
import type { EnqueueManifestReconciliation, IngestPushEvent, SyncEvent } from "@knowhow/connectors-runtime";

import type { FieldMapping } from "../domain/field-mapping.js";
import { mapPayload, type MappingProblem } from "../domain/payload-mapper.js";
import { verifyWebhookSignature, type SignatureVerificationReason } from "../domain/signature-verifier.js";
import type { SigningSecretCipher } from "../domain/signing-secret-cipher.js";
import type { WebhookContainer, WebhookContainerFormat } from "../domain/webhook-container.js";
import type { WebhookContainerStore } from "../domain/webhook-container-store.js";

/** `tenantId`/`containerRef` ride along on every outcome where they are
 *  actually known (never on `unauthenticated`, since that's precisely the
 *  no-information-leak outcome) SOLELY so `adapters/http` can populate its
 *  required structured log line (spec "Observability" — "Logging": response
 *  code, `container_ref`, `tenant_id") — plain correlation data, not an HTTP
 *  concept, so this does not violate rule 4. */
export type ReceiveWebhookResult =
  | {
      readonly ok: true;
      readonly tenantId: string;
      readonly containerRef: string;
      readonly upserted?: number;
      /** plan-webhook-completion.md Phase 4 — present ONLY on a manifest
       *  outcome (never on a single-object or batch outcome), signaling that
       *  `EnqueueManifestReconciliation.execute` has already resolved by the
       *  time this result is returned ("reconciliation scheduled", never
       *  "already deleted" — deletion is async, Assumptions). */
      readonly reconciliation?: "scheduled";
    }
  | { readonly ok: false; readonly reason: "unauthenticated" }
  | {
      readonly ok: false;
      readonly reason: "mapping_error";
      readonly problems: readonly MappingProblem[];
      readonly tenantId: string;
      readonly containerRef: string;
    }
  | {
      /** A batch-body-level structural rejection (plan-webhook-completion.md
       *  Phase 1) — deliberately a single `problem` string, not a
       *  `problems` list, since neither reason names a specific field/path. */
      readonly ok: false;
      readonly reason: "batch_rejected";
      readonly problem: "empty_batch" | "batch_too_large";
      readonly tenantId: string;
      readonly containerRef: string;
    }
  | {
      /** HMAC signature verification failure (plan-webhook-completion.md
       *  Phase 2) — mirrors `batch_rejected`'s singular-`problem` shape.
       *  Named `signature_rejected` (a category, distinct from any one of
       *  its three possible `problem` values) to mirror `batch_rejected`'s
       *  own reason/problem split rather than overloading `reason` with one
       *  specific problem string. */
      readonly ok: false;
      readonly reason: "signature_rejected";
      readonly problem: SignatureVerificationReason;
      readonly tenantId: string;
      readonly containerRef: string;
    }
  | {
      /** A manifest-envelope-level structural rejection (plan-webhook-
       *  completion.md Phase 4) — mirrors `batch_rejected`'s singular-
       *  `problem` shape. `item_mapping_failed` (the fourth
       *  `ManifestRejectedReason`) is deliberately NOT a possible `problem`
       *  here — a per-item mapping failure returns the existing
       *  `mapping_error` variant instead (same as batch), so callers get the
       *  full per-index problem list; `item_mapping_failed` only ever labels
       *  the counter callback below, never this result's own `problem`. */
      readonly ok: false;
      readonly reason: "manifest_rejected";
      readonly problem: "full_sync_not_enabled" | "invalid_manifest_shape" | "manifest_too_large";
      readonly tenantId: string;
      readonly containerRef: string;
    };

/** Reason labels for `connectors_webhook_batch_rejected_total{reason}`
 *  (plan-webhook-completion.md Phase 1). */
export type BatchRejectedReason = "empty_batch" | "batch_too_large" | "item_mapping_failed";

/** Reason labels for `connectors_webhook_manifest_rejected_total{reason}`
 *  (plan-webhook-completion.md Phase 4 Assumptions: "given manifest
 *  reconciliation is this plan's highest-blast-radius feature, its
 *  structural 422 rejections ... get their own reason-labeled counter"). */
export type ManifestRejectedReason = "full_sync_not_enabled" | "invalid_manifest_shape" | "manifest_too_large" | "item_mapping_failed";

/** A minimal, transport-agnostic view of `IncomingMessage.headers` (plan-
 *  webhook-completion.md Phase 2) — plain data only (architecture rule 4:
 *  no `node:http` types in app/), structurally compatible with Node's real
 *  `IncomingHttpHeaders` so `adapters/http/webhook-receiver.ts` can pass
 *  `req.headers` straight through with no mapping. Header NAMES are always
 *  looked up lowercase (Node itself already lowercases every incoming
 *  header key). */
export type WebhookRequestHeaders = Record<string, string | string[] | undefined>;

export interface ReceiveWebhookDeps {
  identityResolver: Pick<IdentityResolver, "resolve">;
  webhookContainerStore: Pick<WebhookContainerStore, "findById" | "recordReceived">;
  ingestPushEvent: Pick<IngestPushEvent, "execute">;
  /** Clock seam (rule-testing rule 6 — no hidden `Date.now()` calls in a use
   *  case's own tests) — its `now()` becomes `PayloadMapper`'s `receivedAt`
   *  for a mapping with no configured `assertedAt` (spec: "default to
   *  receipt time"), AND (plan-webhook-completion.md Phase 2) the "current
   *  time" `verifyWebhookSignature` checks the header's timestamp against. */
  clock: { now(): Date };
  /** CONNECTORS_WEBHOOK_BATCH_ENABLED / _MAX_ITEMS (plan-webhook-completion.md
   *  Phase 1), read once at boot and injected here rather than read from
   *  `process.env` directly (architecture rule 5 — wiring happens at the
   *  composition root, never inside a use case). */
  batch: { readonly enabled: boolean; readonly maxItems: number };
  /** Counter callback for `connectors_webhook_batch_rejected_total{reason}`
   *  — optional so unit tests that don't care about metrics can omit it. */
  onBatchRejected?(reason: BatchRejectedReason): void;
  /** Decrypts `container.signingSecretCiphertext` when a container has HMAC
   *  configured (plan-webhook-completion.md Phase 2) — only `.decrypt` is
   *  used on this request path (never `.encrypt`, which is
   *  `CreateWebhookContainer`/`UpdateWebhookContainer`'s job). */
  signingSecretCipher: Pick<SigningSecretCipher, "decrypt">;
  /** Counter callback for `connectors_webhook_signature_failures_total{reason}`
   *  — optional, same convention as `onBatchRejected`. */
  onSignatureFailure?(reason: SignatureVerificationReason): void;
  /** `connectors/runtime`'s narrow enqueue port (plan-webhook-completion.md
   *  Phase 4) — the ONLY door this module gets into Phase 3's manifest-
   *  reconciliation kernel (rule 11), called directly through the existing
   *  `connectors-webhook -> connectors-runtime` module edge. */
  enqueueManifestReconciliation: Pick<EnqueueManifestReconciliation, "execute">;
  /** CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS (plan-webhook-completion.md Phase
   *  4), read once at boot and injected here rather than read from
   *  `process.env` directly (architecture rule 5) — same convention as
   *  `batch` above. Deliberately NO `enabled` flag here: unlike batch, a
   *  manifest's own acceptance is gated per-container by
   *  `container.fullSyncEnabled`, not a deployment-wide switch. */
  manifest: { readonly maxItems: number };
  /** Counter callback for `connectors_webhook_manifest_rejected_total{reason}`
   *  — optional, same convention as `onBatchRejected`. */
  onManifestRejected?(reason: ManifestRejectedReason): void;
}

/**
 * Maps every element of `items` via `mapPayload`, index-prefixing each
 * failure's `path` (e.g. `data.id` -> `items[2].data.id`, or the bare
 * `items[2]` for a body-level problem whose own `path` is `""`) so a single
 * `422` can name the exact offending item. Fails all-or-nothing: any item
 * failing means nothing is returned, mirroring the batch/manifest
 * all-or-nothing contract (plan-webhook-completion.md Assumptions).
 *
 * Exported (not `execute`-private) so Phase 4's manifest handling reuses the
 * exact same fan-out loop rather than duplicating it, each passing its own
 * `onItemMappingFailed` counter callback.
 */
export function mapItemsOrFail(
  mapping: FieldMapping,
  format: WebhookContainerFormat,
  items: readonly unknown[],
  receivedAt: string,
  onItemMappingFailed?: () => void,
): { readonly ok: true; readonly events: readonly SyncEvent[] } | { readonly ok: false; readonly problems: readonly MappingProblem[] } {
  const problems: MappingProblem[] = [];
  const events: SyncEvent[] = [];
  items.forEach((item, index) => {
    // `mapPayload`'s own body guard (`typeof body !== "object" || body ===
    // null`) treats an array as an object, since it no longer special-cases
    // Array.isArray itself (see that file's header comment — array-body
    // rejection was hoisted up to the CALLER). At the top level that caller
    // is `execute()` above; one level down, inside a batch/manifest fan-out,
    // THIS is that caller — so a per-item array (e.g. a batch item that is
    // itself `["src-1","content-1"]` rather than an object) needs the exact
    // same rejection here, or it would fall through into resolveDotPath's
    // numeric-index array handling and get evaluated as if it were a keyed
    // object instead of being cleanly rejected.
    if (Array.isArray(item)) {
      problems.push({ field: "body", path: `items[${index}]`, problem: "array_body" });
      return;
    }
    const outcome = mapPayload(mapping, format, item, receivedAt);
    if (outcome.ok) {
      events.push(outcome.event);
    } else {
      for (const problem of outcome.problems) {
        problems.push({ ...problem, path: problem.path === "" ? `items[${index}]` : `items[${index}].${problem.path}` });
      }
    }
  });
  if (problems.length > 0) {
    onItemMappingFailed?.();
    return { ok: false, problems };
  }
  return { ok: true, events };
}

/** Extracts the bare, unqualified `sourceId` from a mapped `SyncEvent`
 *  regardless of its variant (plan-webhook-completion.md Phase 4) — an
 *  `upsert` carries it nested under `document`, a `delete` carries it
 *  directly. Used only to build the manifest's declared live-set list for
 *  `enqueueManifestReconciliation`; never affects which
 *  `IngestPushEvent.execute` call is made for that same event. */
function sourceIdOf(event: SyncEvent): string {
  return event.type === "upsert" ? event.document.sourceId : event.sourceId;
}

const WEBHOOK_SUBJECT_PREFIX = "webhook:";

/**
 * Extracts the container id `WebhookTokenResolver` (identity/) stamps onto
 * `Principal.subject` (spec-webhook-connector.md "Auth" — decision 1: "subject
 * = `webhook:{container_id}`" — a frozen, cross-spec contract, not an
 * incidental implementation detail this file is reaching past a boundary
 * for). Returns `null` if the subject doesn't match — defensive: only
 * reachable if this use case were ever wired with a resolver for a different
 * credential kind, a wiring bug, never a real runtime outcome.
 */
function containerIdFromSubject(subject: string): string | null {
  return subject.startsWith(WEBHOOK_SUBJECT_PREFIX) ? subject.slice(WEBHOOK_SUBJECT_PREFIX.length) : null;
}

/** Looks up `name` in `headers` case-insensitively (Node's own
 *  `IncomingMessage.headers` already lowercases every key on the way in, so
 *  this normalizes `name` to lowercase to match — `container.signingHeaderName`
 *  is caller-supplied at container-configuration time and may carry any
 *  casing, e.g. "X-Webhook-Signature"). A duplicated header (Node arrays
 *  only a handful of specific header names, never arbitrary custom ones in
 *  practice) takes its first value rather than being treated as present-but-
 *  ambiguous. */
function headerValueFor(headers: WebhookRequestHeaders, name: string): string | undefined {
  const raw = headers[name.toLowerCase()];
  return Array.isArray(raw) ? raw[0] : raw;
}

export class ReceiveWebhook {
  constructor(private readonly deps: ReceiveWebhookDeps) {}

  /**
   * @param body The already-`JSON.parse`d request body — used for payload
   *   mapping (Phase 1's array-body fan-out / the single-object path).
   * @param rawBody The ORIGINAL, unparsed request body text (plan-webhook-
   *   completion.md Phase 2) — distinct from `body` above; HMAC signature
   *   verification is computed over this exact string, never a
   *   re-`JSON.stringify`'d reconstruction of `body` (which could differ in
   *   whitespace/key order from what the caller actually signed).
   * @param headers The full request-headers map (plan-webhook-completion.md
   *   Phase 2) — looked up ONLY for `container.signingHeaderName`, and
   *   NEVER logged verbatim by this use case or by `adapters/http`'s
   *   own request logger (the pre-existing "never the raw token" redaction
   *   rule extends to this surface too).
   */
  async execute(credential: Credential, body: unknown, rawBody: string, headers: WebhookRequestHeaders): Promise<ReceiveWebhookResult> {
    const resolved = await this.deps.identityResolver.resolve(credential);
    if (!resolved.ok) {
      // Both `unauthenticated` and `tenant_unusable` fold into the same
      // uniform outcome (spec "Request flow": "unauthenticated |
      // tenant_unusable | container disabled -> 401" — deliberately
      // indistinguishable, no existence oracle).
      return { ok: false, reason: "unauthenticated" };
    }

    const containerId = containerIdFromSubject(resolved.principal.subject);
    if (containerId === null) {
      return { ok: false, reason: "unauthenticated" };
    }

    const container = await this.deps.webhookContainerStore.findById(resolved.principal.tenantId, containerId);
    if (container === null || container.status !== "active") {
      // A miss and a disabled container are the SAME outcome (spec
      // "Container config": "Disabling a container ... makes the receiver
      // return 401 for its tokens ... without revoking them").
      return { ok: false, reason: "unauthenticated" };
    }

    const tenantId = resolved.principal.tenantId;
    const containerRef = container.id;

    // plan-webhook-completion.md Phase 2 — runs right after container load,
    // before payload mapping / Phase 1's batch fan-out. Skipped entirely
    // (unchanged pre-Phase-2 behavior) when no signing secret is configured.
    if (container.signingSecretCiphertext !== null) {
      const verification = this.verifySignature(container, rawBody, headers);
      if (!verification.ok) {
        this.deps.onSignatureFailure?.(verification.reason);
        return { ok: false, reason: "signature_rejected", problem: verification.reason, tenantId, containerRef };
      }
    }

    const receivedAt = this.deps.clock.now().toISOString();

    // plan-webhook-completion.md Phase 4 — the manifest envelope: a
    // top-level OBJECT (never an array) with `full_sync === true`, detected
    // after signature verification, before Phase 1's array-body batch
    // detection below (mutually exclusive shapes — an object can never also
    // be `Array.isArray`).
    if (!Array.isArray(body) && typeof body === "object" && body !== null && (body as Record<string, unknown>).full_sync === true) {
      return this.executeManifest(body as Record<string, unknown>, container.fieldMapping, container.format, container.fullSyncEnabled, receivedAt, tenantId, containerRef);
    }

    if (Array.isArray(body)) {
      if (!this.deps.batch.enabled) {
        // Old single-object-only behavior: an array body is a plain mapping
        // problem, identical to what `mapPayload` itself used to return
        // before Phase 1 moved this check up here.
        return {
          ok: false,
          reason: "mapping_error",
          problems: [{ field: "body", path: "", problem: "array_body" }],
          tenantId,
          containerRef,
        };
      }
      return this.executeBatch(body, container.fieldMapping, container.format, receivedAt, tenantId, containerRef);
    }

    const outcome = mapPayload(container.fieldMapping, container.format, body, receivedAt);
    if (!outcome.ok) {
      return { ok: false, reason: "mapping_error", problems: outcome.problems, tenantId, containerRef };
    }

    await this.deps.ingestPushEvent.execute(tenantId, containerRef, outcome.event);
    await this.recordReceivedBestEffort(tenantId, containerRef, receivedAt);

    return { ok: true, tenantId, containerRef };
  }

  /** Decrypts the container's signing secret and verifies `rawBody` against
   *  the configured header — see `verifyWebhookSignature`'s own doc comment
   *  for the exact verification rules. `container.signingHeaderName` is
   *  guaranteed non-null whenever `signingSecretCiphertext` is set
   *  (`validateWebhookContainerFields` enforces the pair together at write
   *  time); the `null` fallback below is defensive only, never a real
   *  runtime path through this module's own write paths. */
  private verifySignature(container: WebhookContainer, rawBody: string, headers: WebhookRequestHeaders): ReturnType<typeof verifyWebhookSignature> {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- guarded by the `!== null` check at the one call site above.
    const secret = this.deps.signingSecretCipher.decrypt(container.signingSecretCiphertext!);
    const headerValue = container.signingHeaderName === null ? undefined : headerValueFor(headers, container.signingHeaderName);
    return verifyWebhookSignature(secret, headerValue, rawBody, container.signingToleranceSeconds, this.deps.clock.now());
  }

  /** Phase 1 (batch payloads): a top-level array body fans out to one
   *  `IngestPushEvent.execute` call per element, in order. Caps/emptiness are
   *  checked before any mapping is attempted; a mapping failure on any
   *  element rejects the whole batch and enqueues nothing (all-or-nothing).
   *  A mid-loop `execute` rejection propagates uncaught (rule 12 — handled
   *  like a remote call) — items already passed to `execute` before the
   *  failure stay durably enqueued; no rollback is attempted. */
  private async executeBatch(
    items: readonly unknown[],
    fieldMapping: FieldMapping,
    format: WebhookContainerFormat,
    receivedAt: string,
    tenantId: string,
    containerRef: string,
  ): Promise<ReceiveWebhookResult> {
    if (items.length === 0) {
      this.deps.onBatchRejected?.("empty_batch");
      return { ok: false, reason: "batch_rejected", problem: "empty_batch", tenantId, containerRef };
    }
    if (items.length > this.deps.batch.maxItems) {
      this.deps.onBatchRejected?.("batch_too_large");
      return { ok: false, reason: "batch_rejected", problem: "batch_too_large", tenantId, containerRef };
    }

    const mapped = mapItemsOrFail(fieldMapping, format, items, receivedAt, () => this.deps.onBatchRejected?.("item_mapping_failed"));
    if (!mapped.ok) {
      return { ok: false, reason: "mapping_error", problems: mapped.problems, tenantId, containerRef };
    }

    for (const event of mapped.events) {
      // eslint-disable-next-line no-await-in-loop -- sequential, in order (Phase 1: "once per event, in order"); a mid-loop rejection must leave 1..k-1 already durably enqueued.
      await this.deps.ingestPushEvent.execute(tenantId, containerRef, event);
    }
    await this.recordReceivedBestEffort(tenantId, containerRef, receivedAt);

    return { ok: true, tenantId, containerRef, upserted: mapped.events.length };
  }

  /** Phase 4 (manifest reconciliation): a `{"full_sync": true, "events":
   *  [...]}` envelope declares the container's COMPLETE current live set.
   *  Reuses Phase 1's `mapItemsOrFail` fan-out loop for the per-item mapping
   *  (Assumptions: "reuse the SAME mapItemsOrFail helper Phase 1 built for
   *  exactly this reuse case"), routing mapping failures to this phase's OWN
   *  `manifest_rejected`-adjacent counter rather than batch's. An empty
   *  `events: []` is a valid complete manifest ("nothing is live anymore") —
   *  `mapItemsOrFail` returns `{ok: true, events: []}` for an empty array
   *  with no special-casing needed here, unlike batch's own `empty_batch`
   *  rejection. */
  private async executeManifest(
    body: Record<string, unknown>,
    fieldMapping: FieldMapping,
    format: WebhookContainerFormat,
    fullSyncEnabled: boolean,
    receivedAt: string,
    tenantId: string,
    containerRef: string,
  ): Promise<ReceiveWebhookResult> {
    if (!fullSyncEnabled) {
      this.deps.onManifestRejected?.("full_sync_not_enabled");
      return { ok: false, reason: "manifest_rejected", problem: "full_sync_not_enabled", tenantId, containerRef };
    }

    const events = body.events;
    if (!Array.isArray(events)) {
      this.deps.onManifestRejected?.("invalid_manifest_shape");
      return { ok: false, reason: "manifest_rejected", problem: "invalid_manifest_shape", tenantId, containerRef };
    }
    if (events.length > this.deps.manifest.maxItems) {
      this.deps.onManifestRejected?.("manifest_too_large");
      return { ok: false, reason: "manifest_rejected", problem: "manifest_too_large", tenantId, containerRef };
    }

    const mapped = mapItemsOrFail(fieldMapping, format, events, receivedAt, () => this.deps.onManifestRejected?.("item_mapping_failed"));
    if (!mapped.ok) {
      return { ok: false, reason: "mapping_error", problems: mapped.problems, tenantId, containerRef };
    }

    for (const event of mapped.events) {
      // eslint-disable-next-line no-await-in-loop -- sequential, in order, mirroring executeBatch's own all-or-nothing-mapping-then-sequential-enqueue shape.
      await this.deps.ingestPushEvent.execute(tenantId, containerRef, event);
    }

    // The manifest's own declared live set — bare, unqualified source ids —
    // deliberately excludes delete-type entries. A delete-type entry is the
    // caller declaring "this id is gone," the opposite of "still live"; the
    // whole point of manifest reconciliation (spec "Deletion correctness"
    // decision 3, posture 2) is to be the safety net that GUARANTEES the
    // resulting row leaves the index, even if this manifest's own per-id
    // IngestPushEvent delivery (looped above) is later quarantined after
    // exhausting retries. Treating a delete-type id as "live" would defeat
    // that guarantee for exactly the ids it exists to protect — the next
    // reconciliation pass would never touch a document the manifest itself
    // says should be gone. deleteDocument is documented idempotent
    // (deliver-manifest-reconciliations.ts), so this never double-deletes
    // unsafely even when both paths race to delete the same id.
    const mappedSourceIds = mapped.events.filter((event) => event.type !== "delete").map(sourceIdOf);
    await this.deps.enqueueManifestReconciliation.execute(tenantId, containerRef, mappedSourceIds);

    await this.recordReceivedBestEffort(tenantId, containerRef, receivedAt);

    return { ok: true, tenantId, containerRef, upserted: mapped.events.length, reconciliation: "scheduled" };
  }

  // Health-surface telemetry (spec "Durable inbox" — the container's "last
  // received" half). Deliberately best-effort: every event is ALREADY
  // durably accepted by the time this runs (the spec's own Response-codes
  // table: "500 ... before the inbox write committed" — nothing after that
  // point may turn a 202 into a failure), so a rejection here is caught and
  // logged, never allowed to affect the outcome returned to the caller.
  private async recordReceivedBestEffort(tenantId: string, containerRef: string, receivedAt: string): Promise<void> {
    try {
      await this.deps.webhookContainerStore.recordReceived(tenantId, containerRef, receivedAt);
    } catch (cause) {
      // eslint-disable-next-line no-console
      console.error("connectors/webhook: recordReceived failed (event already durably accepted)", cause);
    }
  }
}
