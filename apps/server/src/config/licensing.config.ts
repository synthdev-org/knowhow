// Config namespace: LICENSING_* only (architecture rule 13). Per
// spec-licensing.md's "Composition root wiring": every build-time constant
// here (public key set, phone-home endpoint/response key, integrity-tag
// secret) must be constructor-injected, never read by an adapter file
// directly — this loader is the ONE place `process.env.LICENSING_*` is
// read, same discipline every other module's config loader in this file
// follows.
//
// "Build-time constant, never customer-configurable" (spec-licensing.md
// Decision 1/2/3/4) is enforced by the self-hosted build variant
// (tools/build-bundle.mjs) replacing each of `process.env.LICENSING_MODE`,
// `process.env.LICENSING_PUBLIC_KEYS`, `process.env.LICENSING_PHONE_HOME_ENDPOINT_URL`,
// `process.env.LICENSING_PHONE_HOME_RESPONSE_PUBLIC_KEY_PEM`, and
// `process.env.LICENSING_STATE_INTEGRITY_SECRET` with a literal string via
// esbuild's `--define` before minifying — so a self-hosted image never even
// contains the code path that would read a customer-supplied override for
// any of them. The reads below (via `process.env.LICENSING_*`) are what
// `--define` targets; they are NOT themselves the guarantee — a bare
// `managed`-mode run of this loader (e.g. local dev, tests, or the managed
// build variant, which does no such substitution) still reads these
// straight from the real runtime environment, which is fine because
// managed mode's operator is us, not a customer. See
// tools/build-bundle.mjs's own header comment for the full mechanism.
// `LICENSING_LICENSE_TOKEN`/`LICENSING_LICENSE_FILE_PATH` are deliberately
// excluded from this substitution — the customer's own issued license token
// is meant to be customer-supplied — as are the plain numeric tuning knobs
// below, which carry no forgery risk.
//
// LICENSING_MODE deliberately has NO field on `LicensingConfig` below (unlike
// every other LICENSING_* value): main.ts's own branch conditions MUST read
// `process.env.LICENSING_MODE` directly, never a value computed by this
// loader and read back off its returned object — esbuild's `--define` can
// only fold a condition it can see is a compile-time constant, and it cannot
// see through a function-call-returned object property to prove that
// (confirmed empirically against a real self-hosted build; see main.ts's own
// comment at its `LICENSING_MODE` branch for the full account). A `mode`
// field here would be dead weight at best and an attractive nuisance at
// worst — inviting exactly the refactor that already broke the self-hosted
// build's dead-code elimination once. The other four values above don't
// have this hazard — they're read once at boot into plain fields on
// `LicensingConfig`, never branched on by esbuild's dead-code elimination,
// so `--define` folding them to a literal string is sufficient on its own.

import { readFileSync } from "node:fs";

import { parseOptionalNumber } from "./parse-number.js";

const DEFAULT_PHONE_HOME_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days (Decision 2)
const DEFAULT_PHONE_HOME_TIMEOUT_MS = 10_000; // Decision 2
const DEFAULT_STATUS_CACHE_TTL_MS = 60_000; // Decision 4 / Ports
const DEFAULT_STALE_ON_ERROR_MS = 3 * 24 * 60 * 60 * 1000; // Decision 4 2026-08-04 amendment: "same order of magnitude as the phone-home interval, i.e. days, not weeks"

export interface LicensingPublicKeyEntry {
  keyVersion: string;
  publicKeyPem: string;
  revoked: boolean;
}

export interface LicensingConfig {
  selfHosted: {
    /** LICENSING_LICENSE_TOKEN, or the contents of LICENSING_LICENSE_FILE_PATH if both are set (file wins, Decision 1). */
    licenseToken: string | undefined;
    /** LICENSING_PUBLIC_KEYS — JSON array of {keyVersion, publicKeyPem, revoked}, the embedded key set (Decision 1). */
    publicKeys: Record<string, { publicKeyPem: string; revoked: boolean }>;
    /** LICENSING_PHONE_HOME_ENDPOINT_URL — the fixed, non-configurable-by-customers vendor endpoint (Decision 2). */
    phoneHomeEndpointUrl: string;
    /** LICENSING_PHONE_HOME_RESPONSE_PUBLIC_KEY_PEM — verifies the signed phone-home response (Decision 2, 2026-08-04 amendment). */
    phoneHomeResponsePublicKeyPem: string;
    phoneHomeIntervalMs: number;
    phoneHomeTimeoutMs: number;
    /** LICENSING_STATE_INTEGRITY_SECRET — HMAC key for the tamper-evidence tag (Decision 3, 2026-08-04 amendment). */
    stateIntegrityTagSecret: string;
  };
  managed: {
    statusCacheTtlMs: number;
    staleOnErrorMs: number;
  };
}

function readLicenseToken(): string | undefined {
  const filePath = process.env.LICENSING_LICENSE_FILE_PATH;
  if (filePath !== undefined && filePath.trim() !== "") {
    // Synchronous, matching every other config loader in this file (main.ts
    // awaits nothing before wiring) — `readFileSync` is acceptable at
    // boot-time config-load, never on a request path.
    return readFileSync(filePath, "utf8").trim();
  }
  const raw = process.env.LICENSING_LICENSE_TOKEN;
  return raw === undefined || raw.trim() === "" ? undefined : raw.trim();
}

function parsePublicKeys(raw: string | undefined): Record<string, { publicKeyPem: string; revoked: boolean }> {
  if (raw === undefined || raw.trim() === "") {
    return {};
  }
  const parsed = JSON.parse(raw) as LicensingPublicKeyEntry[];
  const result: Record<string, { publicKeyPem: string; revoked: boolean }> = {};
  for (const entry of parsed) {
    result[entry.keyVersion] = { publicKeyPem: entry.publicKeyPem, revoked: entry.revoked };
  }
  return result;
}

function numberOrDefault(raw: string | undefined, fallback: number): number {
  const parsed = parseOptionalNumber("LICENSING_*", raw);
  return parsed ?? fallback;
}

export function loadLicensingConfig(): LicensingConfig {
  return {
    selfHosted: {
      licenseToken: readLicenseToken(),
      publicKeys: parsePublicKeys(process.env.LICENSING_PUBLIC_KEYS),
      phoneHomeEndpointUrl: process.env.LICENSING_PHONE_HOME_ENDPOINT_URL ?? "",
      phoneHomeResponsePublicKeyPem: process.env.LICENSING_PHONE_HOME_RESPONSE_PUBLIC_KEY_PEM ?? "",
      phoneHomeIntervalMs: numberOrDefault(process.env.LICENSING_PHONE_HOME_INTERVAL_MS, DEFAULT_PHONE_HOME_INTERVAL_MS),
      phoneHomeTimeoutMs: numberOrDefault(process.env.LICENSING_PHONE_HOME_TIMEOUT_MS, DEFAULT_PHONE_HOME_TIMEOUT_MS),
      stateIntegrityTagSecret: process.env.LICENSING_STATE_INTEGRITY_SECRET ?? "",
    },
    managed: {
      statusCacheTtlMs: numberOrDefault(process.env.LICENSING_STATUS_CACHE_TTL_MS, DEFAULT_STATUS_CACHE_TTL_MS),
      staleOnErrorMs: numberOrDefault(process.env.LICENSING_STATUS_STALE_ON_ERROR_MS, DEFAULT_STALE_ON_ERROR_MS),
    },
  };
}
