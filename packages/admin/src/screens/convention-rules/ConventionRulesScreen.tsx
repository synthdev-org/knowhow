// Conventions rules approval queue (plan-conventions-sourced-rules.md Phase 4). Admin-only; the API 404s unless CONVENTIONS_RULES_ENABLED.
// The profile list is derived from the rules already loaded: there is no profiles endpoint.
// Bulk approve is offered only for config-derived classes, only with a profile selected and every rule of the status loaded, and never when
// a pending rule of that class trips the injection tripwire (the server also refuses prose classes).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  Alert,
  Button,
  EmptyState,
  EmptyStateDescription,
  EmptyStateTitle,
  Heading,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  ModalPanel,
  Select,
  Skeleton,
  Stack,
  Tabs,
  TabsTrigger,
  Text,
  Toast,
  ToastTitle,
} from "@knowhow/ui";

import {
  ApiHttpError,
  bulkApproveConventionRules,
  decideConventionRule,
  getSession,
  listConventionRules,
  type ApiClientDeps,
  type ConventionRuleDto,
} from "../../api/client";
import { describeApiError } from "../../lib/describe-api-error.js";
import { useModalFocusTrap } from "../../lib/use-modal-focus-trap.js";
import { RuleRow, type RuleAction } from "./RuleRow";
import { firstWords, isConfigClass, sourceClassLabel, STATUS_TABS, type RuleStatus } from "./rule-labels";

const TOAST_DURATION_MS = 5_000;
const PAGE_SIZE = 100;
const CONFIRM_COPY: Partial<Record<RuleAction, string>> = {
  reject: "This rule will not be published and stays suppressed when the profile is regenerated.",
  suspend: "This rule is removed from the published profile and stays suppressed when the profile is regenerated.",
};

export interface ConventionRulesScreenProps {
  apiDeps?: ApiClientDeps;
}

export function ConventionRulesScreen({ apiDeps = {} }: ConventionRulesScreenProps) {
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);
  const [status, setStatus] = useState<RuleStatus>("pending");
  const [profileId, setProfileId] = useState("");
  const [profiles, setProfiles] = useState<string[]>([]);
  const [rules, setRules] = useState<ConventionRuleDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [disabledOnServer, setDisabledOnServer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<{ rule: ConventionRuleDto; action: RuleAction } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // Guards against a slow earlier response overwriting a newer tab/profile selection.
  const requestSeq = useRef(0);

  const load = useCallback(
    async (cursor?: string) => {
      const seq = ++requestSeq.current;
      setLoading(true);
      setError(null);
      if (cursor === undefined) setRules([]);
      try {
        const [session, page] = await Promise.all([
          cursor === undefined ? getSession(apiDeps) : Promise.resolve(null),
          listConventionRules({ status, profileId: profileId || undefined, cursor, limit: PAGE_SIZE }, apiDeps),
        ]);
        if (seq !== requestSeq.current) return;
        if (session) setIsAdmin(session.role === "admin");
        setRules((prev) => (cursor === undefined ? page.rules : [...prev, ...page.rules]));
        setNextCursor(page.nextCursor);
        setProfiles((prev) => [...new Set([...prev, ...page.rules.map((r) => r.profileId)])].sort());
      } catch (cause) {
        if (seq !== requestSeq.current) return;
        if (cause instanceof ApiHttpError && cause.status === 404) setDisabledOnServer(true);
        else if (cause instanceof ApiHttpError && cause.status === 403) setIsAdmin(false);
        else setError(describeApiError(cause));
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    // apiDeps is a test-only seam, stable for the component's lifetime (same justification as every sibling screen).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [status, profileId],
  );
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => { setToast(null); }, TOAST_DURATION_MS);
    return () => { clearTimeout(t); };
  }, [toast]);

  async function decide(rule: ConventionRuleDto, action: RuleAction) {
    setBusy(true);
    setConfirm(null);
    try {
      const result = await decideConventionRule(rule.ruleId, { profileId: rule.profileId, decision: action, expectedStatus: rule.status }, apiDeps);
      setRules((prev) => prev.filter((r) => r.ruleId !== rule.ruleId));
      setToast(result.republish === "deferred" ? "Saved. The profile republishes on its next generation." : "Saved.");
    } catch (cause) {
      if (cause instanceof ApiHttpError && cause.status === 409) {
        await load();
        setToast("Changed by someone else; list refreshed.");
      } else setError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  }

  function onRuleAction(rule: ConventionRuleDto, action: RuleAction) {
    if (CONFIRM_COPY[action]) setConfirm({ rule, action });
    else void decide(rule, action);
  }

  async function bulkApprove(sourceClass: string) {
    setBusy(true);
    try {
      const { approved } = await bulkApproveConventionRules(profileId, sourceClass, apiDeps);
      setToast(`Approved ${approved} ${sourceClassLabel(sourceClass)} rule${approved === 1 ? "" : "s"}.`);
      await load();
    } catch (cause) {
      setError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  }

  const bulkClasses = useMemo(() => {
    if (status !== "pending" || profileId === "" || nextCursor !== null) return [];
    const byClass = new Map<string, ConventionRuleDto[]>();
    for (const r of rules) if (isConfigClass(r.sourceClass)) byClass.set(r.sourceClass, [...(byClass.get(r.sourceClass) ?? []), r]);
    return [...byClass].filter(([, rs]) => !rs.some((r) => r.injectionLike)).map(([c, rs]) => ({ sourceClass: c, count: rs.length }));
  }, [rules, status, profileId, nextCursor]);

  const tabKeys = (event: React.KeyboardEvent, index: number) => {
    const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (delta === 0) return;
    event.preventDefault();
    const next = STATUS_TABS[(index + delta + STATUS_TABS.length) % STATUS_TABS.length];
    setStatus(next.status);
    requestAnimationFrame(() => document.getElementById(`rules-tab-${next.status}`)?.focus());
  };

  return (
    <Stack gap="lg" className="max-w-6xl mx-auto py-lg px-sm" data-touch-targets>
      <Stack gap="2xs">
        <Heading size="xl" as="h1">
          Convention rules
        </Heading>
        <Text tone="muted">Rules quoted from your repositories. Only approved rules are published to agents, word for word.</Text>
      </Stack>

      <div aria-live="polite">
        {toast ? (
          <Toast tone="success" role="status">
            <ToastTitle>{toast}</ToastTitle>
          </Toast>
        ) : null}
      </div>

      {disabledOnServer ? (
        <Alert tone="info" role="status">
          <Text>Convention rules are not enabled on this server. Ask your operator to turn on CONVENTIONS_RULES_ENABLED.</Text>
        </Alert>
      ) : isAdmin === false ? (
        <Alert tone="info" role="status">
          <Text>Only admins can review convention rules.</Text>
        </Alert>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-sm">
            <Tabs role="tablist" aria-label="Rule status">
              {STATUS_TABS.map((t, i) => (
                <TabsTrigger
                  key={t.status}
                  id={`rules-tab-${t.status}`}
                  role="tab"
                  aria-selected={status === t.status}
                  tabIndex={status === t.status ? 0 : -1}
                  active={status === t.status}
                  className="text-foreground!" // the stock muted label fails 4.5:1 on the tab track in the light scheme
                  onClick={() => { setStatus(t.status); }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setStatus(t.status);
                    } else tabKeys(e, i);
                  }}
                >
                  {t.label}
                </TabsTrigger>
              ))}
            </Tabs>
            <label className="flex items-center gap-xs">
              <Text size="sm">Profile</Text>
              <Select value={profileId} onChange={(e) => { setProfileId(e.target.value); }} aria-label="Profile">
                <option value="">All profiles</option>
                {profiles.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </Select>
            </label>
          </div>

          {bulkClasses.length > 0 ? (
            <div className="flex flex-wrap items-center gap-xs">
              <Text size="sm" tone="muted">
                Approve every pending rule from a configuration file:
              </Text>
              {bulkClasses.map(({ sourceClass, count }) => (
                <Button key={sourceClass} type="button" intent="secondary" disabled={busy} onClick={() => { void bulkApprove(sourceClass); }}>
                  Approve all {sourceClassLabel(sourceClass)} ({count})
                </Button>
              ))}
            </div>
          ) : status === "pending" && rules.some((r) => isConfigClass(r.sourceClass)) ? (
            <Text size="sm" tone="muted">
              Bulk approval needs one profile selected and every rule loaded, and is withheld for a class with a flagged rule. Prose rules are always approved one by one.
            </Text>
          ) : null}

          {error ? (
            <Alert tone="danger" role="alert">
              <Stack gap="2xs">
                <Text>{error}</Text>
                <Button type="button" intent="secondary" onClick={() => { void load(); }}>
                  Retry
                </Button>
              </Stack>
            </Alert>
          ) : null}

          {loading && rules.length === 0 ? (
            <Stack gap="xs" aria-label="Loading rules">
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-24 w-full" />
            </Stack>
          ) : null}

          {!loading && !error && rules.length === 0 ? (
            <EmptyState>
              <EmptyStateTitle>{status === "pending" ? "No rules waiting" : `No ${status} rules`}</EmptyStateTitle>
              <EmptyStateDescription>
                {status === "pending" ? "New rules appear here after a profile is generated." : "Nothing to show for this filter."}
              </EmptyStateDescription>
            </EmptyState>
          ) : null}

          <Stack gap="sm" aria-busy={loading || busy || undefined}>
            {rules.map((r) => (
              <RuleRow key={r.ruleId} rule={r} busy={busy} onAction={onRuleAction} />
            ))}
          </Stack>

          {nextCursor !== null ? (
            <div>
              <Button type="button" intent="secondary" disabled={loading} onClick={() => { void load(nextCursor); }}>
                Load more
              </Button>
            </div>
          ) : null}
        </>
      )}

      {confirm ? <ConfirmModal rule={confirm.rule} action={confirm.action} onCancel={() => { setConfirm(null); }} onConfirm={() => { void decide(confirm.rule, confirm.action); }} /> : null}
    </Stack>
  );
}

function ConfirmModal({ rule, action, onCancel, onConfirm }: { rule: ConventionRuleDto; action: RuleAction; onCancel: () => void; onConfirm: () => void }) {
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef, onCancel);
  const verb = action === "reject" ? "Reject" : "Suspend";
  return (
    <Modal>
      <ModalOverlay />
      <ModalPanel role="dialog" aria-modal="true" aria-labelledby="rule-confirm-title">
        <div ref={panelRef}>
          <ModalHeader>
            <Heading size="lg" as="h2" id="rule-confirm-title">
              {verb} this rule?
            </Heading>
          </ModalHeader>
          <ModalBody>
            <Stack gap="sm">
              <Text>{firstWords(rule.text, 12)}</Text>
              <Text tone="muted">{CONFIRM_COPY[action]}</Text>
            </Stack>
          </ModalBody>
          <ModalFooter>
            <Button type="button" intent="secondary" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="button" intent="primary" onClick={onConfirm}>
              {verb}
            </Button>
          </ModalFooter>
        </div>
      </ModalPanel>
    </Modal>
  );
}
