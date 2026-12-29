// Add-project wizard (plan-project-onboarding.md Phase 7): five steps driven by the pure `wizardReducer`. Presentation +
// the two calls it owns (repo discovery, create). Keyboard-only: native controls, one form, Enter advances, focus moves
// to the step heading on every step change, and the error summary links to the field that failed.
import { useEffect, useReducer, useRef, useState, type FormEvent } from "react";

import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Field,
  FieldError,
  FieldHint,
  FieldLabel,
  Heading,
  Input,
  Radio,
  Select,
  SelectChevron,
  Skeleton,
  Stack,
  Steps,
  StepsConnector,
  StepsLabel,
  StepsMarker,
  StepsStep,
  Text,
  Textarea,
} from "@knowhow/ui";

import {
  ApiHttpError,
  createProject,
  getRepoCandidates,
  listGithubConnections,
  listGithubRepositories,
  startGithubConnection,
  type ApiClientDeps,
  type ListGithubConnectionsResponse,
  type ProjectDto,
  type RepoCandidatesResponse,
} from "../../api/client";
import { describeApiError } from "../../lib/describe-api-error.js";
import { buildCreateRequest, CREDENTIALED_LABELS, describeTarget, describeDataEgress, initialWizardState, WIZARD_STEPS, wizardReducer, type WizardStepNumber } from "./wizard-reducer";

/** Discovery spinner appears only after this long (perceived performance). */
const SPINNER_DELAY_MS = 300;
const EMPTY_DISCOVERY = "No repositories found under your allowed roots. Ask your operator to configure CONNECTORS_CODE_ROOTS.";

export interface AddProjectWizardProps {
  apiDeps?: ApiClientDeps;
  /** From `GET /session`: which credentialed source types this server offers. Absent = none (radios stay "Coming soon"). */
  credentialedSources?: { confluence: boolean; slack: boolean; github: boolean };
  onCreated: (project: ProjectDto) => void;
  onCancel: () => void;
}

function Choice({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: React.ReactNode }) {
  return (
    <Field>
      <FieldLabel>
        <label htmlFor={id}>{label}</label>
      </FieldLabel>
      {children}
      {hint ? <FieldHint id={`${id}-hint`}>{hint}</FieldHint> : null}
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </Field>
  );
}

export function AddProjectWizard({ apiDeps = {}, credentialedSources, onCreated, onCancel }: AddProjectWizardProps) {
  const [state, dispatch] = useReducer(wizardReducer, initialWizardState);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [repos, setRepos] = useState<RepoCandidatesResponse | null>(null);
  const [discovery, setDiscovery] = useState<"idle" | "loading" | "error">("idle");
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [showSpinner, setShowSpinner] = useState(false);
  // GitHub (Phases 7B/7D): undefined until loaded; null = the feature is off or unreachable (the choice stays disabled).
  const [github, setGithub] = useState<ListGithubConnectionsResponse | null | undefined>(undefined);
  const [githubRepos, setGithubRepos] = useState<Array<{ owner: string; name: string; defaultBranch: string }> | null>(null);
  const [githubNote, setGithubNote] = useState<string | null>(null);
  const [account, setAccount] = useState({ login: "", type: "organization" as "organization" | "user" });
  const headingRef = useRef<HTMLDivElement>(null);
  const discoveryStarted = useRef(false);

  useEffect(() => {
    headingRef.current?.focus();
  }, [state.step]);

  // Cached for the wizard's lifetime: entering step 3 again never re-walks the filesystem.
  function loadRepos() {
    discoveryStarted.current = true;
    setDiscovery("loading");
    setDiscoveryError(null);
    getRepoCandidates(apiDeps)
      .then((r) => {
        setRepos(r);
        setDiscovery("idle");
      })
      .catch((cause: unknown) => {
        setDiscoveryError(describeApiError(cause));
        setDiscovery("error");
      });
  }
  useEffect(() => {
    if (state.step === 3 && state.origin === "local" && !discoveryStarted.current) loadRepos();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, state.origin]);
  useEffect(() => {
    if (state.step !== 3 || github !== undefined) return;
    listGithubConnections(apiDeps).then(setGithub, () => { setGithub(null); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step]);
  // The repo picker: the repositories the chosen connection can reach (fetched on demand, never cached across connections).
  useEffect(() => {
    setGithubRepos(null);
    if (state.origin !== "github" || state.githubAuth !== "app" || state.connectionId === "") return;
    let live = true;
    listGithubRepositories(state.connectionId, apiDeps).then(
      (r) => live && setGithubRepos(r.repositories),
      (cause: unknown) => live && setGithubNote(describeApiError(cause)),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.origin, state.githubAuth, state.connectionId]);
  useEffect(() => {
    if (discovery !== "loading") {
      setShowSpinner(false);
      return;
    }
    const timer = setTimeout(() => { setShowSpinner(true); }, SPINNER_DELAY_MS);
    return () => { clearTimeout(timer); };
  }, [discovery]);

  async function submit() {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const { project } = await createProject(buildCreateRequest(state), apiDeps);
      onCreated(project);
    } catch (cause) {
      if (cause instanceof ApiHttpError && cause.status === 400 && cause.body?.field) {
        dispatch({ type: "serverError", field: cause.body.field, message: "The server rejected this value. Check it and try again." });
      } else {
        setSubmitError(describeApiError(cause));
      }
    } finally {
      setSubmitting(false);
    }
  }

  // Registering the app on GitHub: the server hands back a one-time form; posting it from the browser is how GitHub's
  // manifest flow works (the page then returns here through the callback). The install step is a plain redirect.
  async function connectGithub() {
    setGithubNote(null);
    try {
      const started = await startGithubConnection({ accountLogin: account.login.trim(), accountType: account.type }, apiDeps);
      if (started.step === "install") {
        window.location.assign(started.installUrl);
        return;
      }
      const form = document.createElement("form");
      form.method = "post";
      form.action = started.postUrl;
      const field = document.createElement("input");
      field.type = "hidden";
      field.name = "manifest";
      field.value = started.manifest;
      form.appendChild(field);
      document.body.appendChild(form);
      form.submit();
    } catch (cause) {
      setGithubNote(describeApiError(cause));
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (state.step < 5) dispatch({ type: "next" });
    else void submit();
  }

  const set = <K extends Parameters<typeof dispatch>[0] extends infer A ? (A extends { type: "set"; field: infer F } ? F : never) : never>(field: K, value: unknown) => {
    dispatch({ type: "set", field, value } as never);
  };
  const errorEntries = Object.entries(state.errors);
  const err = (f: string) => state.errors[f];
  const described = (f: string, hint?: boolean) => [hint ? `wiz-${f}-hint` : "", err(f) ? `wiz-${f}-error` : ""].filter(Boolean).join(" ") || undefined;

  const commonFields = (
    <>
            <Choice id="wiz-scopes" label="Scopes (optional)" hint="Comma-separated labels used to narrow searches." error={err("scopes")}>
              <Input id="wiz-scopes" value={state.scopes} aria-describedby={described("scopes", true)} onChange={(e) => { set("scopes", e.target.value); }} />
            </Choice>
            <Choice id="wiz-trust" label="Trust tier">
              <div className="relative inline-block">
                <Select id="wiz-trust" value={String(state.trustTier)} onChange={(e) => { set("trustTier", Number(e.target.value)); }}>
                  <option value="1">1 - highest</option>
                  <option value="2">2 - standard</option>
                  <option value="3">3 - lowest</option>
                </Select>
                <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
              </div>
            </Choice>
            <Choice id="wiz-sensitivity" label="Sensitivity">
              <div className="relative inline-block">
                <Select id="wiz-sensitivity" value={state.sensitivity} onChange={(e) => { set("sensitivity", e.target.value); }}>
                  {["public", "internal", "restricted", "confidential"].map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </Select>
                <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
              </div>
            </Choice>
    </>
  );
  const credentialed = state.sourceType !== "code" && state.sourceType !== null ? state.sourceType : null;

  return (
    <form onSubmit={(e) => { void handleSubmit(e); }} noValidate aria-label="Add project" className="max-w-3xl">
      <Stack gap="lg">
        <Steps aria-label="Progress">
          {WIZARD_STEPS.map((label, i) => {
            const n = (i + 1) as WizardStepNumber;
            const s = n < state.step ? "done" : n === state.step ? "active" : "upcoming";
            return (
              <StepsStep key={label} state={s} aria-current={n === state.step ? "step" : undefined} style={s === "upcoming" ? { color: "var(--ds-color-semantic-muted)" } : undefined}>
                <StepsMarker state={s}>{n}</StepsMarker>
                <StepsLabel>{label}</StepsLabel>
                {i < WIZARD_STEPS.length - 1 ? <StepsConnector /> : null}
              </StepsStep>
            );
          })}
        </Steps>

        <div ref={headingRef} tabIndex={-1} data-testid="step-focus">
          <Heading size="lg" as="h2">{`Step ${state.step} of 5: ${WIZARD_STEPS[state.step - 1]}`}</Heading>
        </div>

        {errorEntries.length > 0 ? (
          <Alert tone="danger" role="alert">
            <Stack gap="2xs">
              <Text>Fix these before continuing:</Text>
              <ul>
                {errorEntries.map(([field, message]) => (
                  <li key={field}>
                    <a href={`#wiz-${field}`}>{message}</a>
                  </li>
                ))}
              </ul>
            </Stack>
          </Alert>
        ) : null}
        {submitError ? (
          <Alert tone="danger" role="alert">
            <Text>{submitError}</Text>
          </Alert>
        ) : null}

        {state.step === 1 ? (
          <Choice id="wiz-name" label="Project name" error={err("name")}>
            <Input id="wiz-name" value={state.name} aria-invalid={err("name") ? true : undefined} aria-describedby={described("name")} onChange={(e) => { set("name", e.target.value); }} />
          </Choice>
        ) : null}

        {state.step === 2 ? (
          <fieldset aria-describedby={err("sourceType") ? "wiz-sourceType" : undefined}>
            <legend>Source type</legend>
            <Stack gap="xs">
              <label className="flex items-center gap-xs">
                <Radio name="sourceType" id="wiz-sourceType" checked={state.sourceType === "code"} onChange={() => { set("sourceType", "code"); }} />
                <Text>Code (a git repository)</Text>
              </label>
              {(["confluence", "slack", "github"] as const).map((t) => {
                const on = credentialedSources?.[t] === true;
                return (
                  <label key={t} className="flex items-center gap-xs">
                    <Radio name="sourceType" disabled={!on} checked={state.sourceType === t} onChange={() => { set("sourceType", t); }} />
                    <Text tone={on ? "default" : "muted"}>{CREDENTIALED_LABELS[t]}</Text>
                    {on ? null : <Badge tone="neutral">Coming soon</Badge>}
                  </label>
                );
              })}
            </Stack>
          </fieldset>
        ) : null}

        {state.step === 3 && state.sourceType === "code" ? (
          <Stack gap="md">
            <fieldset>
              <legend>Where is the code</legend>
              <Stack gap="xs">
                <label className="flex items-center gap-xs">
                  <Radio name="origin" checked={state.origin === "local"} onChange={() => { set("origin", "local"); }} />
                  <Text>Local folder</Text>
                </label>
                <label className="flex items-center gap-xs">
                  <Radio name="origin" checked={state.origin === "github"} disabled={!github || (!github.appEnabled && !github.patEnabled)} onChange={() => { set("origin", "github"); set("githubAuth", github?.appEnabled ? "app" : "pat"); }} />
                  <Text tone={github && (github.appEnabled || github.patEnabled) ? "default" : "muted"}>GitHub</Text>
                  {github && (github.appEnabled || github.patEnabled) ? null : <Badge tone="neutral">{github === undefined ? "Checking" : "Not enabled on this server"}</Badge>}
                </label>
              </Stack>
            </fieldset>

            <div aria-live="polite" hidden={state.origin !== "local"}>
              {discovery === "loading" && showSpinner ? <Text tone="muted">Looking for repositories...</Text> : null}
              {discovery === "loading" && !showSpinner ? <Skeleton className="h-10 w-full" aria-hidden="true" /> : null}
              {discovery === "error" ? (
                <Alert tone="danger" role="alert">
                  <Stack gap="2xs">
                    <Text>{discoveryError}</Text>
                    <Button type="button" intent="secondary" onClick={loadRepos}>
                      Retry
                    </Button>
                  </Stack>
                </Alert>
              ) : null}
              {discovery === "idle" && repos && repos.repos.length === 0 ? <Alert tone="warning"><Text>{EMPTY_DISCOVERY}</Text></Alert> : null}
            </div>

            {state.origin === "local" && repos && repos.repos.length > 0 ? (
              <Choice id="wiz-repo" label="Repository found on your server" hint={repos.truncated ? "Only the first repositories are listed; type the folder below if yours is missing." : undefined}>
                <div className="relative inline-block">
                  <Select id="wiz-repo" value={repos.repos.some((r) => r.path === state.path) ? state.path : ""} onChange={(e) => {
                    const r = repos.repos.find((x) => x.path === e.target.value);
                    if (r) {
                      set("path", r.path);
                      set("branch", r.currentBranch ?? "");
                    }
                  }}>
                    <option value="">Choose a repository</option>
                    {repos.repos.map((r) => (
                      <option key={r.path} value={r.path}>
                        {r.name}
                      </option>
                    ))}
                  </Select>
                  <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
                </div>
              </Choice>
            ) : null}

            {state.origin === "github" && github ? (
              <Stack gap="md">
                {github.appEnabled && github.patEnabled ? (
                  <fieldset>
                    <legend>How should knowhow read it</legend>
                    <Stack gap="xs">
                      <label className="flex items-center gap-xs">
                        <Radio name="githubAuth" checked={state.githubAuth === "app"} onChange={() => { set("githubAuth", "app"); }} />
                        <Text>GitHub App (recommended)</Text>
                      </label>
                      <label className="flex items-center gap-xs">
                        <Radio name="githubAuth" checked={state.githubAuth === "pat"} onChange={() => { set("githubAuth", "pat"); }} />
                        <Text>Fine-grained token</Text>
                      </label>
                    </Stack>
                  </fieldset>
                ) : null}
                {state.githubAuth === "app" && github.appEnabled ? (
                  <Stack gap="sm">
                    {github.connections.filter((c) => c.status === "connected").length > 0 ? (
                      <Choice id="wiz-connection" label="GitHub account" error={err("connection")}>
                        <div className="relative inline-block">
                          <Select id="wiz-connection" value={state.connectionId} onChange={(e) => { set("connectionId", e.target.value); set("githubRepo", ""); }}>
                            <option value="">Choose an account</option>
                            {github.connections.filter((c) => c.status === "connected").map((c) => (
                              <option key={c.id} value={c.id}>{c.accountLogin}</option>
                            ))}
                          </Select>
                          <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
                        </div>
                      </Choice>
                    ) : null}
                    {githubRepos ? (
                      <Choice id="wiz-github-repo" label="Repository" error={err("repo")}>
                        <div className="relative inline-block">
                          <Select id="wiz-github-repo" value={state.githubRepo} onChange={(e) => {
                            const r = githubRepos.find((x) => `${x.owner}/${x.name}` === e.target.value);
                            set("githubRepo", e.target.value);
                            if (r) set("branch", r.defaultBranch);
                          }}>
                            <option value="">Choose a repository</option>
                            {githubRepos.map((r) => (
                              <option key={`${r.owner}/${r.name}`} value={`${r.owner}/${r.name}`}>{r.owner}/{r.name}</option>
                            ))}
                          </Select>
                          <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">▾</SelectChevron>
                        </div>
                      </Choice>
                    ) : null}
                    <fieldset>
                      <legend>{github.connections.length > 0 ? "Add another account or organisation" : "Connect GitHub"}</legend>
                      <Stack gap="xs">
                        <Choice id="wiz-account" label="Account or organisation name" hint="You must own it on GitHub. knowhow gets read-only access to the repositories you pick, nothing else.">
                          <Input id="wiz-account" value={account.login} onChange={(e) => { setAccount({ ...account, login: e.target.value }); }} />
                        </Choice>
                        <label className="flex items-center gap-xs">
                          <Checkbox checked={account.type === "user"} onChange={(e) => { setAccount({ ...account, type: e.target.checked ? "user" : "organization" }); }} />
                          <Text>This is a personal account, not an organisation</Text>
                        </label>
                        <div>
                          <Button type="button" intent="secondary" disabled={account.login.trim() === ""} onClick={() => { void connectGithub(); }}>
                            Connect on GitHub
                          </Button>
                        </div>
                      </Stack>
                    </fieldset>
                  </Stack>
                ) : null}
                {state.githubAuth === "pat" && github.patEnabled ? (
                  <Stack gap="sm">
                    <Alert tone="info"><Text>The GitHub App is the safer choice: its access is narrowed per fetch and never expires on you. Use a token only when you cannot install an app. Create a fine-grained token limited to this one repository with read-only Contents access.</Text></Alert>
                    <Choice id="wiz-github-repo-text" label="Repository (owner/name)" error={err("repo")}>
                      <Input id="wiz-github-repo-text" value={state.githubRepo} aria-invalid={err("repo") ? true : undefined} onChange={(e) => { set("githubRepo", e.target.value); }} />
                    </Choice>
                    <Choice id="wiz-token" label="Fine-grained token" hint="Stored encrypted and never shown again. Paste a new one later to replace it." error={err("token")}>
                      <Input id="wiz-token" type="password" autoComplete="off" value={state.patToken} aria-invalid={err("token") ? true : undefined} aria-describedby={described("token", true)} onChange={(e) => { set("patToken", e.target.value); }} />
                    </Choice>
                  </Stack>
                ) : null}
                {githubNote ? <Alert tone="danger" role="alert"><Text>{githubNote}</Text></Alert> : null}
              </Stack>
            ) : null}

            {state.origin === "local" ? (
            <Choice id="wiz-path" label="Folder path" hint="Must be inside an allowed root." error={err("path")}>
              <Input id="wiz-path" value={state.path} aria-invalid={err("path") ? true : undefined} aria-describedby={described("path", true)} onChange={(e) => { set("path", e.target.value); }} />
            </Choice>
            ) : null}
            <Choice id="wiz-branch" label="Branch (optional)" hint="Defaults to the repository's current branch." error={err("branch")}>
              <Input id="wiz-branch" value={state.branch} aria-describedby={described("branch", true)} onChange={(e) => { set("branch", e.target.value); }} />
            </Choice>
            <Choice id="wiz-include" label="Include globs (optional)" hint="One per line or comma-separated." error={err("include")}>
              <Textarea id="wiz-include" value={state.include} aria-describedby={described("include", true)} onChange={(e) => { set("include", e.target.value); }} />
            </Choice>
            <Choice id="wiz-exclude" label="Exclude globs (optional)" hint="One per line or comma-separated." error={err("exclude")}>
              <Textarea id="wiz-exclude" value={state.exclude} aria-describedby={described("exclude", true)} onChange={(e) => { set("exclude", e.target.value); }} />
            </Choice>
            {commonFields}
          </Stack>
        ) : null}

        {state.step === 3 && credentialed ? (
          <Stack gap="md">
            {credentialed === "github" ? <Alert tone="info"><Text>This indexes the issues and pull requests of a repository. To index its code, go back and choose Code, then GitHub.</Text></Alert> : null}
            {credentialed === "slack" ? (
              <Choice id="wiz-channelId" label="Channel id" hint="Invite the bot to the channel first. Public and private channels only, never direct messages." error={err("channelId")}>
                <Input id="wiz-channelId" value={state.slackChannel} aria-invalid={err("channelId") ? true : undefined} aria-describedby={described("channelId", true)} onChange={(e) => { set("slackChannel", e.target.value); }} />
              </Choice>
            ) : null}
            {credentialed === "github" ? (
              <Choice id="wiz-repo" label="Repository (owner/name)" error={err("repo")}>
                <Input id="wiz-repo" value={state.issuesRepo} aria-invalid={err("repo") ? true : undefined} aria-describedby={described("repo")} onChange={(e) => { set("issuesRepo", e.target.value); }} />
              </Choice>
            ) : null}
            {credentialed === "confluence" ? (
              <Stack gap="md">
                <Choice id="wiz-baseUrl" label="Confluence address" hint="The https address of your site. The token is sent only there." error={err("baseUrl")}>
                  <Input id="wiz-baseUrl" value={state.confluenceBaseUrl} aria-invalid={err("baseUrl") ? true : undefined} aria-describedby={described("baseUrl", true)} onChange={(e) => { set("confluenceBaseUrl", e.target.value); }} />
                </Choice>
                <Choice id="wiz-email" label="Account email (optional)" hint="Needed for Atlassian Cloud. Leave blank for Data Center tokens." error={err("email")}>
                  <Input id="wiz-email" value={state.confluenceEmail} aria-describedby={described("email", true)} onChange={(e) => { set("confluenceEmail", e.target.value); }} />
                </Choice>
                <fieldset>
                  <legend>What to index</legend>
                  <Stack gap="xs">
                    <label className="flex items-center gap-xs">
                      <Radio name="confluenceMode" checked={state.confluenceMode === "space"} onChange={() => { set("confluenceMode", "space"); }} />
                      <Text>A whole space</Text>
                    </label>
                    <label className="flex items-center gap-xs">
                      <Radio name="confluenceMode" checked={state.confluenceMode === "page_subtree"} onChange={() => { set("confluenceMode", "page_subtree"); }} />
                      <Text>A page and its children</Text>
                    </label>
                  </Stack>
                </fieldset>
                {state.confluenceMode === "space" ? (
                  <Choice id="wiz-spaceKey" label="Space key" error={err("spaceKey")}>
                    <Input id="wiz-spaceKey" value={state.spaceKey} aria-invalid={err("spaceKey") ? true : undefined} aria-describedby={described("spaceKey")} onChange={(e) => { set("spaceKey", e.target.value); }} />
                  </Choice>
                ) : (
                  <Choice id="wiz-rootPageId" label="Page id" error={err("rootPageId")}>
                    <Input id="wiz-rootPageId" value={state.rootPageId} aria-invalid={err("rootPageId") ? true : undefined} aria-describedby={described("rootPageId")} onChange={(e) => { set("rootPageId", e.target.value); }} />
                  </Choice>
                )}
              </Stack>
            ) : null}
            <Choice id="wiz-token" label="Access token" hint="Stored encrypted and never shown again. The server checks it once before saving. Paste a new one later to replace it." error={err("token")}>
              <Input id="wiz-token" type="password" autoComplete="off" value={state.credential} aria-invalid={err("token") ? true : undefined} aria-describedby={described("token", true)} onChange={(e) => { set("credential", e.target.value); }} />
            </Choice>
            {commonFields}
          </Stack>
        ) : null}

        {state.step === 4 ? (
          <Stack gap="md">
            <fieldset aria-describedby={err("llm") ? "wiz-llm" : undefined}>
              <legend>LLM enrichment</legend>
              <Stack gap="xs">
                <label className="flex items-center gap-xs">
                  <Radio name="llm" id="wiz-llm" checked={state.llm === false} onChange={() => { set("llm", false); }} />
                  <Text>Off - keep content on my server</Text>
                </label>
                <label className="flex items-center gap-xs">
                  <Radio name="llm" checked={state.llm === true} onChange={() => { set("llm", true); }} />
                  <Text>On - allow sending content to the LLM provider</Text>
                </label>
              </Stack>
            </fieldset>
            {state.llm === true ? (
              <Stack gap="xs">
                <label className="flex items-center gap-xs">
                  <Checkbox checked={state.layer2} onChange={(e) => { set("layer2", e.target.checked); }} />
                  <Text>Propositions (layer 2)</Text>
                </label>
                <label className="flex items-center gap-xs">
                  <Checkbox checked={state.layer4} onChange={(e) => { set("layer4", e.target.checked); }} />
                  <Text>Entity graph (layer 4)</Text>
                </label>
              </Stack>
            ) : null}
            <Alert tone={state.llm ? "warning" : "info"} role="status">
              <Text>{describeDataEgress(state.llm, state.layer2, state.layer4)}</Text>
            </Alert>
          </Stack>
        ) : null}

        {state.step === 5 ? (
          <Stack gap="xs">
            <Text>Name: {state.name.trim()}</Text>
            <Text>
              Source: {credentialed ? `${CREDENTIALED_LABELS[credentialed]}, ${describeTarget(state, credentialed)} (access token saved encrypted)` : `code, ${state.origin === "github" ? `GitHub ${state.githubRepo.trim()} (${state.githubAuth === "app" ? "GitHub App" : "fine-grained token"})` : `local folder ${state.path.trim()}`}`}
              {state.branch.trim() ? ` (branch ${state.branch.trim()})` : ""}
            </Text>
            <Text>Trust tier {state.trustTier}, sensitivity {state.sensitivity}</Text>
            <Alert tone={state.llm ? "warning" : "info"}>
              <Text>{state.llm ? "Content WILL be sent to an LLM. " : "Content will NOT be sent to an LLM. "}{describeDataEgress(state.llm, state.layer2, state.layer4)}</Text>
            </Alert>
          </Stack>
        ) : null}

        <div className="flex gap-xs">
          <Button type="button" intent="ghost" onClick={onCancel} disabled={submitting}>
            Cancel
          </Button>
          {state.step > 1 ? (
            <Button type="button" intent="secondary" onClick={() => { dispatch({ type: "back" }); }} disabled={submitting}>
              Back
            </Button>
          ) : null}
          <Button type="submit" intent="primary" disabled={submitting}>
            {state.step < 5 ? "Next" : submitting ? "Creating..." : "Create project"}
          </Button>
        </div>
      </Stack>
    </form>
  );
}
