// Reads the current connector instances for one use-case call. A failing
// source never shrinks the runtime's view (architecture rule 12): the last
// good list is kept per source object, shared by every use case holding it;
// before any success, `fallbackInstances` (the env set) is used so env syncs
// never stop. With neither, the error propagates.

import type { ConnectorInstanceConfig } from "../domain/connector-instance-source.js";
import type { ConnectorInstanceSource } from "../domain/connector-instance-source.js";
import type { SyncMetrics } from "./sync-metrics.js";

export interface InstanceReadDeps {
  readonly instanceSource: ConnectorInstanceSource;
  /** Used only when `list()` fails before its first success. */
  readonly fallbackInstances?: readonly ConnectorInstanceConfig[];
  readonly metrics?: SyncMetrics;
}

const lastGood = new WeakMap<ConnectorInstanceSource, readonly ConnectorInstanceConfig[]>();

export async function readInstances(deps: InstanceReadDeps): Promise<readonly ConnectorInstanceConfig[]> {
  try {
    const list = await deps.instanceSource.list();
    lastGood.set(deps.instanceSource, list);
    return list;
  } catch (error) {
    const kept = lastGood.get(deps.instanceSource) ?? deps.fallbackInstances;
    if (!kept) throw error;
    deps.metrics?.instanceSourceError?.();
    // eslint-disable-next-line no-console
    console.error("connectors/runtime: instance source failed; using last good list", {
      cold: !lastGood.has(deps.instanceSource),
      instances: kept.length,
      error,
    });
    return kept;
  }
}
