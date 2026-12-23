// The minimal routing switch (docs/plans/plan-management-plane.md WP7):
// no router library, just `location.pathname` under `/admin`. Originally
// only the three Stage-A routes existed, with license/webhook nav entries
// deliberately absent (not just disabled) per the WP7 scope note; `/license`
// was added in plan-deliver-licensing.md Phase 4 now that the license
// status screen itself is being built.
//
// docs/specs/spec-connector-health.md Decision 4 /
// plan-deliver-connector-health.md WP1: every route below is now wrapped
// in `AppShell`, the persistent nav/dashboard shell — the "no nav pattern
// here to extend" premise the original version of this comment stated no
// longer holds. `/admin` (the new post-login landing page, Decision 4)
// now renders the real `DashboardScreen` (WP4 — Decision 5's pull-count/
// webhook-count breakdown, computed client-side over WP2/WP3's own reads,
// no separate read path). `/admin/connectors` (WP2/WP3) renders the real
// `ConnectorsScreen` — WP2 built its "Data sources" section; WP3 extends
// the same screen/panel with "Webhook connectors". Both stub call sites for
// `ComingSoonPlaceholder` are now gone, so that component was removed with
// this change (its own header comment said as much).
//
// `/admin/join` (plan-first-run.md Phase 3) is the public screen behind a shared
// invite link; like `/admin/login`, `AppShell` gives it no nav and no session lookup.
//
// Login (WP8), Members (WP9a), API keys (WP9b), License (licensing
// Phase 4), and Conflicts (reconciliation) are all real screens, unchanged
// by this wrapping (Decision 4: "only wrapped").
//
// `/admin/sso` (plan-sso-delivery.md Phase 3, spec-sso.md UX "Admin settings")
// renders the real `SsoSettingsScreen` — the tenant's OIDC configuration
// form, "Test connection" save, and (inert until Phase 4) "Require SSO"
// switch — following the exact same Screen/Panel split and nav-registration
// pattern as `/admin/connectors`/`/admin/conflicts` above.
//
// `/admin/wiki-export` (plan-complete-wiki.md Phase 4) renders the real
// `WikiExportSettingsScreen` — the tenant's Confluence export destination
// config (baseUrl/spaceKey/rootPageId, write-only apiToken, status toggle),
// following the exact same Screen/Panel split and nav-registration pattern
// as `/admin/sso` above (that screen's own header comment names
// `SsoSettingsScreen`/`SsoSettingsPanel` as its closest UI precedent).
//
// `/admin/oauth-clients` (docs/plans/plan-oidc-machine-credentials.md
// Phase 4) renders the real `OAuthClientsScreen` — admin-only registration/
// listing/revocation of OIDC machine-credential clients, structurally
// mirroring `/admin/api-keys` (that screen's own header comment names
// `ApiKeysScreen` as its closest UI precedent). Its nav entry is admin-only,
// gated inside `AppShell` (see that file's `NAV_GROUPS`); server-side CASL
// enforcement of the routes it calls is unchanged (Phase 3).
//
// `/admin/indexing` (docs/plans/plan-improve-code-indexing.md Phase 4)
// renders the real `EnrichmentSettingsScreen` — the tenant's `source =
// "code"` enrichment-layer (propositions/GraphRAG) overrides, following the
// exact same Screen/Panel split and nav-registration pattern as
// `/admin/sso`/`/admin/wiki-export` above (that screen's own header comment
// names `SsoSettingsScreen`/`SsoSettingsPanel` as its closest UI precedent).
// No `role: "admin"` nav filter, per that plan's Assumptions — visible to
// both roles, same as SSO/Confluence export.
import { Heading } from "@knowhow/ui";

import { AppShell } from "./shell/AppShell";
import { AgentKeysScreen } from "./screens/agent-keys/AgentKeysScreen";
import { ApiKeysScreen } from "./screens/api-keys/ApiKeysScreen";
import { ConflictsScreen } from "./screens/conflicts/ConflictsScreen";
import { ConfluencePagesScreen } from "./screens/confluence-pages/ConfluencePagesScreen";
import { ConnectorsScreen } from "./screens/connectors/ConnectorsScreen";
import { DashboardScreen } from "./screens/dashboard/DashboardScreen";
import { IndexingPolicyScreen } from "./screens/indexing-policy/IndexingPolicyScreen";
import { EnrichmentSettingsScreen } from "./screens/enrichment/EnrichmentSettingsScreen";
import { LlmUsageScreen } from "./screens/llm-usage/LlmUsageScreen";
import { JoinScreen } from "./screens/join/JoinScreen";
import { LoginScreen } from "./screens/login/LoginScreen";
import { MembersScreen } from "./screens/members/MembersScreen";
import { ConventionRulesScreen } from "./screens/convention-rules/ConventionRulesScreen";
import { ProjectsScreen } from "./screens/projects/ProjectsScreen";
import { OAuthClientsScreen } from "./screens/oauth-clients/OAuthClientsScreen";
import { SetupWizardScreen } from "./screens/setup/SetupWizardScreen";
import { SsoSettingsScreen } from "./screens/sso/SsoSettingsScreen";
import { WikiExportSettingsScreen } from "./screens/wiki-export/WikiExportSettingsScreen";

const KNOWN_ROUTES = [
  "/admin",
  "/admin/login",
  "/admin/join",
  "/admin/members",
  "/admin/api-keys",
  "/admin/agent-keys",
  "/admin/conflicts",
  "/admin/connectors",
  "/admin/projects",
  "/admin/convention-rules",
  "/admin/confluence-pages",
  "/admin/sso",
  "/admin/setup",
  "/admin/wiki-export",
  "/admin/oauth-clients",
  "/admin/llm-usage",
  "/admin/indexing",
  "/admin/indexing-policy",
] as const;
type KnownRoute = (typeof KNOWN_ROUTES)[number];

function isKnownRoute(pathname: string): pathname is KnownRoute {
  return (KNOWN_ROUTES as readonly string[]).includes(pathname);
}

function NotFoundPlaceholder() {
  return <Heading size="lg">Not found</Heading>;
}

export interface AppProps {
  /** Injectable for tests — defaults to the real browser location. */
  pathname?: string;
}

export function App({ pathname = window.location.pathname }: AppProps) {
  const route = isKnownRoute(pathname) ? pathname : undefined;
  return (
    <AppShell pathname={pathname}>
      {(() => {
        switch (route) {
          case "/admin":
            return <DashboardScreen />;
          case "/admin/login":
            return <LoginScreen />;
          case "/admin/join":
            return <JoinScreen />;
          case "/admin/members":
            return <MembersScreen />;
          case "/admin/api-keys":
            return <ApiKeysScreen />;
          case "/admin/agent-keys":
            return <AgentKeysScreen />;
          case "/admin/conflicts":
            return <ConflictsScreen />;
          case "/admin/connectors":
            return <ConnectorsScreen />;
          case "/admin/projects":
            return <ProjectsScreen />;
          case "/admin/convention-rules":
            return <ConventionRulesScreen />;
          case "/admin/confluence-pages":
            return <ConfluencePagesScreen />;
          case "/admin/setup":
            return <SetupWizardScreen />;
          case "/admin/sso":
            return <SsoSettingsScreen />;
          case "/admin/wiki-export":
            return <WikiExportSettingsScreen />;
          case "/admin/oauth-clients":
            return <OAuthClientsScreen />;
          case "/admin/llm-usage":
            return <LlmUsageScreen />;
          case "/admin/indexing":
            return <EnrichmentSettingsScreen />;
          case "/admin/indexing-policy":
            return <IndexingPolicyScreen />;
          default:
            return <NotFoundPlaceholder />;
        }
      })()}
    </AppShell>
  );
}
