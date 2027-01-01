// Plain DTOs and interfaces only: no logic, no dependency on any other package, no licence fields.
// The host emits one event per audited request and hands it to the plugin; the plugin owns storage, export and delivery.
// Every port method resolves and never throws; the host wraps each call with a time budget and counts the outcome, so a
// throw or a hang changes no response. Additive on SsoPlugin: no SSO_PLUGIN_API_VERSION bump.

export type AuditOutcome = "success" | "denied" | "failed";

/** What the host emits. Plain JSON, no request or response body, no query string, no headers, no free text. */
export interface AuditEvent {
  schemaVersion: 1;
  /** Host-generated UUID; the idempotency key. */
  eventId: string;
  /** ISO 8601 UTC. */
  occurredAt: string;
  tenantId: string;
  /** `system` is for events the plugin writes itself; the host only emits `admin` and `member`. */
  actor: { userId: string; role: "admin" | "member" | "system" };
  /**
   * A normalised route (`POST /api/accounts/api-keys/:id`) or one of the explicit names the host emits: `auth.login`, `auth.sso_login`, `auth.logout`,
   * `audit.export`, `integrations.github_app.manifest_callback`, `integrations.github_app.setup_callback`.
   */
  action: string;
  outcome: AuditOutcome;
  /** HTTP status, 0 when no response was sent (the client went away first). */
  status: number;
  /** UUID path segments only, at most 4. */
  targetIds: string[];
  clientIp?: string;
  /** Closed numeric counters only; at most 4 keys. Never strings. */
  detail?: Record<string, number>;
}

/** An event as returned by `list`: the emitted event plus the server-side storage time. Like `occurredAt` it must be a full ISO 8601 UTC instant of the form `YYYY-MM-DDTHH:MM:SS[.fff]Z` (at most three fraction digits, `Z` not an offset), or the host refuses the page. */
export interface StoredAuditEvent extends AuditEvent {
  recordedAt: string;
}

export interface AuditUnavailable {
  ok: false;
  reason: "unavailable";
}

/** The write side: the host calls it after the audited action completed. At most 100 events per call. */
export interface AuditSinkPort {
  record(input: { tenantId: string; events: AuditEvent[] }): Promise<{ ok: true } | AuditUnavailable>;
}

export interface AuditSiemConfigView {
  url: string;
  enabled: boolean;
  hasSecret: boolean;
  hasBearerToken: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PutAuditSiemInput {
  tenantId: string;
  url: string;
  hmacSecret: string;
  bearerToken?: string;
  enabled: boolean;
}

export type AuditSiemTestReason = "not_configured" | "ssrf_blocked" | "timeout" | "rejected" | "unreachable" | "unavailable";

export interface AuditStatus {
  backlog: number;
  lastDeliveredAt?: string;
  parkedRanges: number;
  /** A short closed code, never a URL or a message. */
  lastError?: string;
}

/** The management side. CASL and rate limits are already applied by the host; the tenant always comes from the session. */
export interface AuditAdminPort {
  list(input: { tenantId: string; cursor?: string; limit: number; from?: string; to?: string }): Promise<
    { ok: true; events: StoredAuditEvent[]; nextCursor?: string } | { ok: false; reason: "invalid_cursor" | "unavailable" }
  >;
  getSiem(tenantId: string): Promise<{ ok: true; config: AuditSiemConfigView | null } | AuditUnavailable>;
  /** Full replace. */
  putSiem(input: PutAuditSiemInput): Promise<{ ok: true; config: AuditSiemConfigView } | { ok: false; reason: "invalid" | "unavailable" }>;
  deleteSiem(tenantId: string): Promise<{ ok: true } | { ok: false; reason: "not_found" | "unavailable" }>;
  testSiem(tenantId: string): Promise<{ ok: true; status?: number } | { ok: false; reason: AuditSiemTestReason; status?: number }>;
  getRetention(tenantId: string): Promise<{ ok: true; days: number | null; isDefault: boolean } | AuditUnavailable>;
  /** `days: null` keeps events forever. Full replace. */
  putRetention(input: { tenantId: string; days: number | null }): Promise<{ ok: true; days: number | null } | { ok: false; reason: "invalid" | "unavailable" }>;
  status(tenantId: string): Promise<{ ok: true; status: AuditStatus } | AuditUnavailable>;
}

/** Optional facet of the plugin: absent means the host records nothing and the audit routes answer 404 `audit_unavailable`. */
export interface AuditPlugin {
  sink: AuditSinkPort;
  admin: AuditAdminPort;
  /** Host-driven periodic work, called with no arguments about every 15 s. Never overlapping: the host starts the next call only after this one has settled. A call still running after 25 s is counted and logged as a timeout; later intervals are skipped until it settles. A call that is still unsettled after a hard ceiling of ten times that (250 s) is given up on: the host counts it as reclaimed and starts the next one, but cannot cancel it, so keep tick work safe to repeat and keep each call short. */
  tick(): Promise<void>;
}
