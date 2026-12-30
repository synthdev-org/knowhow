// The `confluence` source type (Phase 8C): one space or one page subtree, read with a pasted API token. The token goes to
// an ADMIN-CHOSEN host, so that host is the exfiltration vector: baseUrl is normalised, https-only and checked by the
// injected `isAllowedHost` (net-guards; projects depends only on tenancy for the rule, so the guard is injected), and a
// blank token on update keeps the sealed one only while the normalised baseUrl and email are unchanged (R3). The container
// key (space key or page id) is immutable. Error text never echoes the token or says why a host was refused (no oracle).

import { ValidationError } from "../domain/errors.js";
import type { SourceProbe, SourceTypeDescriptor, SourceValidationContext, ValidatedSourceConfig } from "../domain/ports.js";

export interface ConfluenceSourceDescriptorDeps {
  readonly probe: SourceProbe;
  /** `isAllowedHostInProduction` with the operator's private-network flag, bound at the root. Fails closed on its own errors. */
  readonly isAllowedHost: (url: URL) => Promise<boolean>;
}

/** Personal spaces (`~user`) are rejected: v1 indexes shared spaces only (open question 10). */
const SPACE_KEY = /^[A-Za-z0-9]{1,255}$/;
const PAGE_ID = /^[0-9]{1,19}$/;
const EMAIL = /^[^\s@]{1,128}@[^\s@]{1,128}$/;
const MAX_URL = 300;
const UNREACHABLE_TEXT = "could not be checked: make sure the address is reachable from this server, then try again";
const MAX_TOKEN = 1000;
const MODES: ReadonlySet<unknown> = new Set(["space", "page_subtree"]);
const KEYS: ReadonlySet<string> = new Set(["baseUrl", "email", "mode", "spaceKey", "rootPageId", "token"]);

/**
 * `https://Host:443/wiki/` -> `https://host/wiki`: lower-case host, default port dropped, no trailing slash. Throws on
 * anything else a token must not be sent to (non-https, userinfo, query, fragment, over-long, unparseable).
 */
export function normalizeConfluenceBaseUrl(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_URL) throw new Error("baseUrl");
  const url = new URL(value.trim());
  const carriesExtras = [url.username, url.password, url.search, url.hash].some((part) => part !== "") || /[?#]/.test(value);
  if (url.protocol !== "https:" || carriesExtras) throw new Error("baseUrl");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function resolveMode(config: Readonly<Record<string, unknown>>, previous: Readonly<Record<string, unknown>> | undefined): string {
  const mode = config.mode ?? previous?.mode ?? "space";
  if (!MODES.has(mode)) throw new ValidationError("mode", "must be space or page_subtree");
  if (previous?.mode !== undefined && mode !== previous.mode) throw new ValidationError("mode", "cannot be changed: add a new source instead");
  return mode as string;
}

function resolveBaseUrl(config: Readonly<Record<string, unknown>>, previous: Readonly<Record<string, unknown>> | undefined): string {
  try {
    return normalizeConfluenceBaseUrl(config.baseUrl ?? previous?.baseUrl);
  } catch {
    throw new ValidationError("baseUrl", "must be an https URL such as https://example.atlassian.net/wiki, with no credentials, query or fragment");
  }
}

function resolveEmail(config: Readonly<Record<string, unknown>>, previous: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const rawEmail = config.email ?? previous?.email;
  if (rawEmail === undefined || rawEmail === "") return undefined;
  if (typeof rawEmail !== "string" || !EMAIL.test(rawEmail)) throw new ValidationError("email", "must be an email address");
  return rawEmail;
}

/** Keep the sealed token only while the host and account it was checked against are unchanged (R3). */
function assertSealedTokenReusable(context: SourceValidationContext, baseUrl: string, email: string | undefined): void {
  if (context.currentKey === undefined) throw new ValidationError("token", "is required", "credential_required");
  const previous = context.currentConfig;
  if (previous?.baseUrl !== baseUrl || (previous.email ?? undefined) !== email) {
    throw new ValidationError("token", "must be entered again when the address or email changes", "credential_required");
  }
}

export class ConfluenceSourceDescriptor implements SourceTypeDescriptor {
  readonly source = "confluence";

  constructor(private readonly deps: ConfluenceSourceDescriptorDeps) {}

  async validate(config: Readonly<Record<string, unknown>>, context: SourceValidationContext): Promise<ValidatedSourceConfig> {
    for (const key of Object.keys(config)) {
      if (!KEYS.has(key)) throw new ValidationError(key, "is not a supported setting");
    }
    const previous = context.currentConfig;
    const mode = resolveMode(config, previous);
    const containerKey = this.resolveContainerKey(config, context, mode);
    const baseUrl = resolveBaseUrl(config, previous);
    const email = resolveEmail(config, previous);
    const out = {
      containerKey,
      config: {
        baseUrl,
        mode,
        ...(mode === "space" ? { spaceKey: containerKey } : { rootPageId: containerKey }),
        ...(email !== undefined ? { email } : {}),
      },
    };

    const token = config.token;
    if (token === undefined || token === "") {
      assertSealedTokenReusable(context, baseUrl, email);
      return out;
    }
    return this.checkToken(token, out, { context, baseUrl, email, mode, containerKey });
  }

  private async checkToken(
    token: unknown,
    out: { containerKey: string; config: Record<string, unknown> },
    t: { context: SourceValidationContext; baseUrl: string; email: string | undefined; mode: string; containerKey: string },
  ): Promise<ValidatedSourceConfig> {
    const { baseUrl, email, mode, containerKey } = t;
    if (typeof token !== "string" || token.length > MAX_TOKEN || /\s/.test(token)) {
      throw new ValidationError("token", "is not a valid API token", "invalid_credential");
    }
    if (!(await this.deps.isAllowedHost(new URL(baseUrl)).catch(() => false))) {
      // Identical to the unreachable outcome below on purpose: "blocked" vs "down" would tell an admin which internal names resolve.
      throw new ValidationError("token", UNREACHABLE_TEXT, "target_unreachable");
    }
    const outcome = await this.deps.probe.probe({
      tenantId: t.context.tenantId,
      source: "confluence",
      target: { baseUrl, ...(email !== undefined ? { email } : {}), mode, containerKey },
      token,
    });
    if (outcome === "refused") throw new ValidationError("token", "was refused, or cannot read this space or page", "credential_refused");
    if (outcome === "unreachable") throw new ValidationError("token", UNREACHABLE_TEXT, "target_unreachable");
    return { ...out, secret: { kind: "confluence_api_token", value: token } };
  }

  private resolveContainerKey(config: Readonly<Record<string, unknown>>, context: SourceValidationContext, mode: string): string {
    const containerKey = this.containerKey(config, context.currentConfig, mode);
    const field = mode === "space" ? "spaceKey" : "rootPageId";
    if (context.currentKey !== undefined && containerKey !== context.currentKey) {
      throw new ValidationError(field, "cannot be changed: add a new source instead");
    }
    if (context.currentKey === undefined && [...context.takenKeys].some((k) => k.toUpperCase() === containerKey)) {
      throw new ValidationError(field, "is already used by another source", "duplicate");
    }
    return containerKey;
  }

  private containerKey(config: Readonly<Record<string, unknown>>, previous: Readonly<Record<string, unknown>> | undefined, mode: string): string {
    if (mode === "space") {
      const key = config.spaceKey ?? previous?.spaceKey;
      if (typeof key !== "string" || !SPACE_KEY.test(key)) throw new ValidationError("spaceKey", "must be a Confluence space key such as ENG (letters and digits)");
      return key.toUpperCase();
    }
    const id = config.rootPageId ?? previous?.rootPageId;
    if (typeof id !== "string" || !PAGE_ID.test(id)) throw new ValidationError("rootPageId", "must be a numeric Confluence page id");
    return id;
  }
}
