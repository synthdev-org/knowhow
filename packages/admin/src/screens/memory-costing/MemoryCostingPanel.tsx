// Presentational half of the memory costing screen (see MemoryCostingScreen.tsx). One form: the admin edits fields, Save sends
// only the changed ones (partial PUT). Members see everything but every control is disabled (the server's CASL gate is the real
// boundary). The spend readout is read-only and comes from llm-usage; a NULL cost renders as "unpriced", never a guessed price.
import { useEffect, useState } from "react";

import {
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
  Stack,
  Stat,
  StatLabel,
  StatValue,
  Switch,
  SwitchThumb,
  Text,
} from "@knowhow/ui";

import type { MemoryCostingDto, MemoryCostingSpendResponse, UpdateMemoryCostingRequest } from "../../api/client";
import type { Nullable } from "../../lib/nullable.js";
import { LoadErrorAlert, LoadingSkeleton, SaveErrorAlert, SuccessToast } from "../../lib/settings-panel-parts.js";
import { MICRO, microToUsd, usdToMicro } from "./usd";

export interface MemoryCostingPanelProps {
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  config: Nullable<MemoryCostingDto>;
  spend: Nullable<MemoryCostingSpendResponse["spend"]>;
  isAdmin: boolean;
  saving: boolean;
  saveError: string | null;
  onSave: (patch: UpdateMemoryCostingRequest) => void;
  toast: string | null;
}

type Tier = "general" | "indexing";

interface Draft {
  observationsEnabled: boolean;
  captureAllowed: boolean;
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
  reflectEnabled: boolean;
  reflectLimitUsd: string;
  reflectMemberRatePerMin: string;
}

const str = (n: number | null): string => (n === null ? "" : String(n));

function toDraft(c: MemoryCostingDto): Draft {
  return {
    observationsEnabled: c.observationsEnabled,
    captureAllowed: c.captureAllowed,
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
    reflectEnabled: c.reflectEnabled,
    reflectLimitUsd: c.reflectSpendLimitMicroUsd === null ? "" : microToUsd(c.reflectSpendLimitMicroUsd),
    reflectMemberRatePerMin: String(c.reflectMemberRatePerMin),
  };
}

const nullableNum = (s: string): number | null => (s.trim() === "" ? null : Number(s));

type PatchRule = readonly [read: (d: Draft) => string | boolean, toPatch: (d: Draft) => UpdateMemoryCostingRequest];
// One rule per field: how to read it from a draft (for the changed check) and what it contributes to the PUT body.
const PATCH_RULES: readonly PatchRule[] = [
  [(d) => d.observationsEnabled, (d) => ({ observationsEnabled: d.observationsEnabled })],
  [(d) => d.captureAllowed, (d) => ({ captureAllowed: d.captureAllowed })],
  [
    (d) => d.limitUsd,
    (d) => {
      const n = nullableNum(d.limitUsd);
      return { spendLimitMicroUsd: n === null ? null : usdToMicro(n) };
    },
  ],
  [(d) => d.period, (d) => ({ period: d.period })],
  [(d) => d.perRunTokenCap, (d) => ({ perRunTokenCap: nullableNum(d.perRunTokenCap) })],
  [(d) => d.modelTier, (d) => ({ modelTier: d.modelTier })],
  [(d) => d.groupingModelTier, (d) => ({ groupingModelTier: d.groupingModelTier || null })],
  [(d) => d.beliefModelTier, (d) => ({ beliefModelTier: d.beliefModelTier || null })],
  [(d) => d.clusterSizeCap, (d) => ({ clusterSizeCap: Number(d.clusterSizeCap) })],
  [(d) => d.minIntervalMinutes, (d) => ({ minIntervalMinutes: Number(d.minIntervalMinutes) })],
  [(d) => d.defaultTtlDays, (d) => ({ defaultTtlDays: nullableNum(d.defaultTtlDays) })],
  [(d) => d.llmConcurrency, (d) => ({ llmConcurrency: Number(d.llmConcurrency) })],
  [(d) => d.alertPct, (d) => ({ alertPct: nullableNum(d.alertPct) })],
  [(d) => d.reflectEnabled, (d) => ({ reflectEnabled: d.reflectEnabled })],
  [
    (d) => d.reflectLimitUsd,
    (d) => {
      const n = nullableNum(d.reflectLimitUsd);
      return { reflectSpendLimitMicroUsd: n === null ? null : usdToMicro(n) };
    },
  ],
  [(d) => d.reflectMemberRatePerMin, (d) => ({ reflectMemberRatePerMin: Number(d.reflectMemberRatePerMin) })],
];

/** Only the fields whose draft differs from the saved config; empty = null for nullable fields. Bounds are the server's call (400). */
function buildPatch(c: MemoryCostingDto, d: Draft): UpdateMemoryCostingRequest {
  const base = toDraft(c);
  return PATCH_RULES.reduce<UpdateMemoryCostingRequest>((acc, [read, toPatch]) => (read(d) === read(base) ? acc : { ...acc, ...toPatch(d) }), {});
}

export function MemoryCostingPanel({ loading, error, onRetry, config, spend, isAdmin, saving, saveError, onSave, toast }: MemoryCostingPanelProps) {
  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        Memory costing
      </Heading>

      {loading ? <LoadingSkeleton label="Loading memory costing settings" /> : null}

      {error ? <LoadErrorAlert error={error} onRetry={onRetry} /> : null}

      {!loading && !error && config ? (
        <>
          {spend ? <SpendReadout spend={spend} limitMicroUsd={config.spendLimitMicroUsd} /> : null}
          <SettingsForm config={config} isAdmin={isAdmin} saving={saving} saveError={saveError} onSave={onSave} />
        </>
      ) : null}

      {toast ? <SuccessToast message={toast} /> : null}
    </Stack>
  );
}

type Spend = MemoryCostingSpendResponse["spend"];

function SpendStats({ spend, limitUsd }: { spend: Spend; limitUsd: number | null }) {
  return (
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
  );
}

/** Percent of the limit spent, capped at 100; null when there is no usable limit or the spend is unpriced. */
function spendPct(spend: Spend, limitUsd: number | null): number | null {
  if (limitUsd === null || limitUsd <= 0 || spend.unpriced) return null;
  return Math.min(100, (spend.spendUsd / limitUsd) * 100);
}

function SpendReadout({ spend, limitMicroUsd }: { spend: Spend; limitMicroUsd: number | null }) {
  const limitUsd = limitMicroUsd === null ? null : limitMicroUsd / MICRO;
  const pct = spendPct(spend, limitUsd);
  return (
    <Stack gap="sm" aria-label="Spend this period">
      <Heading size="lg" as="h2">
        Spend this {spend.period === "daily" ? "day" : "month"}
      </Heading>
      <SpendStats spend={spend} limitUsd={limitUsd} />
      {spend.reflect ? (
        <Row gap="lg" justify="start" aria-label="Reflect spend this period">
          <Stat>
            <StatLabel>Reflect spend so far</StatLabel>
            <StatValue>{spend.reflect.unpriced ? "unpriced" : `$${spend.reflect.spendUsd.toFixed(4)}`}</StatValue>
          </Stat>
          <Stat>
            <StatLabel>Reflect calls</StatLabel>
            <StatValue>{spend.reflect.callCount}</StatValue>
          </Stat>
        </Row>
      ) : null}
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

interface NumberFieldProps {
  id: string;
  label: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  hint?: string;
}

function NumberField({ id, label, value, disabled, onChange, hint }: NumberFieldProps) {
  return (
    <Field>
      <FieldLabel id={`${id}-label`}>{label}</FieldLabel>
      <Input
        id={id}
        type="number"
        aria-labelledby={`${id}-label`}
        disabled={disabled}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
      {hint ? <FieldHint>{hint}</FieldHint> : null}
    </Field>
  );
}

interface TierFieldProps {
  id: string;
  label: string;
  value: Tier | "";
  disabled: boolean;
  optional: boolean;
  onChange: (value: Tier | "") => void;
}

function TierField({ id, label, value, disabled, optional, onChange }: TierFieldProps) {
  return (
    <Field>
      <FieldLabel id={`${id}-label`}>{label}</FieldLabel>
      <Select
        id={id}
        aria-labelledby={`${id}-label`}
        disabled={disabled}
        value={value}
        onChange={(e) => {
          onChange(e.target.value as Tier | "");
        }}
      >
        {optional ? <option value="">Same as model tier</option> : null}
        <option value="general">General model</option>
        <option value="indexing">Indexing model</option>
      </Select>
    </Field>
  );
}

interface EnabledFieldProps {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}

function EnabledField({ id, label, hint, checked, disabled, onChange }: EnabledFieldProps) {
  const state = checked ? "on" : undefined;
  return (
    <Field>
      <FieldLabel id={`${id}-label`}>{label}</FieldLabel>
      <label className="inline-flex items-center gap-xs w-fit">
        <span className="relative inline-flex">
          <Switch
            id={id}
            aria-labelledby={`${id}-label`}
            checked={checked}
            state={state}
            disabled={disabled}
            onChange={(e) => {
              onChange(e.target.checked);
            }}
          />
          <SwitchThumb state={state} className="absolute top-2xs left-2xs pointer-events-none" />
        </span>
        <Text>{checked ? "Enabled" : "Disabled"}</Text>
      </label>
      <FieldHint>{hint}</FieldHint>
    </Field>
  );
}

function SettingsForm({ config, isAdmin, saving, saveError, onSave }: SettingsFormProps) {
  const [draft, setDraft] = useState<Draft>(() => toDraft(config));
  // A saved response replaces the config; re-seed so the form shows what the server stored.
  useEffect(() => {
    setDraft(toDraft(config));
  }, [config]);
  const disabled = !isAdmin || saving;
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
  };
  const patch = buildPatch(config, draft);

  return (
    <Stack gap="md">
      <div className="flex items-center gap-xs">
        <Heading size="lg" as="h2">
          Settings
        </Heading>
        <Badge tone={config.isDefault ? "neutral" : "success"}>{config.isDefault ? "Default" : "Custom"}</Badge>
      </div>

      {saveError ? <SaveErrorAlert message={saveError} /> : null}

      <EnabledField id="mc-enabled" label="Build observations from agent notes" hint="Off by default. Turning it on lets a background job spend LLM budget grouping notes into observations. Set a spend limit or a per-run token cap first; the server refuses to enable without one." checked={draft.observationsEnabled} disabled={disabled} onChange={(v) => { set("observationsEnabled", v); }} />
      <EnabledField id="mc-capture" label="Allow capture notes" hint="On by default. Members still opt in on their own machine. Turning it off makes the server refuse notes whose key starts with capture/ (accepted capture proposals); notes already saved stay." checked={draft.captureAllowed} disabled={disabled} onChange={(v) => { set("captureAllowed", v); }} />
      <NumberField id="mc-limit" label="Spend limit (USD)" value={draft.limitUsd} disabled={disabled} onChange={(v) => { set("limitUsd", v); }} hint="Leave empty for no spend limit; the per-run token cap is then the only guard. With a limit set, runs stop while the model has no price entry, because spend cannot be measured." />
      <Field>
        <FieldLabel id="mc-period-label">Limit period</FieldLabel>
        <Select
          id="mc-period"
          aria-labelledby="mc-period-label"
          disabled={disabled}
          value={draft.period}
          onChange={(e) => {
            set("period", e.target.value as Draft["period"]);
          }}
        >
          <option value="daily">Daily</option>
          <option value="monthly">Monthly</option>
        </Select>
      </Field>
      <NumberField id="mc-token-cap" label="Per-run token cap" value={draft.perRunTokenCap} disabled={disabled} onChange={(v) => { set("perRunTokenCap", v); }} />
      <TierField id="mc-tier" label="Model tier" value={draft.modelTier} disabled={disabled} optional={false} onChange={(v) => { set("modelTier", v === "" ? "general" : v); }} />
      <TierField id="mc-grouping-tier" label="Grouping model (optional)" value={draft.groupingModelTier} disabled={disabled} optional onChange={(v) => { set("groupingModelTier", v); }} />
      <TierField id="mc-belief-tier" label="Belief writing model (optional)" value={draft.beliefModelTier} disabled={disabled} optional onChange={(v) => { set("beliefModelTier", v); }} />
      <NumberField id="mc-cluster" label="Cluster size cap" value={draft.clusterSizeCap} disabled={disabled} onChange={(v) => { set("clusterSizeCap", v); }} />
      <NumberField id="mc-interval" label="Minimum interval (minutes)" value={draft.minIntervalMinutes} disabled={disabled} onChange={(v) => { set("minIntervalMinutes", v); }} />
      <NumberField id="mc-ttl" label="Default note lifetime (days)" value={draft.defaultTtlDays} disabled={disabled} onChange={(v) => { set("defaultTtlDays", v); }} hint="Leave empty to use the server default, if any." />
      <NumberField id="mc-concurrency" label="LLM concurrency" value={draft.llmConcurrency} disabled={disabled} onChange={(v) => { set("llmConcurrency", v); }} />
      <NumberField id="mc-alert" label="Alert at percent of limit" value={draft.alertPct} disabled={disabled} onChange={(v) => { set("alertPct", v); }} hint="1 to 99. Leave empty for no alert." />

      <EnabledField id="mc-reflect" label="Allow members to reflect on memory (knowhow_reflect)" hint="Off by default. Turning it on sends the notes a member can already read (their own private notes, their groups' notes and org notes) to the configured LLM provider when that member asks a question, which may be a cloud provider. Answers are never stored. Set a reflect spend limit first; the server refuses to enable without one." checked={draft.reflectEnabled} disabled={disabled} onChange={(v) => { set("reflectEnabled", v); }} />
      <NumberField id="mc-reflect-limit" label="Reflect spend limit (USD)" value={draft.reflectLimitUsd} disabled={disabled} onChange={(v) => { set("reflectLimitUsd", v); }} hint="Counted per limit period over reflect calls only. While the model has no price entry, reflect stops, because spend cannot be measured." />
      <NumberField id="mc-reflect-rate" label="Reflect calls per member per minute" value={draft.reflectMemberRatePerMin} disabled={disabled} onChange={(v) => { set("reflectMemberRatePerMin", v); }} hint="1 to 600. The hourly cap is ten times this." />

      <Button
        intent="primary"
        disabled={disabled || Object.keys(patch).length === 0}
        onClick={() => {
          onSave(patch);
        }}
      >
        Save
      </Button>
    </Stack>
  );
}
