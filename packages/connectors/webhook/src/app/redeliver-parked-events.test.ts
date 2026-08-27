// Unit tests for RedeliverParkedEvents (docs/specs/spec-connector-health.md
// Decision 3; plan-deliver-connector-health.md WP6/Assumption A7/A8).
// Mirrors connectors/runtime's retry-connector-sync.test.ts's own
// deferred-promise technique (rule-testing rule 6 — no sleep-based waits;
// the test, not real I/O, controls exactly when the "background" work
// settles) — plain object fakes for the two narrow ports this use case
// depends on (`Pick<PushInboxStore, "unparkContainer">`/
// `Pick<DeliverPushEvents, "drainContainer">`), same convention as this
// module's own get-webhook-container-health.test.ts/list-webhook-container-health.test.ts.

import { describe, expect, it, vi } from "vitest";

import { WebhookContainerNotFoundError } from "../domain/errors.js";
import type { WebhookContainer } from "../domain/webhook-container.js";
import { RedeliverParkedEvents } from "./redeliver-parked-events.js";

const FIXED_CLOCK = { now: () => new Date("2026-08-08T00:00:00.000Z") };

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_TENANT_ID = "22222222-2222-2222-2222-222222222222";
const CONTAINER_KEY = "container-a";
const OTHER_CONTAINER_KEY = "container-b";

function existingContainer(overrides: Partial<WebhookContainer> = {}): WebhookContainer {
  return {
    tenantId: TENANT_ID,
    id: CONTAINER_KEY,
    name: "Zapier feed",
    fieldMapping: { sourceId: "data.id", content: "data.body" },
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
    createdAt: "2026-08-05T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
    ...overrides,
  };
}

/** Finds `CONTAINER_KEY` for `TENANT_ID` — every existing test in this file
 *  proves ack/unpark/drain/guard behavior for an EXISTING container, so they
 *  all wire this same happy-path `findById` fake unless a test overrides it
 *  (the two new not-found/cross-tenant tests below). */
function foundContainerStore() {
  return { findById: vi.fn(async () => existingContainer()) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Deterministically flushes the microtask queue (rule-testing rule 6 — no
 *  sleep-based waits; `setImmediate` is a macrotask, guaranteed by Node to
 *  run only after every currently-queued microtask, including chained
 *  `.then()`/`.catch()`/`.finally()` continuations, has already drained) —
 *  mirrors retry-connector-sync.test.ts's own `flushMicrotasks` helper. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("RedeliverParkedEvents.execute", () => {
  it("acknowledges immediately with {status: 'requested'} without waiting for unparkContainer/DeliverPushEvents to complete", async () => {
    const { promise: unparkPromise, resolve: resolveUnpark } = deferred<number>();
    const unparkContainer = vi.fn(() => unparkPromise);
    const drainContainer = vi.fn(async () => undefined);

    const useCase = new RedeliverParkedEvents({
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      webhookContainerStore: foundContainerStore(),
      clock: FIXED_CLOCK,
    });

    const result = await useCase.execute(TENANT_ID, CONTAINER_KEY);

    // The ack resolved even though unparkContainer is still pending — proof
    // the caller was never made to wait on it.
    expect(result).toEqual({ status: "requested" });
    expect(drainContainer).not.toHaveBeenCalled();

    // Now let the "background" work actually finish, and prove
    // DeliverPushEvents.drainContainer() really does run, only AFTER unpark
    // resolves (Decision 3: "fire-and-forget calling unparkContainer then
    // DeliverPushEvents.drainContainer()").
    resolveUnpark(3);
    await flushMicrotasks();
    expect(drainContainer).toHaveBeenCalledTimes(1);
  });

  it("unparks only the requested (tenantId, containerKey) — never another container's parked events", async () => {
    const unparkContainer = vi.fn(async () => 2);
    const drainContainer = vi.fn(async () => undefined);
    const useCase = new RedeliverParkedEvents({
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      webhookContainerStore: foundContainerStore(),
      clock: FIXED_CLOCK,
    });

    await useCase.execute(TENANT_ID, CONTAINER_KEY);
    await flushMicrotasks();

    expect(unparkContainer).toHaveBeenCalledTimes(1);
    expect(unparkContainer).toHaveBeenCalledWith(TENANT_ID, CONTAINER_KEY, FIXED_CLOCK.now());
    expect(unparkContainer).not.toHaveBeenCalledWith(TENANT_ID, OTHER_CONTAINER_KEY, expect.anything());
  });

  // Regression coverage for the fix (code review finding — connectors/health
  // WP7): unparkContainer used to rely on the database's own now() instead
  // of an app-injected timestamp, inconsistent with claimDue's own asOf
  // parameter. Proves the app-injected clock is what's actually passed,
  // using a distinguishable timestamp rather than relying on FIXED_CLOCK's
  // default value matching by coincidence.
  it("passes the app-injected clock's now() as unparkContainer's asOf, not the database's own clock", async () => {
    const unparkContainer = vi.fn(async () => 1);
    const drainContainer = vi.fn(async () => undefined);
    const distinctiveNow = new Date("2026-09-01T12:34:56.000Z");

    const useCase = new RedeliverParkedEvents({
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      webhookContainerStore: foundContainerStore(),
      clock: { now: () => distinctiveNow },
    });

    await useCase.execute(TENANT_ID, CONTAINER_KEY);
    await flushMicrotasks();

    expect(unparkContainer).toHaveBeenCalledWith(TENANT_ID, CONTAINER_KEY, distinctiveNow);
  });

  it("a request for a key already in progress is a safe no-op — same ack, no second unparkContainer call, distinct log line", async () => {
    const { promise } = deferred<number>();
    const unparkContainer = vi.fn(() => promise);
    const drainContainer = vi.fn(async () => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);

    const useCase = new RedeliverParkedEvents({
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      webhookContainerStore: foundContainerStore(),
      clock: FIXED_CLOCK,
    });

    const first = await useCase.execute(TENANT_ID, CONTAINER_KEY);
    const second = await useCase.execute(TENANT_ID, CONTAINER_KEY);

    expect(first).toEqual({ status: "requested" });
    expect(second).toEqual({ status: "requested" });
    expect(unparkContainer).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith("accounts: connector action already in progress", {
      tenantId: TENANT_ID,
      containerKey: CONTAINER_KEY,
      action: "redeliver",
    });
  });

  it("self-heals a stuck guard once its claim goes stale — a hung underlying drain no longer wedges the key forever", async () => {
    // A drain that never settles (unparkContainer's own promise is never
    // resolved/rejected) — the failure mode SingleFlightGuard's stale-claim
    // deadline exists for.
    const { promise: hungPromise } = deferred<number>();
    const unparkContainer = vi.fn(() => hungPromise);
    const drainContainer = vi.fn(async () => undefined);

    let now = new Date("2026-08-08T00:00:00.000Z");
    const useCase = new RedeliverParkedEvents({
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      webhookContainerStore: foundContainerStore(),
      clock: { now: () => now },
    });

    await useCase.execute(TENANT_ID, CONTAINER_KEY);
    await flushMicrotasks();
    expect(unparkContainer).toHaveBeenCalledTimes(1);

    // Still within the default 10-minute stale window — duplicate is
    // suppressed as normal.
    now = new Date("2026-08-08T00:05:00.000Z");
    await useCase.execute(TENANT_ID, CONTAINER_KEY);
    await flushMicrotasks();
    expect(unparkContainer).toHaveBeenCalledTimes(1);

    // Past the stale window, with the first call's drain STILL never having
    // settled — a fresh call must run a fresh execution rather than being
    // suppressed forever.
    now = new Date("2026-08-08T00:11:00.000Z");
    await useCase.execute(TENANT_ID, CONTAINER_KEY);
    await flushMicrotasks();
    expect(unparkContainer).toHaveBeenCalledTimes(2);
  });

  it("releases the in-progress guard when the underlying drain rejects — a second call for the same key runs a fresh execution immediately after", async () => {
    const unparkContainer = vi.fn(async () => 1);
    const boom = new Error("boom — drain blew up");
    const drainContainer = vi.fn().mockRejectedValueOnce(boom).mockResolvedValue(undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const useCase = new RedeliverParkedEvents({
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      webhookContainerStore: foundContainerStore(),
      clock: FIXED_CLOCK,
    });

    await useCase.execute(TENANT_ID, CONTAINER_KEY);
    await flushMicrotasks();
    expect(drainContainer).toHaveBeenCalledTimes(1);

    // A second call for the SAME key, issued only after the first's
    // rejection has settled (finally-based release, per Assumption A7) —
    // treated as a fresh request, not a suppressed duplicate.
    const second = await useCase.execute(TENANT_ID, CONTAINER_KEY);
    expect(second).toEqual({ status: "requested" });
    await flushMicrotasks();
    expect(unparkContainer).toHaveBeenCalledTimes(2);
    expect(drainContainer).toHaveBeenCalledTimes(2);
  });

  it("logs the background failure distinctly once the underlying drain rejects", async () => {
    const unparkContainer = vi.fn(async () => 1);
    const boom = new Error("boom — drain blew up");
    const drainContainer = vi.fn(async () => {
      throw boom;
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const useCase = new RedeliverParkedEvents({
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      webhookContainerStore: foundContainerStore(),
      clock: FIXED_CLOCK,
    });

    await useCase.execute(TENANT_ID, CONTAINER_KEY);
    await flushMicrotasks();

    expect(errorSpy).toHaveBeenCalledWith("connectors/webhook: background redelivery failed after ack", {
      tenantId: TENANT_ID,
      containerKey: CONTAINER_KEY,
      error: boom,
    });
  });

  it("logs the background failure when unparkContainer itself rejects — DeliverPushEvents.drainContainer() is never called", async () => {
    const boom = new Error("boom — unpark blew up");
    const unparkContainer = vi.fn(async () => {
      throw boom;
    });
    const drainContainer = vi.fn(async () => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const useCase = new RedeliverParkedEvents({
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      webhookContainerStore: foundContainerStore(),
      clock: FIXED_CLOCK,
    });

    await useCase.execute(TENANT_ID, CONTAINER_KEY);
    await flushMicrotasks();

    expect(drainContainer).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith("connectors/webhook: background redelivery failed after ack", {
      tenantId: TENANT_ID,
      containerKey: CONTAINER_KEY,
      error: boom,
    });
  });

  // Regression coverage for the bug this file's header comment previously
  // had no test for: `unparkContainer` is a raw UPDATE that silently affects
  // zero rows for a nonexistent/cross-tenant container and never throws, so
  // WITHOUT an explicit existence/ownership check `execute()` would still ack
  // `{status: 'requested'}` for a container that isn't the calling tenant's —
  // violating spec-connector-health.md's Security NFR ("a guessed container
  // key belonging to another tenant returns null/404, never another tenant's
  // data"). These two cases prove the fix: `findById` reporting a miss (or a
  // hit for a DIFFERENT tenant) makes `execute()` reject with
  // `WebhookContainerNotFoundError` BEFORE either `unparkContainer` or
  // `DeliverPushEvents.drainContainer()` is ever called — the existence check runs
  // synchronously ahead of the fire-and-forget dispatch, so there is no
  // background work left to await.

  it("rejects with WebhookContainerNotFoundError when no container exists for this (tenantId, containerKey) — unparkContainer/DeliverPushEvents are never called", async () => {
    const unparkContainer = vi.fn(async () => 0);
    const drainContainer = vi.fn(async () => undefined);
    const findById = vi.fn(async () => null);

    const useCase = new RedeliverParkedEvents({
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      webhookContainerStore: { findById },
      clock: FIXED_CLOCK,
    });

    await expect(useCase.execute(TENANT_ID, "missing-container")).rejects.toBeInstanceOf(WebhookContainerNotFoundError);
    await flushMicrotasks();

    expect(findById).toHaveBeenCalledWith(TENANT_ID, "missing-container");
    expect(unparkContainer).not.toHaveBeenCalled();
    expect(drainContainer).not.toHaveBeenCalled();
  });

  // Regression coverage for the TOCTOU race this file's header comment now
  // documents: a prior revision checked `inProgress.has(key)` synchronously
  // but only claimed the guard AFTER awaiting `findById`, so two concurrent
  // calls for the same key could both pass the `has()` check before either
  // claimed it — both proceeding to unpark and dispatch delivery. The fix
  // claims the guard in the SAME synchronous tick as the `has()` check, so a
  // second call issued while the first is still awaiting `findById` must
  // observe the guard already held and short-circuit without ever calling
  // `findById` a second time.
  it("a second call issued while the first is still awaiting findById observes the guard already held — never double-claims", async () => {
    const { promise: findByIdPromise, resolve: resolveFindById } = deferred<ReturnType<typeof existingContainer> | null>();
    const findById = vi.fn(() => findByIdPromise);
    const unparkContainer = vi.fn(async () => 1);
    const drainContainer = vi.fn(async () => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);

    const useCase = new RedeliverParkedEvents({
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      webhookContainerStore: { findById },
      clock: FIXED_CLOCK,
    });

    // First call starts and is now suspended awaiting findById.
    const firstResultPromise = useCase.execute(TENANT_ID, CONTAINER_KEY);

    // Second call for the SAME key, issued before findById has resolved —
    // must be a suppressed no-op, not a second concurrent attempt.
    const second = await useCase.execute(TENANT_ID, CONTAINER_KEY);
    expect(second).toEqual({ status: "requested" });
    expect(findById).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith("accounts: connector action already in progress", {
      tenantId: TENANT_ID,
      containerKey: CONTAINER_KEY,
      action: "redeliver",
    });

    resolveFindById(existingContainer());
    await firstResultPromise;
    await flushMicrotasks();

    // Only the first call's work ever ran.
    expect(unparkContainer).toHaveBeenCalledTimes(1);
    expect(drainContainer).toHaveBeenCalledTimes(1);
  });

  it("rejects with WebhookContainerNotFoundError for a container that belongs to a DIFFERENT tenant — never unparks or delivers another tenant's rows", async () => {
    const unparkContainer = vi.fn(async () => 0);
    const drainContainer = vi.fn(async () => undefined);
    // findById is itself tenant-scoped (WebhookContainerStore's own
    // contract — `findById(tenantId, id)`), so a real adapter would already
    // return null for a cross-tenant lookup; this fake makes that contract
    // explicit rather than relying on the real Postgres row-level security.
    const findById = vi.fn(async (tenantId: string) => (tenantId === OTHER_TENANT_ID ? existingContainer({ tenantId: OTHER_TENANT_ID }) : null));

    const useCase = new RedeliverParkedEvents({
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      webhookContainerStore: { findById },
      clock: FIXED_CLOCK,
    });

    await expect(useCase.execute(TENANT_ID, CONTAINER_KEY)).rejects.toBeInstanceOf(WebhookContainerNotFoundError);
    await flushMicrotasks();

    expect(findById).toHaveBeenCalledWith(TENANT_ID, CONTAINER_KEY);
    expect(unparkContainer).not.toHaveBeenCalled();
    expect(drainContainer).not.toHaveBeenCalled();
  });
});
