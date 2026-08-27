// Config namespace: MARKETING_* (architecture rule 13 — this loader reads
// only its own module's env vars, never commingled with another module's
// namespace, mirroring every other config.ts in this directory).
//
// packages/marketing (docs/adr/0002-marketing-site-separate-from-wiki.md)
// has no backend/NodeNext-compatible code this deployable can import — it's
// a Next.js static-export site, isolated from this build the same way
// packages/ui is (docs/adr/0003). This loader only points
// bootstrap/marketing-server.ts at that site's pre-built static output on
// disk; it never imports anything from packages/marketing itself.
import { fileURLToPath } from "node:url";

import { parseOptionalPort } from "./parse-port.js";

// Default: packages/marketing/out, resolved relative to THIS file's own
// location (not process.cwd(), which isn't guaranteed to be the repo root
// at runtime) — four levels up from apps/server/{src,dist}/config/ reaches
// the repo root in both the source tree and the compiled dist/ tree, since
// dist/ mirrors src/'s structure at the same nesting depth.
const DEFAULT_STATIC_DIR = fileURLToPath(new URL("../../../../packages/marketing/out", import.meta.url));

export interface MarketingConfig {
  port?: number;
  staticDir: string;
}

export function loadMarketingConfig(): MarketingConfig {
  return {
    port: parseOptionalPort("MARKETING_HTTP_PORT", process.env.MARKETING_HTTP_PORT),
    staticDir: process.env.MARKETING_STATIC_DIR ?? DEFAULT_STATIC_DIR,
  };
}
