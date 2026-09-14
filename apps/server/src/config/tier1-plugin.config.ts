// Config namespace: TIER1_PLUGIN_* only (architecture rule 13 — this loader
// reads only its own module's env vars, mirroring reconciliation.config.ts's
// own convention). Per docs/adr/0009-tier1-plugin-loading-mechanism.md
// ("Registry and credential handling"), `TIER1_PLUGIN_ENABLED` is the ONE
// runtime member of the whole `TIER1_PLUGIN_*` namespace `apps/server` ever
// reads, at boot — every other kill switch in this repo
// (`TOON_ENCODING_ENABLED`, `SEARCH_INFER_CONTEXT`,
// `INDEXING_RECURRING_WINDOWS`) follows the same "default on, disabled only
// by the literal string 'false'" convention `enabledUnlessLiterallyFalse`
// already encodes.
//
// `TIER1_PLUGIN_REGISTRY_TOKEN` and `TIER1_PLUGIN_OIDC_ENCRYPTION_KEY` are
// DELIBERATELY never read by this loader (or by any other code in this
// public repo's own config surface):
//   - `TIER1_PLUGIN_REGISTRY_TOKEN` is consumed exclusively by the
//     vendor-internal build pipeline that produces the `-enterprise` image
//     variants (Doppler-injected to that pipeline only, BuildKit `--secret`
//     mount at the `npm install` build step) — a deployed container, self-
//     hosted or managed, never holds this credential (ADR 0009 Requirement
//     PL3). Reading it here would put it in this repo's own config surface,
//     exactly what PL3 rules out.
//   - `TIER1_PLUGIN_OIDC_ENCRYPTION_KEY` is passed straight through, read
//     directly off `process.env` at the one composition-root call site that
//     constructs the real `SsoProvider` (main.ts's Gate 1/Gate 2 wiring,
//     inside `wireAccountsHttpTransport`) — never through this loader, and
//     never logged. It belongs to whatever constructs the real `SsoProvider`
//     (today, `@knowhow/enterprise`'s own factory), not to this loader's
//     `Tier1PluginConfig` shape.
import { enabledUnlessLiterallyFalse } from "./parse-boolean.js";

export interface Tier1PluginConfig {
  /** TIER1_PLUGIN_ENABLED (default `true`) — ADR 0009's operator-facing
   * incident-response lever: forces the `NoOpSsoProvider` fail-closed
   * default regardless of image variant or license state, checked BEFORE
   * Gate 1's `import("@knowhow/enterprise")` is even attempted (PL11). Same
   * `enabledUnlessLiterallyFalse` semantics as every other kill switch in
   * this repo — only the literal string `"false"` disables. */
  readonly enabled: boolean;
}

export function loadTier1PluginConfig(): Tier1PluginConfig {
  return {
    enabled: enabledUnlessLiterallyFalse(process.env.TIER1_PLUGIN_ENABLED),
  };
}
