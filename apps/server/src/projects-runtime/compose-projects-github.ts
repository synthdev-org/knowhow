// Composition of Phases 7A-7D (rule 5: the one place projects/, connectors/code and accounts/ meet for GitHub). Returns
// undefined unless PROJECTS_GITHUB_ENABLED or PROJECTS_GITHUB_PAT_ENABLED is on, so with both off nothing here is built, no
// route exists, no key is read and no table is touched. Nothing in the result exposes a secret: the protector and signer are
// handed only to the services that need them.

import { GitRepoMirror, MirrorAuthRefusedError, type MirrorCredentials, type MirrorMetrics, type RepoMirror, type RunGit } from "@knowhow/connectors-code";
import {
  AesGcmSecretProtector,
  FetchGithubApi,
  GITHUB_API_BASE,
  GITHUB_WEB_BASE,
  GithubApiError,
  GithubConnectionService,
  GithubRepoSourceDescriptor,
  GithubTokenService,
  InstallationRevokedError,
  PgGithubConnectionStore,
  PgSealedSecretStore,
  ProjectRepoTokenSource,
  RewrapSecrets,
  RsaAppJwtSigner,
  SecretOpenError,
  type GithubApi,
  type GithubMetrics,
  type ProjectStore,
  type SecretMetrics,
  type SecretProtector,
  type SourceMirrorRemover,
  type SourceTypeDescriptor,
  type TenantPoolMap,
} from "@knowhow/projects";
import type { TenantResolver } from "@knowhow/tenancy";

import type { ProjectsGithubConfig } from "../config/projects-github.config.js";
import { MirrorStatusBoard } from "./mirror-status-board.js";

export interface ProjectsGithubDeps {
  readonly config: ProjectsGithubConfig;
  readonly pools: TenantPoolMap;
  readonly tenantResolver: TenantResolver;
  /** The store sources are read through (for a pasted token's sealed value). */
  readonly projectStore: Pick<ProjectStore, "getSourceSecret">;
  /** The shared protector (one instance serves every projects credential feature). Absent = built from `config`. */
  readonly protector?: SecretProtector;
  readonly isValidGlob: (pattern: string) => boolean;
  readonly githubMetrics?: GithubMetrics;
  readonly secretMetrics?: SecretMetrics;
  readonly mirrorMetrics?: MirrorMetrics;
  /** Test seams: production leaves them unset (github.com, real fetch, real git). */
  readonly testSeams?: { api?: GithubApi; fetch?: typeof fetch; apiBase?: string; webBase?: string; mirrorOrigin?: string; allowHttp?: boolean; runGit?: RunGit };
}

export interface ProjectsGithubWiring {
  readonly protector: SecretProtector;
  readonly mirror: RepoMirror;
  readonly board: MirrorStatusBoard;
  readonly mirrorRemover: SourceMirrorRemover;
  /** The GitHub flavour of the `code` descriptor, for `CodeSourceDescriptor`'s `github` slot. */
  readonly descriptor: SourceTypeDescriptor;
  readonly connections: GithubConnectionService;
  readonly store: PgGithubConnectionStore;
  readonly flags: { readonly app: boolean; readonly pat: boolean };
  /** For the `RewrapSecrets` tool. */
  readonly rewrap: (tenantIds: readonly string[], from: SecretProtector) => Promise<ReturnType<RewrapSecrets["execute"]> extends Promise<infer R> ? R : never>;
}

function isAuthRefusal(error: unknown): boolean {
  return (
    error instanceof InstallationRevokedError ||
    error instanceof SecretOpenError ||
    (error instanceof GithubApiError && (error.kind === "unauthorized" || error.kind === "not_found"))
  );
}

function requireKeyAndRoot(config: ProjectsGithubConfig): { credentialKey: NonNullable<ProjectsGithubConfig["credentialKey"]>; mirrorRoot: string } {
  const { credentialKey, mirrorRoot } = config;
  if (!credentialKey || !mirrorRoot) throw new Error("projects github: credential key and mirror root are required (config validation should have stopped boot)");
  return { credentialKey, mirrorRoot };
}

function buildApi(deps: ProjectsGithubDeps, seams: NonNullable<ProjectsGithubDeps["testSeams"]>): GithubApi {
  return seams.api ?? new FetchGithubApi({ apiBase: seams.apiBase ?? GITHUB_API_BASE, webBase: seams.webBase ?? GITHUB_WEB_BASE, fetch: seams.fetch, metrics: deps.githubMetrics });
}

/** Mirror, secrets and GitHub clients for the enabled paths, or undefined when both flags are off. */
export function composeProjectsGithub(deps: ProjectsGithubDeps): ProjectsGithubWiring | undefined {
  const { config } = deps;
  if (!config.enabled && !config.patEnabled) return undefined;
  const { credentialKey, mirrorRoot } = requireKeyAndRoot(config);

  const protector = deps.protector ?? new AesGcmSecretProtector({ currentKey: credentialKey, previousKeys: config.previousKeys, metrics: deps.secretMetrics });
  const store = new PgGithubConnectionStore({ pools: deps.pools, tenantResolver: deps.tenantResolver });
  const seams = deps.testSeams ?? {};
  const api = buildApi(deps, seams);
  const signer = new RsaAppJwtSigner({ protector, loadSealedKey: (ref) => store.getSealedPrivateKey(ref.tenantId, ref.connectionId) });
  const tokens = new GithubTokenService({ store, signer, api, metrics: deps.githubMetrics });

  const connections = new GithubConnectionService({
    store,
    api,
    protector,
    tokens,
    publicBaseUrl: config.publicBaseUrl ?? "https://invalid.example",
    apiPath: "/api/accounts",
  });
  const descriptor = new GithubRepoSourceDescriptor({ connections: store, tokens, api, isValidGlob: deps.isValidGlob, patEnabled: config.patEnabled, appEnabled: config.enabled });

  const tokenSource = new ProjectRepoTokenSource({ tokens, store: deps.projectStore, protector });
  const credentials: MirrorCredentials = {
    // A refused credential (revoked installation, unreadable secret, GitHub 401/404) is "auth"; anything else stays transient.
    tokenFor: (req) =>
      tokenSource.tokenFor({ tenantId: req.tenantId, sourceId: req.mirrorId, config: req.credentialRef }).catch((error: unknown) => {
        throw isAuthRefusal(error) ? new MirrorAuthRefusedError() : error;
      }),
  };
  const mirror = new GitRepoMirror({
    root: mirrorRoot,
    credentials,
    origin: seams.mirrorOrigin,
    allowHttp: seams.allowHttp,
    limits: config.mirror,
    metrics: deps.mirrorMetrics,
    runGit: seams.runGit,
  });
  const board = new MirrorStatusBoard();
  const mirrorRemover: SourceMirrorRemover = {
    remove: async (tenantId, sourceId, sourceConfig) => {
      if (sourceConfig.origin !== "github") return;
      await mirror.remove(tenantId, sourceId);
      board.forget(sourceId);
    },
  };

  return {
    protector,
    mirror: mirror as RepoMirror,
    board,
    mirrorRemover,
    descriptor,
    connections,
    store,
    flags: { app: config.enabled, pat: config.patEnabled },
    rewrap: (tenantIds, from) => new RewrapSecrets({ store: new PgSealedSecretStore(store), from, to: protector }).execute(tenantIds),
  };
}
