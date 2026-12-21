// Typed domain errors (architecture rule 12). Same shape as connectors/webhook's `ValidationError`
// (each module owns its copy; accounts/'s wrappers map `field` to `{error:"validation_failed", field}`).

/** Bounded reasons behind `projects_source_rejected_total{reason}`. */
export type RejectionReason =
  | "invalid_path"
  | "outside_roots"
  | "not_git"
  | "duplicate"
  | "invalid_config"
  | "invalid_credential"
  | "credential_refused"
  | "target_unreachable"
  | "credential_required";

export class ValidationError extends Error {
  constructor(
    readonly field: string,
    readonly detail: string,
    readonly reason: RejectionReason = "invalid_config",
  ) {
    super(`Invalid ${field}: ${detail}`);
    this.name = "ValidationError";
  }

  /** The same failure, re-addressed to a field of an enclosing input (e.g. `sources[1].path`). */
  prefixed(prefix: string): ValidationError {
    return new ValidationError(`${prefix}.${this.field}`, this.detail, this.reason);
  }
}

export class ProjectNotFoundError extends Error {
  constructor(readonly projectId: string) {
    super(`Project "${projectId}" not found`);
    this.name = "ProjectNotFoundError";
  }
}

export class ProjectSourceNotFoundError extends Error {
  constructor(readonly sourceId: string) {
    super(`Project source "${sourceId}" not found`);
    this.name = "ProjectSourceNotFoundError";
  }
}
