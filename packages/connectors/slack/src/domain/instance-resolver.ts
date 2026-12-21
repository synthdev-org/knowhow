// SlackInstanceResolver: per-call lookup of the credential for one channel, owned by the connector (rule 3), so config can
// come from env (the array constructor form) or from a database (projects/, wired at the composition root). Plain data only
// (rule 10). `resolve` may reject; the connector reports that as a transient ConnectorError with a fixed message, never the
// rejection's text. A miss (`undefined`) is permanent. The connector never logs or keeps the returned token.
import type { SlackDigestGranularity } from "./digest-bucket.js";

export interface ResolvedSlackChannel {
  readonly botToken: string;
  readonly digestGranularity?: SlackDigestGranularity;
}

export interface SlackInstanceResolver {
  resolve(tenantId: string, channelKey: string): Promise<ResolvedSlackChannel | undefined>;
}
