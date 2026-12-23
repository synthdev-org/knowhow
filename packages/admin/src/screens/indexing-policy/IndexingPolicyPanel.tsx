// Presentational half of the indexing-policy screen (plan-container-indexing-
// policy.md Phase 4); see IndexingPolicyScreen.tsx for state ownership.
// Members see everything but every control is `disabled` (server-side CASL
// `manage IndexingPolicy` is the real gate). Every badge carries text, never
// colour alone (ConnectorsScreen a11y rule).
import { useState } from "react";

import { Alert, Badge, Button, Field, FieldHint, FieldLabel, Heading, Input, Select, SelectChevron, Skeleton, Stack, Switch, SwitchThumb, Table, TableCell, TableCellHead, TableHead, TableRow, Text, Toast, ToastTitle } from "@knowhow/ui";

import type { IndexingPolicyDto, StampedContainerDto } from "../../api/client";

/** The server counts a container's documents only up to this many (a lower bound, to keep the query cheap); must match indexing's MAX_COUNTED_DOCUMENTS. */
const MAX_COUNTED_DOCUMENTS = 1000;

/** Must match accounts/app's INDEXING_POLICY_SOURCES. */
const SOURCES = ["code", "confluence", "github", "notion", "slack", "webhook"] as const;

/** The field(s) to change; the server MERGES, so an omitted key keeps its stored value (`null` would clear it to inherit). */
export interface PolicyPatch {
  llmEnrichment?: boolean | null;
  layer2Enabled?: boolean | null;
  layer4Enabled?: boolean | null;
}

export interface IndexingPolicyPanelProps {
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  isAdmin: boolean;
  policies: IndexingPolicyDto[];
  stampedContainers: StampedContainerDto[];
  unstampedDocumentCounts: Record<string, number>;
  tenantDefaultOn: boolean;
  saving: boolean;
  saveError: string | null;
  /** The last write did not finish re-stamping existing documents inside its time budget. */
  stampsIncomplete: boolean;
  toast: string | null;
  onSave: (source: string, containerKey: string, patch: PolicyPatch) => void;
  onRemove: (source: string, containerKey: string) => void;
  onToggleDefault: (checked: boolean) => void;
}

export function IndexingPolicyPanel(props: IndexingPolicyPanelProps) {
  const { loading, error, onRetry, toast } = props;
  return (
    <Stack gap="lg" className="max-w-4xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        LLM enrichment policy
      </Heading>

      {loading ? (
        <Stack gap="xs" aria-label="Loading indexing policy">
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

      {!loading && !error ? <PolicyBody {...props} /> : null}

      {/* Always mounted so the live region exists before the message arrives. */}
      <div aria-live="polite" className="fixed bottom-md right-md">
        {toast ? (
          <Toast tone="success" role="status">
            <ToastTitle>{toast}</ToastTitle>
          </Toast>
        ) : null}
      </div>
    </Stack>
  );
}

function PolicyAlerts({ saveError, stampsIncomplete, unstampedSources }: { saveError: string | null; stampsIncomplete: boolean; unstampedSources: [string, number][] }) {
  return (
    <>
      {saveError ? (
        <Alert tone="danger" role="alert">
          <Text>{saveError}</Text>
        </Alert>
      ) : null}

      {stampsIncomplete ? (
        <Alert tone="warning" role="status">
          <Text>Re-stamping is incomplete: save again to continue. Documents not yet updated keep their old setting until then; new and re-indexed content already follows the saved policy.</Text>
        </Alert>
      ) : null}

      <Alert tone="warning">
        <Stack gap="2xs">
          <Text>
            Turning LLM enrichment off stops new content from being sent to the model during indexing and keeps it out of the background summary and conflict jobs. It does not delete anything already derived from earlier indexing; that stays until the container is re-synced.
          </Text>
          <Text>AI-generated wiki answers and pages leave this content out of what is sent to the model, so they may say no answer is available. Search results themselves are not affected. Summaries and exports made before the change stay until the container is re-synced.</Text>
        </Stack>
      </Alert>

      {unstampedSources.length > 0 ? (
        <Alert tone="warning" role="status">
          <Stack gap="2xs">
            <Text>Some documents were indexed before policies existed and cannot be matched to a container. Run a full re-sync of the container after setting its policy.</Text>
            <ul>
              {unstampedSources.map(([source, n]) => (
                <li key={source}>
                  <Text size="sm">
                    {source}: {n} unstamped {n === 1 ? "document" : "documents"}
                  </Text>
                </li>
              ))}
            </ul>
          </Stack>
        </Alert>
      ) : null}
    </>
  );
}

function DefaultPolicyField({ tenantDefaultOn, disabled, onToggleDefault }: Pick<IndexingPolicyPanelProps, "tenantDefaultOn" | "onToggleDefault"> & { disabled: boolean }) {
  return (
    <Field>
      <Stack gap="2xs" align="start">
        <div className="flex items-center gap-xs">
          <FieldLabel id="default-llm-label">LLM enrichment for containers without a policy</FieldLabel>
          <Badge tone={tenantDefaultOn ? "neutral" : "success"}>{tenantDefaultOn ? "On" : "Off"}</Badge>
        </div>
        <SwitchRow id="default-llm" labelledBy="default-llm-label" describedBy="default-llm-hint" checked={tenantDefaultOn} disabled={disabled} onChange={onToggleDefault} />
        <FieldHint id="default-llm-hint">
          Recommended OFF if the goal is to keep private code away from indexing-time model calls. This default also covers containers that have not been synced yet, so a new repository is protected from its first sync. Changing it also re-marks already-indexed documents that have no policy of their own, including older ones that cannot be matched to a container.
        </FieldHint>
      </Stack>
    </Field>
  );
}

interface ContainerPoliciesProps extends Pick<IndexingPolicyPanelProps, "policies" | "tenantDefaultOn" | "onSave" | "onRemove"> {
  disabled: boolean;
  showAdvanced: boolean;
  onToggleAdvanced: () => void;
  unpolicied: StampedContainerDto[];
  stampedBySource: Map<string, number>;
}

function ContainerPolicies({ policies, tenantDefaultOn, disabled, showAdvanced, onToggleAdvanced, unpolicied, stampedBySource, onSave, onRemove }: ContainerPoliciesProps) {
  return (
    <Stack gap="sm">
      <Heading size="lg" as="h2">
        Container policies
      </Heading>
      <Text tone="muted">
        A container is one place content is pulled from: a code repository, a Confluence space, a Slack channel, a webhook and so on. Use a container policy to override the default above for one container, for example to keep a private repository away from the model.
      </Text>
      {policies.length > 0 ? (
        <div>
          <Button intent="ghost" aria-pressed={showAdvanced} onClick={onToggleAdvanced}>
            {showAdvanced ? "Hide advanced overrides" : "Show advanced overrides"}
          </Button>
        </div>
      ) : null}
      {policies.length === 0 && unpolicied.length === 0 ? (
        <Text tone="muted">No container policies yet. Every container follows the default above.</Text>
      ) : (
        <Table>
          <TableHead>
            <TableRow>
              <TableCellHead>Container</TableCellHead>
              <TableCellHead>LLM enrichment</TableCellHead>
              {showAdvanced ? <TableCellHead>Propositions (layer 2)</TableCellHead> : null}
              {showAdvanced ? <TableCellHead>Entity graph (layer 4)</TableCellHead> : null}
              <TableCellHead align="end">Actions</TableCellHead>
            </TableRow>
          </TableHead>
          {policies.map((p) => (
            <PolicyRow
              key={`${p.source}\u0000${p.containerKey}`}
              policy={p}
              tenantDefaultOn={tenantDefaultOn}
              showAdvanced={showAdvanced}
              warnNoMatch={p.matchedDocumentCount === 0 && (stampedBySource.get(p.source) ?? 0) > 0}
              disabled={disabled}
              onSave={onSave}
              onRemove={onRemove}
            />
          ))}
          {unpolicied.map((c) => (
            <DefaultRow showAdvanced={showAdvanced} key={`${c.source}\u0000${c.containerKey}`} container={c} tenantDefaultOn={tenantDefaultOn} disabled={disabled} onSave={onSave} />
          ))}
        </Table>
      )}
    </Stack>
  );
}

function PolicyBody({ isAdmin, policies, stampedContainers, unstampedDocumentCounts, tenantDefaultOn, saving, saveError, stampsIncomplete, onSave, onRemove, onToggleDefault }: IndexingPolicyPanelProps) {
  const disabled = !isAdmin || saving;
  // Layer 2/4 overrides are rare: hidden unless one is already set or the admin asks for them.
  const [showAdvanced, setShowAdvanced] = useState(() => policies.some((p) => p.layer2Enabled !== null || p.layer4Enabled !== null));
  const stampedBySource = new Map<string, number>();
  for (const c of stampedContainers) stampedBySource.set(c.source, (stampedBySource.get(c.source) ?? 0) + c.documentCount);
  const policyKeys = new Set(policies.map((p) => `${p.source}\u0000${p.containerKey}`));
  // Containers the system has already seen, with no policy of their own yet: listed so they can be switched without typing a key.
  const unpolicied = stampedContainers.filter((c) => !policyKeys.has(`${c.source}\u0000${c.containerKey}`));
  const unstampedSources = Object.entries(unstampedDocumentCounts).filter(([, n]) => n > 0);

  return (
    <Stack gap="lg">
      <PolicyAlerts saveError={saveError} stampsIncomplete={stampsIncomplete} unstampedSources={unstampedSources} />
      <DefaultPolicyField tenantDefaultOn={tenantDefaultOn} disabled={disabled} onToggleDefault={onToggleDefault} />
      <ContainerPolicies
        policies={policies}
        tenantDefaultOn={tenantDefaultOn}
        disabled={disabled}
        showAdvanced={showAdvanced}
        onToggleAdvanced={() => {
          setShowAdvanced((v) => !v);
        }}
        unpolicied={unpolicied}
        stampedBySource={stampedBySource}
        onSave={onSave}
        onRemove={onRemove}
      />
    </Stack>
  );
}

function DefaultRow({ container, tenantDefaultOn, showAdvanced, disabled, onSave }: { showAdvanced: boolean; container: StampedContainerDto; tenantDefaultOn: boolean; disabled: boolean; onSave: IndexingPolicyPanelProps["onSave"] }) {
  const name = `${container.source} / ${container.containerKey}`;
  const id = `default-row-${container.source}-${container.containerKey}`.replace(/[^A-Za-z0-9_-]/g, "_");
  return (
    <TableRow>
      <TableCell>
        <Stack gap="2xs" align="start">
          <Text>{name}</Text>
          <FieldHint className="whitespace-nowrap">
            {container.documentCount >= MAX_COUNTED_DOCUMENTS ? `${MAX_COUNTED_DOCUMENTS.toLocaleString("en-US")}+` : container.documentCount} {container.documentCount === 1 ? "document" : "documents"}
          </FieldHint>
        </Stack>
      </TableCell>
      <TableCell>
        <Stack gap="2xs" align="start">
          <SwitchRow id={`${id}-llm`} label={`LLM enrichment for ${name}`} checked={tenantDefaultOn} disabled={disabled} onChange={(c) => {
              onSave(container.source, container.containerKey, { llmEnrichment: c });
            }} />
          <FieldHint className="whitespace-nowrap">Follows the default</FieldHint>
        </Stack>
      </TableCell>
      {showAdvanced ? <TableCell>{null}</TableCell> : null}
      {showAdvanced ? <TableCell>{null}</TableCell> : null}
      <TableCell align="end">{null}</TableCell>
    </TableRow>
  );
}

function PolicyRow({ policy, tenantDefaultOn, showAdvanced, warnNoMatch, disabled, onSave, onRemove }: { policy: IndexingPolicyDto; tenantDefaultOn: boolean; showAdvanced: boolean; warnNoMatch: boolean; disabled: boolean; onSave: IndexingPolicyPanelProps["onSave"]; onRemove: IndexingPolicyPanelProps["onRemove"] }) {
  const [confirming, setConfirming] = useState(false);
  const name = `${policy.source} / ${policy.containerKey}`;
  const llmOn = policy.llmEnrichment ?? tenantDefaultOn;
  const save = (patch: PolicyPatch) => onSave(policy.source, policy.containerKey, patch);
  const id = `row-${policy.source}-${policy.containerKey}`.replace(/[^A-Za-z0-9_-]/g, "_");

  return (
    <TableRow>
      <TableCell>
        <Stack gap="2xs" align="start">
          <Text>{name}</Text>
          <FieldHint className="whitespace-nowrap">
            {policy.matchedDocumentCount} matching {policy.matchedDocumentCount === 1 ? "document" : "documents"}
          </FieldHint>
          {warnNoMatch ? (
            <Badge tone="danger">No documents matched. Check the container key.</Badge>
          ) : null}
        </Stack>
      </TableCell>
      <TableCell>
        <Stack gap="2xs" align="start">
          <SwitchRow id={`${id}-llm`} label={`LLM enrichment for ${name}`} checked={llmOn} disabled={disabled} onChange={(c) => save({ llmEnrichment: c })} />
          {policy.llmEnrichment === null ? <FieldHint className="whitespace-nowrap">Inherits the default</FieldHint> : null}
        </Stack>
      </TableCell>
      {showAdvanced ? <TableCell>
        <TriStateSelect id={`${id}-l2`} label={`Propositions for ${name}`} value={policy.layer2Enabled} disabled={disabled || !llmOn} onChange={(v) => save({ layer2Enabled: v })} />
      </TableCell> : null}
      {showAdvanced ? <TableCell>
        <TriStateSelect id={`${id}-l4`} label={`Entity graph for ${name}`} value={policy.layer4Enabled} disabled={disabled || !llmOn} onChange={(v) => save({ layer4Enabled: v })} />
      </TableCell> : null}
      <TableCell align="end">
        {confirming ? (
          <div className="flex gap-xs justify-end">
            <Button intent="secondary" disabled={disabled} onClick={() => { setConfirming(false); onRemove(policy.source, policy.containerKey); }}>
              Confirm reset
            </Button>
            <Button intent="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button intent="secondary" disabled={disabled} aria-label={`Reset ${name} to default`} onClick={() => {
            setConfirming(true);
          }}>
            Reset to default
          </Button>
        )}
      </TableCell>
    </TableRow>
  );
}

/**
 * Inherit / On / Off. `null` (inherit) is NEVER rendered as Off: the effective value then comes from the
 * tenant/source default, which this row cannot see, so the control says so instead of guessing.
 */
function TriStateSelect({ id, label, value, disabled, onChange }: { id: string; label: string; value: boolean | null; disabled: boolean; onChange: (value: boolean | null) => void }) {
  const current = value === null ? "inherit" : value ? "on" : "off";
  return (
    <div className="relative inline-block">
      <Select id={`${id}-select`} style={{ minWidth: "7rem" }} aria-label={label} aria-describedby={`${id}-hint`} value={current} disabled={disabled} onChange={(e) => {
          onChange(e.target.value === "inherit" ? null : e.target.value === "on");
        }}>
        <option value="inherit">Inherit</option>
        <option value="on">On</option>
        <option value="off">Off</option>
      </Select>
      <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
      <span className="sr-only" id={`${id}-hint`}>
        {value === null ? "Inherit follows the tenant/source default" : value ? "Explicitly on" : "Explicitly off"}
      </span>
    </div>
  );
}

function SwitchRow({ id, label, labelledBy, describedBy, checked, disabled, onChange }: { id: string; label?: string; labelledBy?: string; describedBy?: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="inline-flex items-center gap-xs w-fit">
      <span className="relative inline-flex">
        <Switch id={`${id}-switch`} aria-label={label} aria-labelledby={labelledBy} aria-describedby={describedBy} checked={checked} state={checked ? "on" : undefined} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        <SwitchThumb state={checked ? "on" : undefined} className="absolute top-2xs left-2xs pointer-events-none" />
      </span>
      <Text>{checked ? "Enabled" : "Disabled"}</Text>
    </label>
  );
}
