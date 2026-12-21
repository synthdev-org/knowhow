// The first-run wizard (plan-first-run.md Phase 4, Q5/Q6/Q8): one step, "Secure sign-in".
// It reuses the SSO form and its "Test connection" save (`useSsoSettings` + `SsoSettingsPanel`);
// a successful save and "Skip for now" both end at `/admin`. It never sets enforcement (Q8),
// so the admin's password keeps working.
import { Alert, Button, Heading, Stack, Text } from "@knowhow/ui";

import type { ApiClientDeps } from "../../api/client";
import { SsoSettingsPanel } from "../sso/SsoSettingsPanel";
import { useSsoSettings } from "../sso/useSsoSettings";

const DONE_ROUTE = "/admin";
const TITLE = "Secure sign-in";

export interface SetupWizardScreenProps {
  apiDeps?: ApiClientDeps;
}

export function SetupWizardScreen({ apiDeps = {} }: SetupWizardScreenProps) {
  const go = apiDeps.navigate ?? ((path: string) => { window.location.href = path; });
  const sso = useSsoSettings(apiDeps, () => go(DONE_ROUTE));

  const skip = (
    <Stack gap="xs" align="start">
      <Text size="sm" tone="muted">
        Your password keeps working either way. You can set this up later under Single Sign-On.
      </Text>
      <Button type="button" intent="secondary" onClick={() => go(DONE_ROUTE)}>
        Skip for now
      </Button>
    </Stack>
  );

  if (sso.ssoOff) {
    return (
      <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm" data-touch-targets>
        <Heading size="xl" as="h1">{TITLE}</Heading>
        <Alert tone="neutral" role="status">
          <Text>
            Single sign-on is switched off on this server. To use it, the person who runs the server sets{" "}
            <code>ACCOUNTS_OIDC_ENCRYPTION_KEY</code> and <code>ACCOUNTS_OIDC_REDIRECT_BASE_URL</code>, then restarts it. The steps are in the
            guide <code>docs/tenant-guides/sso.md</code>.
          </Text>
        </Alert>
        {skip}
      </Stack>
    );
  }

  if (!sso.loading && !sso.loadError && !sso.isAdmin) {
    return (
      <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
        <Heading size="xl" as="h1">{TITLE}</Heading>
        <Alert tone="danger" role="alert">
          <Text>Only an admin can set up sign-in.</Text>
        </Alert>
        <a href={DONE_ROUTE}>Go to the dashboard</a>
      </Stack>
    );
  }

  return (
    <SsoSettingsPanel
      title={TITLE}
      hideEnforcement
      loading={sso.loading}
      error={sso.loadError}
      onRetry={sso.reload}
      oidcConfig={sso.oidcConfig}
      redirectUri={sso.redirectUri}
      isAdmin={sso.isAdmin}
      saving={sso.saving}
      saveError={sso.saveError}
      onSave={sso.save}
      toast={sso.toast}
    >
      {sso.loading || sso.loadError ? null : skip}
    </SsoSettingsPanel>
  );
}
