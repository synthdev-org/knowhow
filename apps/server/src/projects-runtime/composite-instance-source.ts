// CompositeConnectorInstanceSource (plan-project-onboarding Phase 3, D8): the env instances plus the project ones, env
// winning on a (tenant, source, containerKey) collision. A project source an env container shadows is dropped from the
// runtime's view but is never silent: it is logged once and reported through `isShadowed` (status `shadowed`).
// With no projects source this is exactly the env source (flag off).

import type { ConnectorInstanceConfig, ConnectorInstanceSource } from "@knowhow/connectors-runtime";

export interface EnvContainerClaim {
  readonly tenantId: string;
  readonly source: string;
  readonly containerKey: string;
}

export const claimKey = (c: EnvContainerClaim): string => `${c.tenantId}\0${c.source}\0${c.containerKey}`;

export interface CompositeConnectorInstanceSourceDeps {
  readonly env: ConnectorInstanceSource;
  readonly projects: ConnectorInstanceSource;
  /**
   * Every container the operator declared in env, including those of a disabled source: the env connector still resolves
   * them, so a project container with the same key must not run beside them.
   */
  readonly envClaims: () => readonly EnvContainerClaim[];
  readonly warn?: (event: string, fields: Readonly<Record<string, string>>) => void;
}

export class CompositeConnectorInstanceSource implements ConnectorInstanceSource {
  private readonly warned = new Set<string>();

  constructor(private readonly deps: CompositeConnectorInstanceSourceDeps) {}

  isShadowed(claim: EnvContainerClaim): boolean {
    return this.deps.envClaims().some((c) => claimKey(c) === claimKey(claim));
  }

  async list(): Promise<readonly ConnectorInstanceConfig[]> {
    const [env, projects] = await Promise.all([this.deps.env.list(), this.deps.projects.list()]);
    const claimed = new Set(this.deps.envClaims().map(claimKey));
    const kept: ConnectorInstanceConfig[] = [];
    for (const instance of projects) {
      const containers = instance.containers.filter((container) => {
        const key = claimKey({ tenantId: instance.tenantId, source: instance.source, containerKey: container.containerKey });
        if (!claimed.has(key)) return true;
        if (!this.warned.has(key)) {
          this.warned.add(key);
          this.deps.warn?.("projects_source_shadowed", { tenantId: instance.tenantId, source: instance.source, containerKey: container.containerKey });
        }
        return false;
      });
      if (containers.length > 0) kept.push({ ...instance, containers });
    }
    return [...env, ...kept];
  }
}
