// Config namespace: WIKI_* (docs/plans/plan-phase-0.md §D3; architecture
// rule 13 — this loader reads only its own module's env vars, never
// commingled with another module's namespace).
//
// This file does not exist before Phase 6 (plan-phase-6.md "2. Create
// apps/server/src/config/wiki.config.ts... under a WIKI_* namespace ONLY").
// Every numeric default here MATCHES the corresponding shipped default
// `@knowhow/wiki`'s own app-layer classes already fall back to when a config
// value is omitted (`DEFAULT_RECONCILE_WINDOW`, `DEFAULT_MIN_PERSISTENCE`,
// `DEFAULT_JACCARD_MIN`, `DEFAULT_MIN_STABLE_RUNS`, `DEFAULT_MAX_DRIFT_PCT`)
// — this loader's job is only to surface an env-var override path for them,
// never to re-decide the numbers (those live in wiki/app; re-exported here
// for main.ts's single import site, mirroring search.config.ts's own
// "re-exported so main.ts has one import site" convention).
//
// Synthesis model/prompt params are DELIBERATELY absent here: wiki/'s page
// synthesis reuses the SAME `enrichment/` LlmEnricher instance (and hence the
// SAME general `LLM_PROVIDER`/`LLM_*` config) already wired for search/'s
// QueryRewriter/AnswerSynthesizer and reconciliation/'s ConflictJudge arms —
// wiki/ has no `llm-provider/` edge of its own (Key invariant: wiki/ never
// depends on llm-provider/ directly), so there is no separate model/provider
// knob for THIS module to own (rule 13 — a module's config lives under ITS
// OWN namespace; duplicating `LLM_PROVIDER` here would violate that, not
// honor it). This invariant is specific to wiki/, not repo-wide: per
// docs/adr/0008-indexing-scoped-llm-provider.md, indexing/ now has its own
// independent `INDEXING_LLM_PROVIDER` selector (owned by its own
// indexing.config.ts) and its own LlmEnricher instance, because its
// scheduler-driven, degrade-on-failure enrichment calls can safely tolerate a
// slower/queued provider in a way wiki's live, request-bound page synthesis
// cannot. That divergence doesn't change wiki's own rule here — wiki still
// has exactly one legitimate LLM config source, the general `LLM_PROVIDER`.
//
// The render-latency target (`WIKI_RENDER_P95_TARGET_MS`) is
// INFORMATIONAL/CONFIG-ONLY this phase, per plan-phase-6.md's own risk note:
// "design the port so a cache slots in without touching WikiContent — do not
// build the cache itself." No cache implementation reads this value yet;
// it exists so the knob is already wired for whenever that cache lands.

import {
  DEFAULT_ANSWER_RATE_LIMIT_CAPACITY,
  DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND,
  DEFAULT_JACCARD_MIN,
  DEFAULT_MAX_DRIFT_PCT,
  DEFAULT_MIN_PERSISTENCE,
  DEFAULT_MIN_STABLE_RUNS,
  DEFAULT_RATE_LIMIT_CAPACITY,
  DEFAULT_RATE_LIMIT_REFILL_PER_SECOND,
  DEFAULT_RECONCILE_WINDOW,
} from "@knowhow/wiki";

import { parseOptionalNumber } from "./parse-number.js";
import { parseOptionalPort } from "./parse-port.js";

const DEFAULT_ACCESS_LEVEL = "internal";
const DEFAULT_RENDER_P95_TARGET_MS = 3000;

// docs/plans/plan-complete-wiki.md Phase 6 — the Confluence export batch
// job's own config, still under the WIKI_* namespace (architecture rule 13:
// this feature lives entirely inside wiki/, so its config does too — no
// separate CONFLUENCE_EXPORT_* namespace of its own for the enable/interval/
// key/private-network knobs below). `CONFLUENCE_EXPORT_REQUEST_TIMEOUT_MS`
// (the write client's own per-call timeout) is the one exception, named
// WITHOUT the WIKI_ prefix — read here anyway (rather than a second loader)
// since Phase 5's own text names it this way three times and this is the
// composition root's one place to resolve every Confluence-export-related
// env var. `WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY`/`WIKI_CONFLUENCE_EXPORT_
// ALLOW_PRIVATE_NETWORK` were both NAMED by Phase 5's own text
// (domain/confluence-export-ports.ts / confluence-base-url-guard.ts header
// comments) but never actually wired into this loader or main.ts — Phase 5
// built the classes that need them; wiring them is this phase's own job,
// alongside the two new Phase-6 vars (`WIKI_CONFLUENCE_EXPORT_ENABLED`/
// `_INTERVAL_MS`).
//
// `WIKI_CONFLUENCE_EXPORT_ENABLED` default `false` — "Compatibility &
// rollout": "ships behind kill switches, off by default." Deliberately the
// `=== "true"` default-OFF idiom (mirrors `answerSynthesisEnabled` above),
// NOT the `enabledUnlessLiterallyFalse` default-ON family other kill
// switches in this repo use — a brand-new feature that talks to a
// third-party API and writes into a customer's own Confluence space must
// never turn itself on by a typo'd/missing env var.
const DEFAULT_CONFLUENCE_EXPORT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // weekly-scale — see Phase 6's own "no skip-if-unchanged" cost note.
const DEFAULT_CONFLUENCE_EXPORT_REQUEST_TIMEOUT_MS = 10_000; // Phase 5's own default.

/** AES-256 requires a 32-byte key — same `WIKI_CONFLUENCE_EXPORT_ENCRYPTION_
 * KEY_BYTES` constant `WikiConfluenceExportCredentialCipher` itself
 * re-asserts defensively (@knowhow/wiki's own adapters/crypto file). Not
 * imported from there to avoid a needless runtime import just for a
 * constant this loader also wants to fail fast on — same duplication
 * `OIDC_ENCRYPTION_KEY_BYTES`/`SIGNING_ENCRYPTION_KEY_BYTES` already accept
 * in accounts.config.ts/connectors-webhook.config.ts. */
const CONFLUENCE_EXPORT_ENCRYPTION_KEY_BYTES = 32;

/** Required only when `WIKI_CONFLUENCE_EXPORT_ENABLED` is `true` — mirrors
 * accounts.config.ts's own `loadOidcEncryptionKey(ssoEnabled)` conditional-
 * required pattern exactly: an operator who has not opted into this feature
 * must not be forced to also provision an encryption key for it. A
 * malformed (present but wrong-length) key still fails fast regardless of
 * `enabled`, though — always an authoring mistake worth surfacing
 * immediately. */
function loadConfluenceExportEncryptionKey(enabled: boolean): Buffer | undefined {
  const raw = process.env.WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY;
  if (raw === undefined || raw.trim() === "") {
    if (enabled) {
      throw new Error(
        'WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY is required when WIKI_CONFLUENCE_EXPORT_ENABLED is "true" — generate one with `openssl rand -base64 32`',
      );
    }
    return undefined;
  }

  const decoded = Buffer.from(raw, "base64");
  if (decoded.length !== CONFLUENCE_EXPORT_ENCRYPTION_KEY_BYTES) {
    throw new Error(
      `WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY must decode (standard base64) to exactly ${CONFLUENCE_EXPORT_ENCRYPTION_KEY_BYTES} bytes, got ${decoded.length} — generate one with \`openssl rand -base64 32\``,
    );
  }
  return decoded;
}

export interface WikiConfig {
  /** wiki/adapters/http's own dedicated HTTP server port (mirrors MCP_SERVER_PORT). */
  port?: number;
  reconcile: {
    window?: number;
    minPersistence?: number;
    jaccardMin?: number;
  };
  goLive: {
    minStableRuns?: number;
    maxDriftPct?: number;
  };
  rateLimit: {
    capacity?: number;
    refillPerSecond?: number;
  };
  /** `/wiki/api/answer` and `/wiki/ask`'s OWN dedicated rate-limit bucket
   * (docs/plans/plan-complete-wiki.md Phase 3), independent of `rateLimit`
   * above (rate-limiter.ts's `rateLimiterFor`). */
  answerRateLimit: {
    capacity?: number;
    refillPerSecond?: number;
  };
  /** WIKI_ANSWER_SYNTHESIS_ENABLED — boot-time kill switch for the wiki's
   * opt-in "Ask" experience (docs/plans/plan-complete-wiki.md Phase 3).
   * Default `false` ("Compatibility & rollout": "both new features ship
   * behind kill switches, off by default, flipped on deliberately per
   * environment") — same default-OFF `raw === "true"` convention as
   * `SEARCH_INFER_CONTEXT` (search.config.ts), deliberately NOT this file's
   * more common default-ON `enabledUnlessLiterallyFalse` family. Toggling
   * requires a process restart. */
  answerSynthesisEnabled: boolean;
  /** Informational only this phase — see this file's header comment. No
   * cache implementation reads it yet. */
  renderP95TargetMs?: number;
  /** Per-tenant `wiki.tenant_config.access_level` default, applied by an
   * onboarding admin path when a tenant doesn't set one explicitly
   * (spec-wiki.md: `internal` is the v1 default). */
  defaultAccessLevel: string;
  /** docs/plans/plan-complete-wiki.md Phase 6 — the Confluence export batch
   * job's own config (see this file's header comment above for the full
   * namespace/rollout reasoning). */
  confluenceExport: {
    /** WIKI_CONFLUENCE_EXPORT_ENABLED — boot-time kill switch, default
     * `false`. When `false`, main.ts constructs neither `RunConfluenceExport`
     * nor its scheduler, and `wiki-admin-cli.ts`'s `export-confluence`
     * command answers a clear, actionable error rather than crashing on a
     * missing dependency. Toggling requires a process restart. */
    enabled: boolean;
    /** WIKI_CONFLUENCE_EXPORT_INTERVAL_MS — the scheduler's own tick
     * interval. Default weekly-scale, not daily-scale (Phase 6: "Phase 5's
     * 'no skip-if-unchanged' design means every run re-synthesizes every
     * page, an LLM-call-per-page cost a daily cadence would multiply
     * unnecessarily"). */
    intervalMs: number;
    /** WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY, decoded from standard base64
     * — the AES-256-GCM key backing `WikiConfluenceExportCredentialCipher`.
     * `undefined` only when `enabled` is `false` (see
     * `loadConfluenceExportEncryptionKey`'s own doc comment above). */
    encryptionKey?: Buffer;
    /** WIKI_CONFLUENCE_EXPORT_ALLOW_PRIVATE_NETWORK — the write client's
     * SSRF-guard escape hatch for self-hosted enterprise Confluence
     * instances that live on a private network address by design
     * (confluence-base-url-guard.ts's own header comment). Default `false`,
     * matching the strict default everywhere else this guard is used. */
    allowPrivateNetwork: boolean;
    /** CONFLUENCE_EXPORT_REQUEST_TIMEOUT_MS — the write client's own
     * per-call `AbortController` timeout (Phase 5, default 10000ms). See
     * this file's header comment for why this one knob is not WIKI_-
     * prefixed. */
    requestTimeoutMs: number;
  };
}

export function loadWikiConfig(): WikiConfig {
  const confluenceExportEnabled = process.env.WIKI_CONFLUENCE_EXPORT_ENABLED === "true";

  return {
    port: parseOptionalPort("WIKI_HTTP_PORT", process.env.WIKI_HTTP_PORT),
    reconcile: {
      window: parseOptionalNumber("WIKI_RECONCILE_WINDOW", process.env.WIKI_RECONCILE_WINDOW),
      minPersistence: parseOptionalNumber("WIKI_RECONCILE_MIN_PERSISTENCE", process.env.WIKI_RECONCILE_MIN_PERSISTENCE),
      jaccardMin: parseOptionalNumber("WIKI_RECONCILE_JACCARD_MIN", process.env.WIKI_RECONCILE_JACCARD_MIN),
    },
    goLive: {
      minStableRuns: parseOptionalNumber("WIKI_GOLIVE_MIN_STABLE_RUNS", process.env.WIKI_GOLIVE_MIN_STABLE_RUNS),
      maxDriftPct: parseOptionalNumber("WIKI_GOLIVE_MAX_DRIFT_PCT", process.env.WIKI_GOLIVE_MAX_DRIFT_PCT),
    },
    rateLimit: {
      capacity: parseOptionalNumber("WIKI_RATE_LIMIT_CAPACITY", process.env.WIKI_RATE_LIMIT_CAPACITY),
      refillPerSecond: parseOptionalNumber("WIKI_RATE_LIMIT_REFILL_PER_SEC", process.env.WIKI_RATE_LIMIT_REFILL_PER_SEC),
    },
    answerRateLimit: {
      capacity: parseOptionalNumber("WIKI_ANSWER_RATE_LIMIT_CAPACITY", process.env.WIKI_ANSWER_RATE_LIMIT_CAPACITY),
      refillPerSecond: parseOptionalNumber("WIKI_ANSWER_RATE_LIMIT_REFILL_PER_SEC", process.env.WIKI_ANSWER_RATE_LIMIT_REFILL_PER_SEC),
    },
    answerSynthesisEnabled: process.env.WIKI_ANSWER_SYNTHESIS_ENABLED === "true",
    renderP95TargetMs: parseOptionalNumber("WIKI_RENDER_P95_TARGET_MS", process.env.WIKI_RENDER_P95_TARGET_MS),
    defaultAccessLevel: process.env.WIKI_DEFAULT_ACCESS_LEVEL ?? DEFAULT_ACCESS_LEVEL,
    confluenceExport: {
      enabled: confluenceExportEnabled,
      intervalMs: parseOptionalNumber("WIKI_CONFLUENCE_EXPORT_INTERVAL_MS", process.env.WIKI_CONFLUENCE_EXPORT_INTERVAL_MS) ?? DEFAULT_CONFLUENCE_EXPORT_INTERVAL_MS,
      encryptionKey: loadConfluenceExportEncryptionKey(confluenceExportEnabled),
      allowPrivateNetwork: process.env.WIKI_CONFLUENCE_EXPORT_ALLOW_PRIVATE_NETWORK === "true",
      requestTimeoutMs:
        parseOptionalNumber("CONFLUENCE_EXPORT_REQUEST_TIMEOUT_MS", process.env.CONFLUENCE_EXPORT_REQUEST_TIMEOUT_MS) ?? DEFAULT_CONFLUENCE_EXPORT_REQUEST_TIMEOUT_MS,
    },
  };
}

/** Re-exported so main.ts has one import site for both the shipped defaults
 * and this config's fallbacks (mirrors search.config.ts's own convention). */
export {
  DEFAULT_ANSWER_RATE_LIMIT_CAPACITY,
  DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND,
  DEFAULT_JACCARD_MIN,
  DEFAULT_MAX_DRIFT_PCT,
  DEFAULT_MIN_PERSISTENCE,
  DEFAULT_MIN_STABLE_RUNS,
  DEFAULT_RATE_LIMIT_CAPACITY,
  DEFAULT_RATE_LIMIT_REFILL_PER_SECOND,
  DEFAULT_RECONCILE_WINDOW,
  DEFAULT_RENDER_P95_TARGET_MS,
  DEFAULT_CONFLUENCE_EXPORT_INTERVAL_MS,
  DEFAULT_CONFLUENCE_EXPORT_REQUEST_TIMEOUT_MS,
};
