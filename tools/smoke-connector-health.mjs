#!/usr/bin/env node
// Post-deploy smoke check (docs/specs/spec-connector-health.md Decision 8):
// "a post-deploy smoke check — one script ... that calls all five routes
// against a known fixture tenant/container and asserts 200s, run once per
// deploy." Started in WP2 (`GET /connectors/health`); WP3 added
// `GET /connectors/webhook-health`; WP5 added the pull-connector remediation
// routes; WP6 (this revision) adds its own new route,
// `POST /webhook-containers/{id}/redeliver` — all five routes are now
// covered; WP7's closing pass finalizes the documented failure-behavior
// contract (non-zero exit, printed per-route status — no CI/CD pipeline
// exists in this repo to wire it into automatically, so it is run as a
// manual post-deploy step per docs/ops/hosting.md).
//
// Usage:
//   SMOKE_BASE_URL=https://dogfood.example.com \
//   SMOKE_SESSION_COOKIE="knowhow_session=<real fixture session token>" \
//   SMOKE_FIXTURE_CONNECTOR_INSTANCE=<real fixture connector instance> \
//   SMOKE_FIXTURE_CONTAINER_KEY=<real fixture container key> \
//   SMOKE_FIXTURE_WEBHOOK_CONTAINER_ID=<real fixture webhook container id> \
//   node tools/smoke-connector-health.mjs
//
// `SMOKE_SESSION_COOKIE` must be a valid, already-authenticated session
// cookie for a real fixture tenant/user in the target environment — this
// script does not perform login itself (Decision 8 is a post-deploy
// verification step, not a synthetic-user provisioning tool).
//
// `SMOKE_FIXTURE_CONNECTOR_INSTANCE`/`SMOKE_FIXTURE_CONTAINER_KEY` (WP5)
// name a real, already-configured pull-connector container for the fixture
// tenant — required once the `POST .../retry` route below is exercised.
// Per WP7's Security review: this route genuinely triggers one real
// outbound call to that container's actual connector source on every smoke
// run, no different in kind from that container's normal schedule — worth
// the fixture owner knowing when choosing what it points at.
//
// `SMOKE_FIXTURE_WEBHOOK_CONTAINER_ID` (WP6) names a real, already-
// configured webhook container id for the fixture tenant — required once
// the `POST .../redeliver` route below is exercised. Per WP7's Security
// review: unlike the retry route above, this one makes no outbound
// third-party call — DeliverPushEvents delivers already-received rows into
// knowhow's own indexing, so this is one real internal indexing pass, not a
// new amplification.
//
// Exits non-zero on any non-expected-status response or a request-level
// failure (timeout/network error), printing which route(s) failed and their
// status — the "actual pass/fail gate" Decision 8 calls for.

const baseUrl = process.env.SMOKE_BASE_URL;
const sessionCookie = process.env.SMOKE_SESSION_COOKIE;
const fixtureConnectorInstance = process.env.SMOKE_FIXTURE_CONNECTOR_INSTANCE;
const fixtureContainerKey = process.env.SMOKE_FIXTURE_CONTAINER_KEY;
const fixtureWebhookContainerId = process.env.SMOKE_FIXTURE_WEBHOOK_CONTAINER_ID;

if (!baseUrl || !sessionCookie) {
  console.error(
    "smoke-connector-health: SMOKE_BASE_URL and SMOKE_SESSION_COOKIE must both be set (see this file's header comment for usage).",
  );
  process.exit(1);
}

if (!fixtureConnectorInstance || !fixtureContainerKey) {
  console.error(
    "smoke-connector-health: SMOKE_FIXTURE_CONNECTOR_INSTANCE and SMOKE_FIXTURE_CONTAINER_KEY must both be set (see this file's header comment for usage).",
  );
  process.exit(1);
}

if (!fixtureWebhookContainerId) {
  console.error(
    "smoke-connector-health: SMOKE_FIXTURE_WEBHOOK_CONTAINER_ID must be set (see this file's header comment for usage).",
  );
  process.exit(1);
}

/** One entry per connector-health route this PRD introduces
 * (docs/specs/spec-connector-health.md Decision 8: "calls all five routes").
 * WP2 added the first (pull-connector read); WP3 added the second (webhook
 * read); WP5 added the pull-connector remediation routes ("Retry sync
 * now"/"Clear quarantine"); WP6 (this revision) adds the fifth and final
 * route, the webhook remediation action ("Redeliver parked events") — all
 * five routes are now covered. */
const ROUTES = [
  { method: "GET", path: "/api/accounts/connectors/health", expectedStatus: 200 },
  { method: "GET", path: "/api/accounts/connectors/webhook-health", expectedStatus: 200 },
  {
    method: "POST",
    path: `/api/accounts/connectors/${encodeURIComponent(fixtureConnectorInstance)}/${encodeURIComponent(fixtureContainerKey)}/retry`,
    expectedStatus: 200,
  },
  {
    method: "POST",
    path: `/api/accounts/connectors/${encodeURIComponent(fixtureConnectorInstance)}/${encodeURIComponent(fixtureContainerKey)}/clear-quarantine`,
    expectedStatus: 204,
  },
  {
    method: "POST",
    path: `/api/accounts/webhook-containers/${encodeURIComponent(fixtureWebhookContainerId)}/redeliver`,
    expectedStatus: 200,
  },
];

async function checkRoute(route) {
  const url = new URL(route.path, baseUrl);
  try {
    const response = await fetch(url, {
      method: route.method,
      headers: { cookie: sessionCookie },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== route.expectedStatus) {
      return { route, ok: false, detail: `expected ${route.expectedStatus}, got ${response.status}` };
    }
    return { route, ok: true };
  } catch (error) {
    return { route, ok: false, detail: `request failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function main() {
  const results = await Promise.all(ROUTES.map(checkRoute));
  const failures = results.filter((result) => !result.ok);

  for (const result of results) {
    const label = `${result.route.method} ${result.route.path}`;
    if (result.ok) {
      console.log(`OK   ${label}`);
    } else {
      console.error(`FAIL ${label} — ${result.detail}`);
    }
  }

  if (failures.length > 0) {
    console.error(`smoke-connector-health: ${failures.length}/${results.length} route(s) failed.`);
    process.exit(1);
  }

  console.log(`smoke-connector-health: all ${results.length} route(s) OK.`);
}

await main();
