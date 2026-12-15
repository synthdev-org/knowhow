// Shared fakes for the self-hosted license state-machine laws. Fakes sit only at the
// licensing ports (Clock, DeploymentLicenseStore, LicenseValidator, LicenseCheckClient).
// The validator fake mirrors the real contract: expiry is judged against the `now` it is
// handed (the caller's effective now), and `expired` carries the token's own notAfter.
import type { Clock } from "../packages/licensing/src/domain/clock.ts";
import type { DeploymentLicenseStore, PersistedDeploymentState } from "../packages/licensing/src/domain/deployment-license-store.ts";
import type { LicenseCheckClient } from "../packages/licensing/src/domain/license-check-client.ts";
import type { LicenseValidator } from "../packages/licensing/src/domain/license-validator.ts";

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const T0 = Date.UTC(2026, 0, 1);
export const VALID_END = T0 + 200 * DAY; // notAfter of the "valid" token
export const EXPIRED_AT = T0 - 5 * DAY; // notAfter of the "expired" token
export const SECRET = "law-secret";
export type TokenKind = "none" | "valid" | "expired" | "bad";
export const tokenOf = (k: TokenKind): string | undefined => (k === "none" ? undefined : k);

export class FakeClock implements Clock {
  ms = T0;
  now() {
    return new Date(this.ms);
  }
}

export class FakeStore implements DeploymentLicenseStore {
  row: PersistedDeploymentState | null = null;
  async read() {
    return this.row === null ? null : { ...this.row };
  }
  async write(s: PersistedDeploymentState) {
    this.row = { ...s };
  }
}

export const fakeValidator: LicenseValidator = {
  verify(token, now) {
    if (token === "bad") return { ok: false, reason: "invalid_signature" };
    if (token === "expired") return { ok: false, reason: "expired", notAfter: new Date(EXPIRED_AT) };
    if (now.getTime() >= VALID_END) return { ok: false, reason: "expired", notAfter: new Date(VALID_END) };
    return { ok: true, license: { licenseId: "lic-1", licenseeName: "Acme", notBefore: new Date(T0 - DAY), notAfter: new Date(VALID_END), keyVersion: "v1" } };
  },
};

export class FakeCheckClient implements LicenseCheckClient {
  next: "active" | "revoked" | "unreachable" = "unreachable";
  calls = 0;
  async check() {
    this.calls++;
    return { result: this.next };
  }
}

export function silenceConsole(): () => void {
  const { info, error } = console;
  console.info = () => undefined;
  console.error = () => undefined;
  return () => {
    console.info = info;
    console.error = error;
  };
}
