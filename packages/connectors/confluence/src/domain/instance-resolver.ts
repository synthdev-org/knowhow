// ConfluenceInstanceResolver: per-call lookup of the credential and target for one container, owned by the connector
// (rule 3), so config can come from env (the array constructor form) or from a database (projects/, wired at the root).
// Plain data only (rule 10). `resolve` may reject; the connector reports that as a transient ConnectorError with a fixed
// message, never the rejection's text. A miss (`undefined`) is permanent. The connector never logs or keeps the token.
import type { ConfluenceContainerConfig } from "./cursor.js";

export interface ResolvedConfluenceContainer {
  readonly baseUrl: string;
  readonly apiToken: string;
  /** Present for Atlassian Cloud (Basic auth); absent for Data Center/Server (Bearer). */
  readonly email?: string;
  readonly container: ConfluenceContainerConfig;
  /** Log context only (the env instance name); never part of identity. */
  readonly connectorInstance?: string;
  /**
   * True for a project-built instance (an admin chose the host): every request then goes through the connector's
   * `restrictedFetch` and the container id is re-validated before it reaches CQL. Operator-trusted env instances leave it unset.
   */
  readonly restricted?: boolean;
}

export interface ConfluenceInstanceResolver {
  resolve(tenantId: string, containerKey: string): Promise<ResolvedConfluenceContainer | undefined>;
}
