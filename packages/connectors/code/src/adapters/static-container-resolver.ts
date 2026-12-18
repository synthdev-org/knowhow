// Env-derived container config, indexed once at construction. Preserves the
// original CodeConnector behavior: a duplicate (tenant, containerKey) throws.

import type { CodeContainerConfig, CodeContainerResolver, CodeInstanceConfig } from "../domain/container-resolver.js";

export class StaticCodeContainerResolver implements CodeContainerResolver {
  private readonly index = new Map<string, CodeContainerConfig>();

  constructor(instances: readonly CodeInstanceConfig[]) {
    for (const instance of instances) {
      for (const container of instance.containers) {
        const key = `${instance.tenantId} ${container.key}`;
        if (this.index.has(key)) {
          throw new Error(
            `CodeConnector: container "${container.key}" for tenant "${instance.tenantId}" is configured ` +
              "more than once — a container key must be unique per tenant for this source (FetchRequest carries no " +
              "connectorInstance to disambiguate further).",
          );
        }
        this.index.set(key, container);
      }
    }
  }

  resolve(tenantId: string, containerKey: string): Promise<CodeContainerConfig | undefined> {
    return Promise.resolve(this.index.get(`${tenantId} ${containerKey}`));
  }
}
