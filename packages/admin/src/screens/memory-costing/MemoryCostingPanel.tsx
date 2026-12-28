// Presentational half of the memory costing screen (see MemoryCostingScreen.tsx). One form: the admin edits fields, Save sends
// only the changed ones (partial PUT). Members see everything but every control is disabled (the server's CASL gate is the real
// boundary). The spend readout is read-only and comes from llm-usage; a NULL cost renders as "unpriced", never a guessed price.
import { useEffect, useState } from "react";

import {
  Alert,
  Badge,
  Button,
  Field,
  FieldHint,
  FieldLabel,
  Heading,
  Input,
  Progress,
  ProgressFill,
  Row,
  Select,
  Skeleton,
  Stack,
  Stat,
  StatLabel,
  StatValue,
  Switch,
  SwitchThumb,
  Text,
  Toast,
  ToastTitle,
} from "@knowhow/ui";

import type { MemoryCostingDto, MemoryCostingSpendResponse, UpdateMemoryCostingRequest } from "../../api/client";
import { MICRO, microToUsd, usdToMicro } from "./usd";

export interface MemoryCostingPanelProps {
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  config: MemoryCostingDto | null;
  spend: MemoryCostingSpendResponse["spend"] | null;
  isAdmin: boolean;
  saving: boolean;
  saveError: string | null;
  onSave: (patch: UpdateMemoryCostingRequest) => void;
  toast: string | null;
}

type Tier = "general" | "indexing";

interface Draft {
  observationsEnabled: boolean;
  limitUsd: string;
  period: "daily" | "monthly";
  perRunTokenCap: string;
  modelTier: Tier;
  groupingModelTier: Tier | "";
  beliefModelTier: Tier | "";
  clusterSizeCap: string;
  minIntervalMinutes: string;
  defaultTtlDays: string;
  llmConcurrency: string;
  alertPct: string;
}

const str = (n: number | null): string => (n === null ? "" : String(n));

function toDraft(c: MemoryCostingDto): Draft {
  return {
    observationsEnabled: c.observationsEnabled,
    limitUsd: c.spendLimitMicroUsd === null ? "" : microToUsd(c.spendLimitMicroUsd),
    period: c.period,
    perRunTokenCap: str(c.perRunTokenCap),
    modelTier: c.modelTier,
    groupingModelTier: c.groupingModelTier ?? "",
    beliefModelTier: c.beliefModelTier ?? "",
    clusterSizeCap: String(c.clusterSizeCap),
    minIntervalMinutes: String(c.minIntervalMinutes),
    defaultTtlDays: str(c.defaultTtlDays),
    llmConcurrency: String(c.llmConcurrency),
    alertPct: str(c.alertPct),
  };
}

/** Only the fields whose draft differs from the saved config; empty = null for nullable fields. Bounds are the server's call (400). */
function buildPatch(c: MemoryCostingDto, d: Draft): UpdateMemoryCostingRequest {
  const base = toDraft(c);
  const patch: UpdateMemoryCostingRequest = {};
  const nullableNum = (s: string): number | null => (s.trim() === "" ? null : Number(s));
  if (d.observationsEnabled !== base.observationsEnabled) patch.observationsEnabled = d.observationsEnabled;
  if (d.limitUsd !== base.limitUsd) {
    const n = nullableNum(d.limitUsd);
    patch.spendLimitMicroUsd = n === null ? null : usdToMicro(n);
  }
  if (d.period !== base.period) patch.period = d.period;
  if (d.perRunTokenCap !== base.perRunTokenCap) patch.perRunTokenCap = nullableNum(d.perRunTokenCap);
  if (d.modelTier !== base.modelTier) patch.modelTier = d.modelTier;
  if (d.groupingModelTier !== base.groupingModelTier) patch.groupingModelTier = d.groupingModelTier || null;
  if (d.beliefModelTier !== base.beliefModelTier) patch.beliefModelTier = d.beliefModelTier || null;
  if (d.clusterSizeCap !== base.clusterSizeCap) patch.clusterSizeCap = Number(d.clusterSizeCap);
  if (d.minIntervalMinutes !== base.minIntervalMinutes) patch.minIntervalMinutes = Number(d.minIntervalMinutes);
  if (d.defaultTtlDays !== base.defaultTtlDays) patch.defaultTtlDays = nullableNum(d.defaultTtlDays);
  if (d.llmConcurrency !== base.llmConcurrency) patch.llmConcurrency = Number(d.llmConcurrency);
  if (d.alertPct !== base.alertPct) patch.alertPct = nullableNum(d.alertPct);
  return patch;
}

export function MemoryCostingPanel({ loading, error, onRetry, config, spend, isAdmin, saving, saveError, onSave, toast }: MemoryCostingPanelProps) {
  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        Memory costing
      </Heading>

      {loading ? (
        <Stack gap="xs" aria-label="Loading memory costing settings">
          <Skeleton className="h-6 w-64" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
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

      {!loading && !error && config ? (
        <>
          {spend ? <SpendReadout spend={spend} limitMicroUsd={config.spendLimitMicroUsd} /> : null}
          <SettingsForm config={config} isAdmin={isAdmin} saving={saving} saveError={saveError} onSave={onSave} />
        </>
      ) : null}

      {toast ? (
        <div aria-live="polite" className="fixed bottom-md right-md">
          <Toast tone="success" role="status">
            <ToastTitle>{toast}</ToastTitle>
          </Toast>
        </div>
      ) : null}
    </Stack>
  );
}

function SpendReadout({ spend, limitMicroUsd }: { spend: MemoryCostingSpendResponse["spend"]; limitMicroUsd: number | null }) {
  const limitUsd = limitMicroUsd === null ? null : limitMicroUsd / MICRO;
  const pct = limitUsd === null || limitUsd <= 0 || spend.unpriced ? null : Math.min(100, (spend.spendUsd / limitUsd) * 100);
  return (
    <Stack gap="sm" aria-label="Spend this period">
      <Heading size="lg" as="h2">
        Spend this {spend.period === "daily" ? "day" : "month"}
      </Heading>
      <Row gap="lg" justify="start">
        <Stat>
          <StatLabel>Spend so far</StatLabel>
          <StatValue>{spend.unpriced ? "unpriced" : `$${spend.spendUsd.toFixed(4)}`}</StatValue>
        </Stat>
        <Stat>
          <StatLabel>Limit</StatLabel>
          <StatValue>{limitUsd === null ? "No limit" : `$${limitUsd.toFixed(2)}`}</StatValue>
        </Stat>
        <Stat>
          <StatLabel>Last run</StatLabel>
          <StatValue>{spend.lastRunAt ?? "Never"}</StatValue>
        </Stat>
        <Stat>
          <StatLabel>Last stop reason</StatLabel>
          <StatValue>{spend.lastStopReason ?? "None"}</StatValue>
        </Stat>
        <Stat>
          <StatLabel>Notes processed (last run)</StatLabel>
          <StatValue>{spend.lastRunNotesProcessed ?? "None"}</StatValue>
        </Stat>
      </Row>
      {pct !== null ? (
        <Progress role="progressbar" aria-label="Spend against limit" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
          <ProgressFill style={{ width: `${pct}%` }} />
        </Progress>
      ) : null}
    </Stack>
  );
}

interface SettingsFormProps {
  config: MemoryCostingDto;
  isAdmin: boolean;
  saving: boolean;
  saveError: string | null;
  onSave: (patch: UpdateMemoryCostingRequest) => void;
}

function SettingsForm({ config, isAdmin, saving, saveError, onSave }: SettingsFormProps) {
  const [draft, setDraft] = useState<Draft>(() => toDraft(config));
  // A saved response replaces the config; re-seed so the form shows what the server stored.
  useEffect(() => setDraft(toDraft(config)), [config]);
  const disabled = !isAdmin || saving;
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const patch = buildPatch(config, draft);

  const text = (id: string, label: string, key: keyof Draft, hint?: string) => (
    <Field key={id}>
      <FieldLabel id={`${id}-label`}>{label}</FieldLabel>
      <Input
        id={id}
        type="number"
        aria-labelledby={`${id}-label`}
        disabled={disabled}
        value={draft[key] as string}
        onChange={(e) => set(key, e.target.value as Draft[typeof key])}
      />
      {hint ? <FieldHint>{hint}</FieldHint> : null}
    </Field>
  );
  const tier = (id: string, label: string, key: "modelTier" | "groupingModelTier" | "beliefModelTier", optional: boolean) => (
    <Field key={id}>
      <FieldLabel id={`${id}-label`}>{label}</FieldLabel>
      <Select id={id} aria-labelledby={`${id}-label`} disabled={disabled} value={draft[key]} onChange={(e) => set(key, e.target.value as Draft[typeof key])}>
        {optional ? <option value="">Same as model tier</option> : null}
        <option value="general">General model</option>
        <option value="indexing">Indexing model</option>
      </Select>
    </Field>
  );

  return (
    <Stack gap="md">
      <div className="flex items-center gap-xs">
        <Heading size="lg" as="h2">
          Settings
        </Heading>
        <Badge tone={config.isDefault ? "neutral" : "success"}>{config.isDefault ? "Default" : "Custom"}</Badge>
      </div>

      {saveError ? (
        <Alert tone="danger" role="alert">
          <Text>{saveError}</Text>
        </Alert>
      ) : null}

      <Field>
        <FieldLabel id="mc-enabled-label">Build observations from agent notes</FieldLabel>
        <label className="inline-flex items-center gap-xs w-fit">
          <span className="relative inline-flex">
            <Switch
              id="mc-enabled"
              aria-labelledby="mc-enabled-label"
              checked={draft.observationsEnabled}
              state={draft.observationsEnabled ? "on" : undefined}
              disabled={disabled}
              onChange={(e) => set("observationsEnabled", e.target.checked)}
            />
            <SwitchThumb state={draft.observationsEnabled ? "on" : undefined} className="absolute top-2xs left-2xs pointer-events-none" />
          </span>
          <Text>{draft.observationsEnabled ? "Enabled" : "Disabled"}</Text>
        </label>
        <FieldHint>Off by default. Turning it on lets a background job spend LLM budget grouping notes into observations. Set a spend limit or a per-run token cap first; the server refuses to enable without one.</FieldHint>
      </Field>

      {text("mc-limit", "Spend limit (USD)", "limitUsd", "Leave empty for no spend limit; the per-run token cap is then the only guard. With a limit set, runs stop while the model has no price entry, because spend cannot be measured.")}
      <Field>
        <FieldLabel id="mc-period-label">Limit period</FieldLabel>
        <Select id="mc-period" aria-labelledby="mc-period-label" disabled={disabled} value={draft.period} onChange={(e) => set("period", e.target.value as Draft["period"])}>
          <option value="daily">Daily</option>
          <option value="monthly">Monthly</option>
        </Select>
      </Field>
      {text("mc-token-cap", "Per-run token cap", "perRunTokenCap")}
      {tier("mc-tier", "Model tier", "modelTier", false)}
      {tier("mc-grouping-tier", "Grouping model (optional)", "groupingModelTier", true)}
      {tier("mc-belief-tier", "Belief writing model (optional)", "beliefModelTier", true)}
      {text("mc-cluster", "Cluster size cap", "clusterSizeCap")}
      {text("mc-interval", "Minimum interval (minutes)", "minIntervalMinutes")}
      {text("mc-ttl", "Default note lifetime (days)", "defaultTtlDays", "Leave empty to use the server default, if any.")}
      {text("mc-concurrency", "LLM concurrency", "llmConcurrency")}
      {text("mc-alert", "Alert at percent of limit", "alertPct", "1 to 99. Leave empty for no alert.")}

      <Button intent="primary" disabled={disabled || Object.keys(patch).length === 0} onClick={() => onSave(patch)}>
        Save
      </Button>
    </Stack>
  );
}
