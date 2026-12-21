// Presentational half of the indexing-policy screen (plan-container-indexing-
// policy.md Phase 4); see IndexingPolicyScreen.tsx for state ownership.
// Members see everything but every control is `disabled` (server-side CASL
// `manage IndexingPolicy` is the real gate). Every badge carries text, never
// colour alone (ConnectorsScreen a11y rule).
import { useEffect, useRef, useState, type FormEvent } from "react";

import { Alert, Badge, Button, Field, FieldHint, FieldLabel, Heading, Input, Select, SelectChevron, Skeleton, Stack, Switch, SwitchThumb, Table, TableCell, TableCellHead, TableHead, TableRow, Text, Toast, ToastTitle } from "@knowhow/ui";

import type { IndexingPolicyDto, StampedContainerDto } from "../../api/client";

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
  /** More stamped containers exist than the (capped) suggestion list holds. */
  stampedTruncated?: boolean;
  unstampedDocumentCounts: Record<string, number>;
  /** Container keys from the connector-health list (suggestions only). */
  healthContainerKeys: string[];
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

function PolicyBody({ isAdmin, policies, stampedContainers, stampedTruncated, unstampedDocumentCounts, healthContainerKeys, tenantDefaultOn, saving, saveError, stampsIncomplete, onSave, onRemove, onToggleDefault }: IndexingPolicyPanelProps) {
  const disabled = !isAdmin || saving;
  const stampedBySource = new Map<string, number>();
  for (const c of stampedContainers) stampedBySource.set(c.source, (stampedBySource.get(c.source) ?? 0) + c.documentCount);
  const policyKeys = new Set(policies.map((p) => `${p.source}\u0000${p.containerKey}`));
  // Containers the system has already seen, with no policy of their own yet: listed so they can be switched without typing a key.
  const unpolicied = stampedContainers.filter((c) => !policyKeys.has(`${c.source}\u0000${c.containerKey}`));
  const unstampedSources = Object.entries(unstampedDocumentCounts).filter(([, n]) => n > 0);

  return (
    <Stack gap="lg">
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

      <Field>
        <Stack gap="2xs" align="start">
          <div className="flex items-center gap-xs">
            <FieldLabel id="default-llm-label">LLM enrichment for containers without a policy</FieldLabel>
            <Badge tone={tenantDefaultOn ? "neutral" : "success"}>{tenantDefaultOn ? "On" : "Off"}</Badge>
          </div>
          <SwitchRow id="default-llm" labelledBy="default-llm-label" describedBy="default-llm-hint" checked={tenantDefaultOn} disabled={disabled} onChange={onToggleDefault} />
          <FieldHint id="default-llm-hint">
            Recommended OFF if the goal is to keep private code away from indexing-time model calls. Only this default protects a container whose key was mistyped or has not been seen yet. Changing it also re-marks already-indexed documents that have no policy of their own, including older ones that cannot be matched to a container; a policy row below applies only when its key matches exactly.
          </FieldHint>
        </Stack>
      </Field>

      <Stack gap="sm">
        <Heading size="lg" as="h2">
          Container policies
        </Heading>
        <Text tone="muted">
          A container is one place content is pulled from: a code repository, a Confluence space, a Slack channel, a webhook and so on. Use a container policy to override the default above for one container, for example to keep a private repository away from the model.
        </Text>
        {policies.length === 0 && unpolicied.length === 0 ? (
          <Text tone="muted">No container policies yet. Every container follows the default above.</Text>
        ) : (
          <Table>
            <TableHead>
              <TableRow>
                <TableCellHead>Container</TableCellHead>
                <TableCellHead>LLM enrichment</TableCellHead>
                <TableCellHead>Propositions (layer 2)</TableCellHead>
                <TableCellHead>Entity graph (layer 4)</TableCellHead>
                <TableCellHead align="end">Actions</TableCellHead>
              </TableRow>
            </TableHead>
            {policies.map((p) => (
              <PolicyRow
                key={`${p.source}\u0000${p.containerKey}`}
                policy={p}
                tenantDefaultOn={tenantDefaultOn}
                warnNoMatch={p.matchedDocumentCount === 0 && (stampedBySource.get(p.source) ?? 0) > 0}
                disabled={disabled}
                onSave={onSave}
                onRemove={onRemove}
              />
            ))}
            {unpolicied.map((c) => (
              <DefaultRow key={`${c.source}\u0000${c.containerKey}`} container={c} tenantDefaultOn={tenantDefaultOn} disabled={disabled} onSave={onSave} />
            ))}
          </Table>
        )}
      </Stack>

      <AddPolicyForm disabled={disabled} saving={saving} saveError={saveError} stampedContainers={stampedContainers} truncated={stampedTruncated === true} healthContainerKeys={healthContainerKeys} onSave={onSave} />
    </Stack>
  );
}

/** A known container that follows the default. Flipping its switch creates a policy row for it. */
function DefaultRow({ container, tenantDefaultOn, disabled, onSave }: { container: StampedContainerDto; tenantDefaultOn: boolean; disabled: boolean; onSave: IndexingPolicyPanelProps["onSave"] }) {
  const name = `${container.source} / ${container.containerKey}`;
  const id = `default-row-${container.source}-${container.containerKey}`.replace(/[^A-Za-z0-9_-]/g, "_");
  return (
    <TableRow>
      <TableCell>
        <Stack gap="2xs" align="start">
          <Text>{name}</Text>
          <Text size="xs" tone="muted">
            {container.documentCount} {container.documentCount === 1 ? "document" : "documents"}
          </Text>
        </Stack>
      </TableCell>
      <TableCell>
        <Stack gap="2xs" align="start">
          <Badge tone={tenantDefaultOn ? "neutral" : "success"}>{tenantDefaultOn ? "LLM on" : "LLM off"}</Badge>
          <SwitchRow id={`${id}-llm`} label={`LLM enrichment for ${name}`} checked={tenantDefaultOn} disabled={disabled} onChange={(c) => onSave(container.source, container.containerKey, { llmEnrichment: c })} />
          <Text size="xs" tone="muted">Follows the default</Text>
        </Stack>
      </TableCell>
      <TableCell>{null}</TableCell>
      <TableCell>{null}</TableCell>
      <TableCell align="end">{null}</TableCell>
    </TableRow>
  );
}

function PolicyRow({ policy, tenantDefaultOn, warnNoMatch, disabled, onSave, onRemove }: { policy: IndexingPolicyDto; tenantDefaultOn: boolean; warnNoMatch: boolean; disabled: boolean; onSave: IndexingPolicyPanelProps["onSave"]; onRemove: IndexingPolicyPanelProps["onRemove"] }) {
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
          <Text size="xs" tone="muted">
            {policy.matchedDocumentCount} matching {policy.matchedDocumentCount === 1 ? "document" : "documents"}
          </Text>
          {warnNoMatch ? (
            <Badge tone="danger">No documents matched. Check the container key.</Badge>
          ) : null}
        </Stack>
      </TableCell>
      <TableCell>
        <Stack gap="2xs" align="start">
          <Badge tone={llmOn ? "neutral" : "success"}>{llmOn ? "LLM on" : "LLM off"}</Badge>
          <SwitchRow id={`${id}-llm`} label={`LLM enrichment for ${name}`} checked={llmOn} disabled={disabled} onChange={(c) => save({ llmEnrichment: c })} />
          {policy.llmEnrichment === null ? <Text size="xs" tone="muted">Inherits the default</Text> : null}
        </Stack>
      </TableCell>
      <TableCell>
        <TriStateSelect id={`${id}-l2`} label={`Propositions for ${name}`} value={policy.layer2Enabled} disabled={disabled || !llmOn} onChange={(v) => save({ layer2Enabled: v })} />
      </TableCell>
      <TableCell>
        <TriStateSelect id={`${id}-l4`} label={`Entity graph for ${name}`} value={policy.layer4Enabled} disabled={disabled || !llmOn} onChange={(v) => save({ layer4Enabled: v })} />
      </TableCell>
      <TableCell align="end">
        {confirming ? (
          <div className="flex gap-xs justify-end">
            <Button intent="secondary" disabled={disabled} onClick={() => { setConfirming(false); onRemove(policy.source, policy.containerKey); }}>
              Confirm remove
            </Button>
            <Button intent="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button intent="secondary" disabled={disabled} aria-label={`Remove policy for ${name}`} onClick={() => setConfirming(true)}>
            Remove
          </Button>
        )}
      </TableCell>
    </TableRow>
  );
}

function AddPolicyForm({ disabled, truncated, saving, saveError, stampedContainers, healthContainerKeys, onSave }: { disabled: boolean; truncated: boolean; saving: boolean; saveError: string | null; stampedContainers: StampedContainerDto[]; healthContainerKeys: string[]; onSave: IndexingPolicyPanelProps["onSave"] }) {
  const [source, setSource] = useState<string>("code");
  const [key, setKey] = useState("");
  const [llm, setLlm] = useState<"off" | "on">("off");
  const trimmed = key.trim();
  const suggestions = [...new Set([...stampedContainers.filter((c) => c.source === source).map((c) => c.containerKey), ...healthContainerKeys])];

  // The PUT merges, so only the LLM field is sent; an existing row's layer 2/4 overrides are kept server-side.
  const submitted = useRef(false);
  useEffect(() => {
    // Clear the key only once the save finished without error.
    if (submitted.current && !saving) {
      submitted.current = false;
      if (saveError === null) setKey("");
    }
  }, [saving, saveError]);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (trimmed === "") return;
    submitted.current = true;
    onSave(source, trimmed, { llmEnrichment: llm === "on" });
  }

  return (
    <form onSubmit={handleSubmit} noValidate aria-label="Add container policy">
      <Stack gap="sm">
        <Heading size="lg" as="h2">
          Add a container policy
        </Heading>
        <Text tone="muted">Containers already indexed appear in the list above. Only use this form for one that has not been synced yet: pick the source type, then type its name, such as a repository name or a Confluence space key.</Text>
        <Field>
          <FieldLabel id="add-source-label">Source</FieldLabel>
          <div className="relative inline-block">
            <Select id="add-source" aria-labelledby="add-source-label" value={source} disabled={disabled} onChange={(e) => setSource(e.target.value)}>
              {SOURCES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </Select>
            <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
          </div>
        </Field>
        <Field>
          <FieldLabel id="add-key-label">Container key</FieldLabel>
          <Input id="add-key" aria-labelledby="add-key-label" aria-describedby="add-key-hint" list="add-key-suggestions" type="text" value={key} disabled={disabled} onChange={(e) => setKey(e.target.value)} />
          <datalist id="add-key-suggestions">
            {suggestions.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
          <FieldHint id="add-key-hint">
            The name of the repository, space or channel exactly as it is set on its connector (for webhooks, the container ID). Matching is case-sensitive, with no partial or prefix matching. A name that matches nothing silently falls back to the default above.
            {truncated ? " Suggestions list only the first 200 containers; type the key if yours is not shown." : ""}
          </FieldHint>
        </Field>
        <Field>
          <FieldLabel id="add-llm-label">LLM enrichment</FieldLabel>
          <div className="relative inline-block">
            <Select id="add-llm" aria-labelledby="add-llm-label" value={llm} disabled={disabled} onChange={(e) => setLlm(e.target.value as "off" | "on")}>
              <option value="off">Off</option>
              <option value="on">On</option>
            </Select>
            <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
          </div>
        </Field>
        <div>
          <Button type="submit" intent="primary" disabled={disabled || trimmed === ""}>
            Add policy
          </Button>
        </div>
      </Stack>
    </form>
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
      <Select id={`${id}-select`} aria-label={label} aria-describedby={`${id}-hint`} value={current} disabled={disabled} onChange={(e) => onChange(e.target.value === "inherit" ? null : e.target.value === "on")}>
        <option value="inherit">Inherit</option>
        <option value="on">On</option>
        <option value="off">Off</option>
      </Select>
      <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
      <Text size="xs" tone="muted" id={`${id}-hint`}>
        {value === null ? "Inherit follows the tenant/source default" : value ? "Explicitly on" : "Explicitly off"}
      </Text>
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
