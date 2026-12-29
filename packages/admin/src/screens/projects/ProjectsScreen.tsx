// Projects screen (plan-project-onboarding.md Phase 7): list + Add wizard + detail, switched by local state (the admin
// router is exact-pathname only). A 404 from the list means the server runs with PROJECTS_ENABLED off.
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  Alert,
  Badge,
  Button,
  EmptyState,
  EmptyStateDescription,
  EmptyStateTitle,
  Heading,
  Skeleton,
  Stack,
  Table,
  TableCell,
  TableCellHead,
  TableHead,
  TableRow,
  Text,
  Toast,
  ToastTitle,
} from "@knowhow/ui";

import { ApiHttpError, getSession, listProjects, type ApiClientDeps, type ProjectDto } from "../../api/client";
import { describeApiError } from "../../lib/describe-api-error.js";
import { AddProjectWizard } from "./AddProjectWizard";
import { ProjectDetailScreen } from "./ProjectDetailScreen";
import { policySummary } from "./project-labels";

const TOAST_DURATION_MS = 5_000;

export interface ProjectsScreenProps {
  apiDeps?: ApiClientDeps;
}

type View = { kind: "list" } | { kind: "add" } | { kind: "detail"; id: string };

export function ProjectsScreen({ apiDeps = {} }: ProjectsScreenProps) {
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [credentialedSources, setCredentialedSources] = useState<{ confluence: boolean; slack: boolean; github: boolean } | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [disabledOnServer, setDisabledOnServer] = useState(false);
  const [view, setView] = useState<View>({ kind: "list" });
  const [toast, setToast] = useState<string | null>(null);
  const [descending, setDescending] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [session, list] = await Promise.all([getSession(apiDeps), listProjects(apiDeps)]);
      setIsAdmin(session.role === "admin");
      setCredentialedSources(session.credentialedSources);
      setProjects(list.projects);
    } catch (cause) {
      if (cause instanceof ApiHttpError && cause.status === 404) setDisabledOnServer(true);
      else setError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => { setToast(null); }, TOAST_DURATION_MS);
    return () => { clearTimeout(t); };
  }, [toast]);

  const sorted = useMemo(() => [...projects].sort((a, b) => (descending ? -1 : 1) * a.name.localeCompare(b.name)), [projects, descending]);
  const replace = (p: ProjectDto) => setProjects((all) => all.map((x) => (x.id === p.id ? p : x)));

  const toastEl = (
    <div aria-live="polite">
      {toast ? (
        <Toast tone="success" role="status">
          <ToastTitle>{toast}</ToastTitle>
        </Toast>
      ) : null}
    </div>
  );

  if (view.kind === "add") {
    return (
      <Stack gap="lg" className="max-w-6xl mx-auto py-lg px-sm">
        <Heading size="xl" as="h1">
          Add project
        </Heading>
        <AddProjectWizard
          apiDeps={apiDeps}
          credentialedSources={credentialedSources}
          onCancel={() => { setView({ kind: "list" }); }}
          onCreated={(p) => {
            setProjects((all) => [...all, p]);
            setToast(`Project ${p.name} created. It starts syncing on the next cycle.`);
            setView({ kind: "list" });
          }}
        />
      </Stack>
    );
  }

  const selected = view.kind === "detail" ? projects.find((p) => p.id === view.id) : undefined;
  if (selected) {
    return (
      <Stack gap="lg" className="max-w-6xl mx-auto py-lg px-sm">
        {toastEl}
        <ProjectDetailScreen
          project={selected}
          isAdmin={isAdmin}
          apiDeps={apiDeps}
          onUpdated={replace}
          onMessage={setToast}
          onBack={() => { setView({ kind: "list" }); }}
          onDeleted={(message) => {
            setProjects((all) => all.filter((p) => p.id !== selected.id));
            setToast(message);
            setView({ kind: "list" });
          }}
        />
      </Stack>
    );
  }

  return (
    <Stack gap="lg" className="max-w-6xl mx-auto py-lg px-sm">
      <div className="flex items-center justify-between">
        <Heading size="xl" as="h1">
          Projects
        </Heading>
        {isAdmin && !disabledOnServer ? (
          <Button type="button" intent="primary" onClick={() => { setView({ kind: "add" }); }}>
            Add project
          </Button>
        ) : null}
      </div>
      {toastEl}

      {loading ? (
        <Stack gap="xs" aria-label="Loading projects">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </Stack>
      ) : null}

      {disabledOnServer ? (
        <Alert tone="info" role="status">
          <Text>Projects are not enabled on this server. Ask your operator to turn on PROJECTS_ENABLED.</Text>
        </Alert>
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

      {!loading && !error && !disabledOnServer && projects.length === 0 ? (
        <EmptyState>
          <EmptyStateTitle>No projects yet</EmptyStateTitle>
          <EmptyStateDescription>{isAdmin ? "Add a project to start indexing a code repository." : "An admin can add a project."}</EmptyStateDescription>
        </EmptyState>
      ) : null}

      {!loading && projects.length > 0 ? (
        <Table>
          <TableHead>
            <TableRow>
              <TableCellHead aria-sort={descending ? "descending" : "ascending"}>
                <button type="button" onClick={() => { setDescending((d) => !d); }}>
                  Name {descending ? "(Z-A)" : "(A-Z)"}
                </button>
              </TableCellHead>
              <TableCellHead>Status</TableCellHead>
              <TableCellHead>Sources</TableCellHead>
              <TableCellHead>Indexing</TableCellHead>
            </TableRow>
          </TableHead>
          <tbody>
            {sorted.map((p) => (
              <TableRow key={p.id}>
                <TableCell>
                  <button type="button" onClick={() => { setView({ kind: "detail", id: p.id }); }}>
                    {p.name}
                  </button>
                </TableCell>
                <TableCell>
                  <Badge tone={p.status === "active" ? "success" : "neutral"}>{p.status === "active" ? "Active" : "Disabled"}</Badge>
                </TableCell>
                <TableCell>{p.sources.length}</TableCell>
                <TableCell>{policySummary(p.policy)}</TableCell>
              </TableRow>
            ))}
          </tbody>
        </Table>
      ) : null}
    </Stack>
  );
}
