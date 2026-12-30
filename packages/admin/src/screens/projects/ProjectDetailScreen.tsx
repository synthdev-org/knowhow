// Project detail (plan-project-onboarding.md Phase 7): rename, policy, per-source LLM override, Sync now, disable, delete
// with an explicit purge confirm. Members see everything read-only (server CASL is the real gate).
import { useRef, useState } from "react";

import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Field,
  FieldLabel,
  Heading,
  Input,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  ModalPanel,
  Select,
  SelectChevron,
  Stack,
  Table,
  TableCell,
  TableCellHead,
  TableHead,
  TableRow,
  Text,
} from "@knowhow/ui";

import {
  deleteProject,
  disableProject,
  replaceProjectSourceCredential,
  retryConnectorSync,
  setProjectSourcePolicy,
  updateProject,
  type ApiClientDeps,
  type ProjectDto,
  type ProjectSourceDto,
} from "../../api/client";
import { describeApiError } from "../../lib/describe-api-error.js";
import { useModalFocusTrap } from "../../lib/use-modal-focus-trap.js";
import { describeRuntimeStatus, policySummary, projectInstanceKey } from "./project-labels";

export interface ProjectDetailScreenProps {
  project: ProjectDto;
  isAdmin: boolean;
  apiDeps?: ApiClientDeps;
  onUpdated: (project: ProjectDto) => void;
  onDeleted: (message: string) => void;
  onBack: () => void;
  onMessage: (message: string) => void;
}

type Tri = "inherit" | "on" | "off";

export function ProjectDetailScreen({ project, isAdmin, apiDeps = {}, onUpdated, onDeleted, onBack, onMessage }: ProjectDetailScreenProps) {
  const [name, setName] = useState(project.name);
  const [llm, setLlm] = useState(project.policy.llmEnrichment);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [purge, setPurge] = useState(false);
  // Phase 8: the one source whose credential is being replaced, and the pasted value (held here only, never shown back).
  const [replacing, setReplacing] = useState<string | null>(null);
  const [newToken, setNewToken] = useState("");

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  }

  const save = () =>
    run(async () => {
      const { project: updated } = await updateProject(project.id, { name: name.trim(), policy: { ...project.policy, llmEnrichment: llm } }, apiDeps);
      onUpdated(updated);
      onMessage("Project saved.");
    });
  const disable = () =>
    run(async () => {
      const { project: updated } = await disableProject(project.id, apiDeps);
      onUpdated(updated);
      onMessage("Project disabled. Indexed data is kept.");
    });
  const remove = () =>
    run(async () => {
      await deleteProject(project.id, purge, apiDeps);
      onDeleted(purge ? "Project deleted and its indexed data purged." : "Project deleted. Indexed data is kept.");
    });
  const syncNow = (s: ProjectSourceDto) =>
    run(async () => {
      await retryConnectorSync(projectInstanceKey(project.id, s.source), s.containerKey, apiDeps);
      onMessage(`Sync requested for ${s.containerKey}.`);
    });
  const replaceCredential = (s: ProjectSourceDto) =>
    run(async () => {
      await replaceProjectSourceCredential(project.id, s.id, newToken.trim(), apiDeps);
      setReplacing(null);
      setNewToken("");
      onMessage(`Credential for ${s.containerKey} replaced.`);
    });
  const override = (s: ProjectSourceDto, value: Tri) =>
    run(async () => {
      await setProjectSourcePolicy(project.id, s.id, { llmEnrichment: value === "inherit" ? null : value === "on" }, apiDeps);
      onMessage(`LLM setting for ${s.containerKey} saved.`);
    });

  return (
    <Stack gap="lg">
      <div className="flex items-center gap-sm">
        <Button type="button" intent="ghost" onClick={onBack}>
          Back to projects
        </Button>
        <Heading size="xl" as="h1">
          {project.name}
        </Heading>
        <Badge tone={project.status === "active" ? "success" : "neutral"}>{project.status === "active" ? "Active" : "Disabled"}</Badge>
      </div>

      {error ? (
        <Alert tone="danger" role="alert">
          <Text>{error}</Text>
        </Alert>
      ) : null}

      <Field>
        <FieldLabel>
          <label htmlFor="project-name">Project name</label>
        </FieldLabel>
        <Input id="project-name" value={name} disabled={!isAdmin || busy} onChange={(e) => { setName(e.target.value); }} />
      </Field>
      <Field>
        <FieldLabel>
          <label htmlFor="project-llm">LLM enrichment ({policySummary(project.policy)})</label>
        </FieldLabel>
        <div className="relative inline-block">
          <Select id="project-llm" value={llm ? "on" : "off"} disabled={!isAdmin || busy} onChange={(e) => { setLlm(e.target.value === "on"); }}>
            <option value="off">Off - content stays on your server</option>
            <option value="on">On - content may be sent to the LLM provider</option>
          </Select>
          <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
        </div>
      </Field>

      <Heading size="lg" as="h2">
        Sources
      </Heading>
      <Table>
        <TableHead>
          <TableRow>
            <TableCellHead>Source</TableCellHead>
            <TableCellHead>Status</TableCellHead>
            <TableCellHead>LLM override</TableCellHead>
            <TableCellHead align="end">Actions</TableCellHead>
          </TableRow>
        </TableHead>
        <tbody>
          {project.sources.map((s) => {
            const status = describeRuntimeStatus(s);
            return (
              <TableRow key={s.id}>
                <TableCell>
                  <Text>{s.containerKey}</Text>
                  <Text size="xs" tone="muted">
                    {s.source}, trust tier {s.trustTier}, {s.sensitivity}
                  </Text>
                  {s.hasCredential ? (
                    <Text size="xs" tone="muted">
                      Credential saved
                    </Text>
                  ) : null}
                  {replacing === s.id ? (
                    <Field>
                      <FieldLabel>
                        <label htmlFor={`cred-${s.id}`}>New access token for {s.containerKey}</label>
                      </FieldLabel>
                      <Input id={`cred-${s.id}`} type="password" autoComplete="off" value={newToken} disabled={busy} onChange={(e) => { setNewToken(e.target.value); }} />
                      <div className="flex gap-xs">
                        <Button type="button" intent="primary" disabled={busy || newToken.trim() === ""} onClick={() => { void replaceCredential(s); }}>
                          Save token
                        </Button>
                        <Button type="button" intent="ghost" disabled={busy} onClick={() => { setReplacing(null); setNewToken(""); }}>
                          Cancel
                        </Button>
                      </div>
                    </Field>
                  ) : null}
                  {s.mirror ? (
                    <Text size="xs" tone="muted">
                      {s.mirror.stale
                        ? `Showing the last good copy${s.mirror.fetchedAt ? ` from ${new Date(s.mirror.fetchedAt).toLocaleString()}` : ""}. ${s.mirror.reason ?? ""}`
                        : `Copy of the repository fetched ${s.mirror.fetchedAt ? new Date(s.mirror.fetchedAt).toLocaleString() : "just now"}`}
                    </Text>
                  ) : null}
                </TableCell>
                <TableCell>
                  <Badge tone={status.tone}>{status.label}</Badge>
                </TableCell>
                <TableCell>
                  <div className="relative inline-block">
                    <Select aria-label={`LLM override for ${s.containerKey}`} defaultValue="inherit" disabled={!isAdmin || busy} onChange={(e) => { void override(s, e.target.value as Tri); }}>
                      <option value="inherit">Inherit project</option>
                      <option value="on">On</option>
                      <option value="off">Off</option>
                    </Select>
                    <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
                  </div>
                </TableCell>
                <TableCell align="end">
                  {isAdmin && s.hasCredential ? (
                    <Button type="button" intent="secondary" disabled={busy} aria-label={`Replace credential for ${s.containerKey}`} onClick={() => { setReplacing(s.id); setNewToken(""); }}>
                      Replace credential
                    </Button>
                  ) : null}
                  <Button type="button" intent="secondary" disabled={!isAdmin || busy || s.status !== "active"} onClick={() => { void syncNow(s); }}>
                    Sync now
                  </Button>
                </TableCell>
              </TableRow>
            );
          })}
        </tbody>
      </Table>

      {isAdmin ? (
        <div className="flex gap-xs">
          <Button type="button" intent="primary" disabled={busy || name.trim() === ""} onClick={() => { void save(); }}>
            Save changes
          </Button>
          <Button type="button" intent="secondary" disabled={busy || project.status !== "active"} onClick={() => { void disable(); }}>
            Disable project
          </Button>
          <Button type="button" intent="secondary" disabled={busy} onClick={() => { setConfirmDelete(true); }}>
            Delete project
          </Button>
        </div>
      ) : null}

      {confirmDelete ? (
        <DeleteModal
          name={project.name}
          purge={purge}
          busy={busy}
          onPurge={setPurge}
          onCancel={() => {
            setConfirmDelete(false);
            setPurge(false);
          }}
          onConfirm={() => { void remove(); }}
        />
      ) : null}
    </Stack>
  );
}

function DeleteModal({ name, purge, busy, onPurge, onCancel, onConfirm }: { name: string; purge: boolean; busy: boolean; onPurge: (v: boolean) => void; onCancel: () => void; onConfirm: () => void }) {
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef, onCancel);
  return (
    <Modal>
      <ModalOverlay />
      <ModalPanel role="dialog" aria-modal="true" aria-labelledby="delete-project-title">
        <div ref={panelRef}>
          <ModalHeader>
            <Heading size="lg" as="h2" id="delete-project-title">
              Delete {name}?
            </Heading>
          </ModalHeader>
          <ModalBody>
            <Stack gap="sm">
              <Text>The project and its sources are removed and syncing stops. Documents already indexed stay searchable unless you purge them.</Text>
              <label className="flex items-center gap-xs">
                <Checkbox checked={purge} onChange={(e) => { onPurge(e.target.checked); }} />
                <Text>Also permanently delete all indexed data from this project</Text>
              </label>
              {purge ? (
                <Alert tone="danger" role="alert">
                  <Text>Purging cannot be undone. Data can only be restored from a backup.</Text>
                </Alert>
              ) : null}
            </Stack>
          </ModalBody>
          <ModalFooter>
            <Button type="button" intent="secondary" onClick={onCancel} disabled={busy}>
              Cancel
            </Button>
            <Button type="button" intent="primary" onClick={onConfirm} disabled={busy}>
              {purge ? "Delete and purge" : "Delete project"}
            </Button>
          </ModalFooter>
        </div>
      </ModalPanel>
    </Modal>
  );
}
