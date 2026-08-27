// Adapter for domain/license-check-client.ts's `LicenseCheckClient` port
// (spec-licensing.md Decision 2 — weekly best-effort phone-home for
// self-hosted deployments).
//
// Wire format (2026-08-04 amendment: "Phone-home responses are now
// signed"): the vendor endpoint is POSTed `{ licenseId, instanceId }` and
// replies 200 with JSON `{ token: string }`, where `token` is a compact JWS
// produced by jose's `SignJWT` with payload `{ result: 'active' | 'revoked'
// }` and protected header `alg: 'EdDSA'` — signed with a distinct "phone-home
// response key" (Ed25519, same jose/algorithm family as the license token
// itself, but never the same key). The client verifies the JWS against
// `responsePublicKeyPem` before trusting `result` at all.
//
// Failure mapping (load-bearing property, spec's own callout: "network
// unreachability is never treated as invalidity") — every one of the
// following collapses to `{ result: 'unreachable' }`, never `'revoked'`:
// network/DNS error, request timeout, non-2xx status, unparsable/missing-
// `token` body, a `token` that fails signature verification (forged or
// unsigned response — an on-path attacker cannot force either outcome), or a
// verified payload whose `result` isn't one of the two known values.
import { importSPKI, jwtVerify } from "jose";

import type { LicenseCheckClient } from "../../domain/license-check-client.js";

export class HttpLicenseCheckClient implements LicenseCheckClient {
  constructor(
    private readonly config: {
      endpointUrl: string;
      responsePublicKeyPem: string;
      timeoutMs: number;
    },
  ) {}

  async check(licenseId: string, instanceId: string): Promise<{ result: "active" | "revoked" } | { result: "unreachable" }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);

    let responseBody: unknown;
    try {
      const response = await fetch(this.config.endpointUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ licenseId, instanceId }),
        signal: controller.signal,
      });

      if (!response.ok) {
        return { result: "unreachable" };
      }

      try {
        responseBody = await response.json();
      } catch {
        return { result: "unreachable" };
      }
    } catch {
      // Network error, DNS failure, or AbortController firing on timeout.
      return { result: "unreachable" };
    } finally {
      clearTimeout(timer);
    }

    if (typeof responseBody !== "object" || responseBody === null || typeof (responseBody as { token?: unknown }).token !== "string") {
      return { result: "unreachable" };
    }
    const token = (responseBody as { token: string }).token;

    let payload: unknown;
    try {
      const publicKey = await importSPKI(this.config.responsePublicKeyPem, "EdDSA");
      const verified = await jwtVerify(token, publicKey, { algorithms: ["EdDSA"] });
      payload = verified.payload;
    } catch {
      // Bad/missing signature, wrong key, malformed JWS — never trust it.
      return { result: "unreachable" };
    }

    const result = (payload as { result?: unknown }).result;
    if (result === "active" || result === "revoked") {
      return { result };
    }
    return { result: "unreachable" };
  }
}
