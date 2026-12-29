// Pure state logic of the Add-project wizard (plan-project-onboarding.md Phase 7): no React, no I/O, so every step
// rule is unit-tested without rendering. The component only dispatches and renders.
import type { CreateProjectRequest } from "../../api/client";

export const WIZARD_STEPS = ["Name", "Sources", "Source config", "Indexing", "Review"] as const;
export type WizardStepNumber = 1 | 2 | 3 | 4 | 5;

/** Phase 8: source types added with a pasted per-source credential (the descriptor's field is always `token`). */
export type CredentialedSourceType = "confluence" | "slack" | "github";
export const CREDENTIALED_LABELS: Record<CredentialedSourceType, string> = { confluence: "Confluence", slack: "Slack", github: "GitHub issues and pull requests" };

export interface WizardState {
  step: WizardStepNumber;
  name: string;
  sourceType: "code" | CredentialedSourceType | null;
  origin: "local" | "github";
  path: string;
  /** GitHub origin: how the repository is reached, which connection (App), and the picked or typed `owner/name`. */
  githubAuth: "app" | "pat";
  connectionId: string;
  githubRepo: string;
  /** A pasted fine-grained token. Held only in this state, never rendered back, sent once in the create body. */
  patToken: string;
  /** Phase 8 credentialed sources. `credential` is held only here, never rendered back, sent once in the create body. */
  credential: string;
  slackChannel: string;
  confluenceBaseUrl: string;
  confluenceEmail: string;
  confluenceMode: "space" | "page_subtree";
  spaceKey: string;
  rootPageId: string;
  issuesRepo: string;
  branch: string;
  include: string;
  exclude: string;
  scopes: string;
  trustTier: 1 | 2 | 3;
  sensitivity: "public" | "internal" | "restricted" | "confidential";
  /** D9: an explicit choice. `null` = not chosen yet, which blocks step 4. */
  llm: boolean | null;
  layer2: boolean;
  layer4: boolean;
  errors: Record<string, string>;
}

export const initialWizardState: WizardState = {
  step: 1,
  name: "",
  sourceType: null,
  origin: "local",
  path: "",
  githubAuth: "app",
  connectionId: "",
  githubRepo: "",
  patToken: "",
  credential: "",
  slackChannel: "",
  confluenceBaseUrl: "",
  confluenceEmail: "",
  confluenceMode: "space",
  spaceKey: "",
  rootPageId: "",
  issuesRepo: "",
  branch: "",
  include: "",
  exclude: "",
  scopes: "",
  trustTier: 2,
  sensitivity: "internal",
  llm: null,
  layer2: true,
  layer4: true,
  errors: {},
};

export type WizardAction =
  | { type: "set"; field: Exclude<keyof WizardState, "step" | "errors">; value: WizardState[Exclude<keyof WizardState, "step" | "errors">] }
  | { type: "next" }
  | { type: "back" }
  | { type: "goto"; step: WizardStepNumber }
  | { type: "serverError"; field: string; message: string };

const splitList = (raw: string): string[] =>
  raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter((s) => s !== "");

/** What a credentialed source points at, for the review step. */
export function describeTarget(state: WizardState, type: CredentialedSourceType): string {
  if (type === "slack") return `channel ${state.slackChannel.trim()}`;
  if (type === "github") return state.issuesRepo.trim();
  return state.confluenceMode === "space" ? `space ${state.spaceKey.trim()} at ${state.confluenceBaseUrl.trim()}` : `page ${state.rootPageId.trim()} at ${state.confluenceBaseUrl.trim()}`;
}

const REPO_PATTERN = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

const scopesError = (state: WizardState): Record<string, string> =>
  splitList(state.scopes).some((x) => x.length > 100) || splitList(state.scopes).length > 20 ? { scopes: "Use at most 20 scopes of 100 characters." } : {};

function validateConfluence(state: WizardState): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!/^https:\/\/\S+$/.test(state.confluenceBaseUrl.trim())) errors.baseUrl = "Enter the https address of your Confluence site.";
  if (state.confluenceMode === "space" && !/^[A-Za-z0-9]{1,255}$/.test(state.spaceKey.trim())) errors.spaceKey = "Enter a space key such as ENG.";
  if (state.confluenceMode === "page_subtree" && !/^[0-9]{1,19}$/.test(state.rootPageId.trim())) errors.rootPageId = "Enter the numeric page id.";
  return errors;
}

function validateCredentialedTarget(state: WizardState, type: CredentialedSourceType): Record<string, string> {
  if (type === "slack") return /^[CG][A-Z0-9]{8,}$/.test(state.slackChannel.trim()) ? {} : { channelId: "Enter a channel id such as C0123456789 (not a direct message)." };
  if (type === "github") return REPO_PATTERN.test(state.issuesRepo.trim()) ? {} : { repo: "Enter the repository as owner/name." };
  return validateConfluence(state);
}

/** Cheap shape checks only: the server descriptor (and its live probe) stays authoritative. Keys are the server's field names. */
function validateCredentialed(state: WizardState, type: CredentialedSourceType): Record<string, string> {
  return {
    ...validateCredentialedTarget(state, type),
    ...(state.credential.trim() === "" ? { token: "Paste the access token." } : {}),
    ...scopesError(state),
  };
}

function validateCodeSource(state: WizardState): Record<string, string> {
  const errors: Record<string, string> = {};
  if (state.origin === "local" && state.path.trim() === "") errors.path = "Choose or enter a folder.";
  if (state.origin === "github") {
    if (!REPO_PATTERN.test(state.githubRepo.trim())) errors.repo = "Choose a repository, or enter it as owner/name.";
    if (state.githubAuth === "app" && state.connectionId === "") errors.connection = "Connect a GitHub account first.";
    if (state.githubAuth === "pat" && state.patToken.trim() === "") errors.token = "Paste a fine-grained token limited to this repository.";
  }
  return { ...errors, ...scopesError(state) };
}

function validateName(name: string): Record<string, string> {
  if (name.trim() === "") return { name: "Enter a project name." };
  return name.length > 200 ? { name: "Use at most 200 characters." } : {};
}

/** Field errors that block leaving `state.step`. Server-side validation (roots, git, globs) stays authoritative. */
export function validateStep(state: WizardState): Record<string, string> {
  switch (state.step) {
    case 1:
      return validateName(state.name);
    case 2:
      return state.sourceType === null ? { sourceType: "Choose a source type." } : {};
    case 3:
      return state.sourceType !== "code" && state.sourceType !== null ? validateCredentialed(state, state.sourceType) : validateCodeSource(state);
    case 4:
      return state.llm === null ? { llm: "Choose whether content may be sent to an LLM." } : {};
    default:
      return {};
  }
}

/** Which step shows a server-reported field, so a rejected create jumps back to the field to fix. */
export function stepForField(field: string): WizardStepNumber {
  if (field === "name") return 1;
  if (["path", "branch", "include", "exclude", "repo", "token", "channelId", "baseUrl", "email", "mode", "spaceKey", "rootPageId", "connection", "auth", "scopes", "trustTier", "sensitivity", "config", "sources"].includes(field)) return 3;
  if (["llmEnrichment", "policy", "layer2Enabled", "layer4Enabled"].includes(field)) return 4;
  return 5;
}

export function wizardReducer(state: WizardState, action: WizardAction): WizardState {
  switch (action.type) {
    case "set": {
      const errors = { ...state.errors };
      delete errors[action.field];
      return { ...state, [action.field]: action.value, errors };
    }
    case "next": {
      const errors = validateStep(state);
      if (Object.keys(errors).length > 0) return { ...state, errors };
      return { ...state, errors: {}, step: Math.min(5, state.step + 1) as WizardStepNumber };
    }
    case "back":
      return { ...state, errors: {}, step: Math.max(1, state.step - 1) as WizardStepNumber };
    case "goto":
      return { ...state, errors: {}, step: action.step };
    case "serverError":
      return { ...state, step: stepForField(action.field), errors: { [action.field]: action.message } };
  }
}

function credentialedConfig(state: WizardState, type: CredentialedSourceType): Record<string, unknown> {
  const token = state.credential.trim();
  if (type === "slack") return { channelId: state.slackChannel.trim(), token };
  if (type === "github") return { repo: state.issuesRepo.trim(), token };
  return {
    baseUrl: state.confluenceBaseUrl.trim(),
    ...(state.confluenceEmail.trim() ? { email: state.confluenceEmail.trim() } : {}),
    mode: state.confluenceMode,
    ...(state.confluenceMode === "space" ? { spaceKey: state.spaceKey.trim() } : { rootPageId: state.rootPageId.trim() }),
    token,
  };
}

function codeConfig(state: WizardState): Record<string, unknown> {
  const include = splitList(state.include);
  const exclude = splitList(state.exclude);
  const common = {
    ...(state.branch.trim() ? { branch: state.branch.trim() } : {}),
    ...(include.length ? { include } : {}),
    ...(exclude.length ? { exclude } : {}),
  };
  if (state.origin !== "github") return { path: state.path.trim(), ...common };
  const [owner, name] = state.githubRepo.trim().split("/");
  return {
    origin: "github",
    auth: state.githubAuth,
    owner,
    repo: name,
    ...(state.githubAuth === "app" ? { connectionId: state.connectionId } : { token: state.patToken.trim() }),
    ...common,
  };
}

export function buildCreateRequest(state: WizardState): CreateProjectRequest {
  const llm = state.llm === true;
  const credentialed = state.sourceType !== "code" && state.sourceType !== null ? state.sourceType : null;
  return {
    name: state.name.trim(),
    policy: llm ? { llmEnrichment: true, layer2Enabled: state.layer2, layer4Enabled: state.layer4 } : { llmEnrichment: false },
    sources: [
      {
        source: credentialed ?? "code",
        config: credentialed ? credentialedConfig(state, credentialed) : codeConfig(state),
        scopes: splitList(state.scopes),
        trustTier: state.trustTier,
        sensitivity: state.sensitivity,
      },
    ],
  };
}

/** Plain-language statement of what leaves the server, shown on the Indexing and Review steps. */
export function describeDataEgress(llm: boolean | null, layer2: boolean, layer4: boolean): string {
  if (llm === null) return "Not chosen yet.";
  if (!llm) return "Nothing is sent to an LLM. Your files are chunked and embedded on your own server only; summaries, propositions and the entity graph are not produced.";
  const layers = [layer2 ? "propositions" : null, layer4 ? "the entity graph" : null].filter((l): l is string => l !== null);
  return `Content of this project's files is sent to your configured LLM provider while indexing, for summaries${layers.length ? `, ${layers.join(" and ")}` : ""}.`;
}
