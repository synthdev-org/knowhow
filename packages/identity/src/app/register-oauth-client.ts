// docs/plans/plan-oidc-machine-credentials.md Phase 1 — the actual
// registration ORCHESTRATION lives here, at the app layer, not inside a
// Postgres adapter (mirrors accounts/src/app/configure-oidc.ts's "validate
// via discovery, then persist" shape). Three steps — PRD Decision 9's
// proof-of-possession requirement adds a verification step between
// discovery and persistence, reusing OAuthTokenVerifier (the same port
// OAuthResolver already uses for resolve-time checks — a composition of
// existing capability, not new verification logic).

import type { OAuthClientRegistrar, RegisterOutcome } from "../domain/oauth-client-registrar.js";
import type { OAuthClientWriter } from "../domain/oauth-client-writer.js";
import type { RegisterOAuthClientInput } from "../domain/oauth-client.js";
import type { OAuthIssuerDiscoverer } from "../domain/oauth-issuer-discoverer.js";
import type { OAuthTokenVerifier } from "../domain/oauth-token-verifier.js";
import { logAndCountFailure } from "./log-and-count-failure.js";
import type { Counter } from "./metrics-counter.js";
import { truncateLogValue } from "./truncate-log-value.js";

type RegisterFailureReason = Extract<RegisterOutcome, { ok: false }>["reason"];

export class RegisterOAuthClient implements OAuthClientRegistrar {
  constructor(
    private readonly discoverer: OAuthIssuerDiscoverer,
    private readonly tokenVerifier: OAuthTokenVerifier,
    private readonly writer: OAuthClientWriter,
    /** identity_oauth_registration_total — constructed/wired at the
     *  composition root in Phase 3; Phase 1's own tests inject a no-op fake. */
    private readonly registrationOutcomes: Counter,
  ) {}

  /** Logs + counts a registration failure with one shared shape, then
   *  returns the typed `RegisterOutcome` failure — collapses the 3
   *  near-identical log/count/return blocks register() previously repeated
   *  by hand (code-review finding). issuer/clientId are ALWAYS truncated
   *  here (never the caller's choice) — every call site logs admin-supplied,
   *  not-yet-fully-validated input, so there is no branch that should ever
   *  skip it (a prior code-review finding caught the success-path log
   *  bypassing this exact truncation). */
  private fail(reason: RegisterFailureReason, input: RegisterOAuthClientInput): RegisterOutcome {
    logAndCountFailure(
      "warn",
      "identity: oauth registration failed",
      { issuer: truncateLogValue(input.issuer), clientId: truncateLogValue(input.clientId), reason },
      this.registrationOutcomes,
      { outcome: reason },
    );
    return { ok: false, reason };
  }

  async register(input: RegisterOAuthClientInput): Promise<RegisterOutcome> {
    const discovery = await this.discoverer.discover(input.issuer);
    if (!discovery.ok) {
      return this.fail(discovery.reason, input);
    }

    // Decision 9 — proves the admin can currently obtain a valid token for
    // this exact (issuer, clientId) before persisting anything: the same
    // check OAuthResolver runs at resolve time, run once here instead. Not
    // a new verification path — the exact same OAuthTokenVerifier.verify()
    // Unit 1 already builds.
    const verified = await this.tokenVerifier.verify(input.proofToken, input.issuer, input.clientId);
    if (verified === null) {
      return this.fail("proof_token_invalid", input);
    }

    // input.proofToken is never read again after the verify() call above
    // and is never part of what writer.insert persists — OAuthClientRecord
    // has no token/secret field (Decision 9: "never stored").
    const result = await this.writer.insert(input);
    if (!result.ok) {
      return this.fail(result.reason, input);
    }

    // Truncated for the same reason every failure branch above is (code-
    // review finding): clientId has no character/format restriction at the
    // wire boundary (contract.ts's registerOAuthClientRequestSchema is
    // `z.string().min(1)`), so this is still admin-supplied, not-yet-
    // sanitized input the first time it reaches a log line — unlike
    // OAuthResolver's later, separate log statements, which only ever log
    // an ALREADY-registered record's fields after this truncated line is
    // the value of record.
    console.info("identity: oauth client registered", {
      id: result.record.id,
      tenantId: result.record.tenantId,
      issuer: truncateLogValue(result.record.issuer),
      clientId: truncateLogValue(result.record.clientId),
    });
    this.registrationOutcomes.add(1, { outcome: "success" });
    return result;
  }
}
