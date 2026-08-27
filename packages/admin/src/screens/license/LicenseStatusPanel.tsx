// The presentational half of the license screen split
// (docs/plans/plan-deliver-licensing.md §8.6: "a data-fetching piece ... and
// a presentation piece (renders each of valid/warning/disabled plus
// loading/error via existing ds-* components)"). This component owns every
// render decision for the screen — loading, error+retry, valid, warning,
// disabled — from plain props alone. It knows nothing about `fetch`,
// `apiDeps`, `ApiHttpError`/`ApiNetworkError`, or `GET /license` — that's
// entirely `LicenseScreen`'s job (sibling file), which delegates rendering
// here in full.
import { Alert, Badge, Button, Heading, Skeleton, Stack, Text } from "@knowhow/ui";

import type { LicenseStatusResponse, NotValidReasonDto } from "../../api/client";
import { formatDate } from "../../lib/format-date.js";

/** Self-hosted reasons point at installing/renewing a license token;
 * managed-mode reasons point at billing/account management — per
 * spec-licensing.md's UX requirements. `revoked` isn't bucketed by the
 * spec's own two example lists; treated as a self-hosted/token concern
 * since revocation is a property of the token, not the subscription. */
const REASON_COPY: Record<NotValidReasonDto, { title: string; remediation: string }> = {
  not_installed: {
    title: "No license installed",
    remediation: "Install a license token to continue. Contact your vendor to obtain one.",
  },
  invalid_signature: {
    title: "License token invalid",
    remediation: "The installed license token failed verification. Contact your vendor to reissue it.",
  },
  expired: {
    title: "License token expired",
    remediation: "Contact your vendor to renew your license.",
  },
  revoked: {
    title: "License token revoked",
    remediation: "Contact your vendor about the status of your license.",
  },
  subscription_lapsed: {
    title: "Subscription lapsed",
    remediation: "Update your billing details to restore access.",
  },
  suspended: {
    title: "Account suspended",
    remediation: "Update your billing details, or contact your account manager.",
  },
  trial_expired: {
    title: "Trial period ended",
    remediation: "Update your billing details to continue.",
  },
  data_integrity_error: {
    title: "License record unreadable",
    remediation: "This looks like a data issue on our end, not something you can fix — please contact support.",
  },
};


export interface LicenseStatusPanelProps {
  /** True while the initial (or a retried) fetch is in flight. */
  loading: boolean;
  /** A user-facing message describing the last failed fetch, or `null` if
   * the most recent attempt hasn't failed. */
  error: string | null;
  /** The last successfully fetched status, or `null` before the first
   * success. */
  status: LicenseStatusResponse | null;
  /** Re-issues the same fetch the "Retry" button triggers. */
  onRetry: () => void;
}

/** Renders the full `/admin/license` screen body — heading plus exactly one
 * of loading/error/valid/warning/disabled — from props alone. Loading/error
 * follow the exact pattern MembersScreen/ApiKeysScreen already established
 * (`ds-skeleton` while in flight, `ds-alert tone="danger"` + an explicit
 * "Retry" button on failure — no silent failure, no auto-retry of the
 * failed request itself). */
export function LicenseStatusPanel({ loading, error, status, onRetry }: LicenseStatusPanelProps) {
  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        License
      </Heading>

      {loading ? (
        <Stack gap="xs" aria-label="Loading license status">
          <Skeleton className="h-6 w-64" />
          <Skeleton className="h-6 w-48" />
        </Stack>
      ) : null}

      {error ? (
        <Alert tone="danger" role="alert">
          <Stack gap="2xs">
            <Text>{error}</Text>
            <Button intent="secondary" onClick={onRetry}>
              Retry
            </Button>
          </Stack>
        </Alert>
      ) : null}

      {!loading && !error && status ? <LicenseStatusDetails status={status} /> : null}
    </Stack>
  );
}

interface LicenseStatusDetailsProps {
  status: LicenseStatusResponse;
}

function LicenseStatusDetails({ status }: LicenseStatusDetailsProps) {
  if (status.state === "valid") {
    // No existing precedent in this codebase for a positive/success status
    // display outside a table cell's `Badge tone="success"` (see Members/
    // API keys' "active" rows) — reused here as the closest established
    // convention. Flagged as a judgment call in the final report.
    return (
      <Stack gap="xs" align="start">
        <Badge tone="success">Valid</Badge>
        <Text tone="muted">Your license is active. All features are available.</Text>
      </Stack>
    );
  }

  const reason = status.reason;
  const copy = reason ? REASON_COPY[reason] : undefined;

  if (status.state === "warning") {
    return (
      <Alert tone="warning" role="alert">
        <Stack gap="2xs">
          <Heading size="lg" as="h2">
            License warning{copy ? `: ${copy.title}` : ""}
          </Heading>
          {status.disablesAt ? (
            <Text>
              Access will be disabled on {formatDate(status.disablesAt)} unless this is resolved.
            </Text>
          ) : null}
          {copy ? <Text>{copy.remediation}</Text> : null}
        </Stack>
      </Alert>
    );
  }

  // state === "disabled"
  return (
    <Alert tone="danger" role="alert">
      <Stack gap="2xs">
        <Heading size="lg" as="h2">
          License disabled{copy ? `: ${copy.title}` : ""}
        </Heading>
        <Text>Search and other query-time functionality are currently blocked.</Text>
        {copy ? <Text>{copy.remediation}</Text> : null}
      </Stack>
    </Alert>
  );
}
