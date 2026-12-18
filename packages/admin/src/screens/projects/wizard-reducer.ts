// Pure state logic of the Add-project wizard (plan-project-onboarding.md Phase 7): no React, no I/O, so every step
// rule is unit-tested without rendering. The component only dispatches and renders.
import type { CreateProjectRequest } from "../../api/client";

export const WIZARD_STEPS = ["Name", "Sources", "Source config", "Indexing", "Review"] as const;
export type WizardStepNumber = 1 | 2 | 3 | 4 | 5;

export interface WizardState {
  step: WizardStepNumber;
  name: string;
  sourceType: "code" | null;
  origin: "local" | "github";
  path: string;
  /** GitHub origin: how the repository is reached, which connection (App), and the picked or typed `owner/name`. */
  githubAuth: "app" | "pat";
  connectionId: string;
  githubRepo: string;
  /** A pasted fine-grained token. Held only in this state, never rendered back, sent once in the create body. */
  patToken: string;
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

/** Field errors that block leaving `state.step`. Server-side validation (roots, git, globs) stays authoritative. */
export function validateStep(state: WizardState): Record<string, string> {
  const errors: Record<string, string> = {};
  if (state.step === 1 && state.name.trim() === "") errors.name = "Enter a project name.";
  if (state.step === 1 && state.name.length > 200) errors.name = "Use at most 200 characters.";
  if (state.step === 2 && state.sourceType === null) errors.sourceType = "Choose a source type.";
  if (state.step === 3) {
    if (state.origin === "local" && state.path.trim() === "") errors.path = "Choose or enter a folder.";
    if (state.origin === "github") {
      if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(state.githubRepo.trim())) errors.repo = "Choose a repository, or enter it as owner/name.";
      if (state.githubAuth === "app" && state.connectionId === "") errors.connection = "Connect a GitHub account first.";
      if (state.githubAuth === "pat" && state.patToken.trim() === "") errors.token = "Paste a fine-grained token limited to this repository.";
    }
    if (splitList(state.scopes).some((s) => s.length > 100) || splitList(state.scopes).length > 20) errors.scopes = "Use at most 20 scopes of 100 characters.";
  }
  if (state.step === 4 && state.llm === null) errors.llm = "Choose whether content may be sent to an LLM.";
  return errors;
}

/** Which step shows a server-reported field, so a rejected create jumps back to the field to fix. */
export function stepForField(field: string): WizardStepNumber {
  if (field === "name") return 1;
  if (["path", "branch", "include", "exclude", "repo", "token", "connection", "auth", "scopes", "trustTier", "sensitivity", "config", "sources"].includes(field)) return 3;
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

export function buildCreateRequest(state: WizardState): CreateProjectRequest {
  const include = splitList(state.include);
  const exclude = splitList(state.exclude);
  const llm = state.llm === true;
  const config =
    state.origin === "github"
      ? (() => {
          const [owner, name] = state.githubRepo.trim().split("/");
          return {
            origin: "github",
            auth: state.githubAuth,
            owner,
            repo: name,
            ...(state.githubAuth === "app" ? { connectionId: state.connectionId } : { token: state.patToken.trim() }),
            ...(state.branch.trim() ? { branch: state.branch.trim() } : {}),
            ...(include.length ? { include } : {}),
            ...(exclude.length ? { exclude } : {}),
          };
        })()
      : { path: state.path.trim(), ...(state.branch.trim() ? { branch: state.branch.trim() } : {}), ...(include.length ? { include } : {}), ...(exclude.length ? { exclude } : {}) };
  return {
    name: state.name.trim(),
    policy: llm ? { llmEnrichment: true, layer2Enabled: state.layer2, layer4Enabled: state.layer4 } : { llmEnrichment: false },
    sources: [
      {
        source: "code",
        config,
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
