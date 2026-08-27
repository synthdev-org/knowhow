// Config namespace: ADMIN_* (architecture rule 13 — this loader reads only
// its own module's env vars, mirroring marketing.config.ts's own convention
// exactly — packages/admin, like packages/marketing, has no backend/
// NodeNext-compatible code this deployable can import (docs/adr/
// 0005-admin-webapp-package.md — same isolation shape as ADR 0003's
// packages/ui). This loader only points a future admin static-file server
// (mirroring bootstrap/marketing-server.ts's shape) at that SPA's pre-built
// static output on disk; it never imports anything from packages/admin
// itself.
//
// `uiEnabled` parses as `raw !== "false"` (D9: default `true`, only the
// literal string `"false"` disables — same typo-safe idiom as
// accounts.config.ts's `transportEnabled`/`publicSignupEnabled`, see that
// file's header comment for the full rationale). D9 also notes
// `ADMIN_UI_ENABLED` is inert whenever `ACCOUNTS_HTTP_TRANSPORT_ENABLED` is
// off — enforcing that composition is the composition root's job (a later
// work package), not this loader's.
import { fileURLToPath } from "node:url";

import { enabledUnlessLiterallyFalse } from "./parse-boolean.js";
import { parseOptionalPort } from "./parse-port.js";

// Default: packages/admin/dist, resolved relative to THIS file's own
// location (not process.cwd()) — four levels up from
// apps/server/{src,dist}/config/ reaches the repo root in both the source
// tree and the compiled dist/ tree, since dist/ mirrors src/'s structure at
// the same nesting depth (identical reasoning to marketing.config.ts's own
// DEFAULT_STATIC_DIR).
const DEFAULT_STATIC_DIR = fileURLToPath(new URL("../../../../packages/admin/dist", import.meta.url));

export interface AdminConfig {
  /** The admin static-file server's own dedicated HTTP server port (mirrors MARKETING_HTTP_PORT). */
  port?: number;
  /** ADMIN_UI_ENABLED — D9 kill switch. Boot-time read only; toggling requires a process restart. Inert when ACCOUNTS_HTTP_TRANSPORT_ENABLED is off. */
  uiEnabled: boolean;
  /** ADMIN_STATIC_DIR — packages/admin's built static assets. */
  staticDir: string;
}

export function loadAdminConfig(): AdminConfig {
  return {
    port: parseOptionalPort("ADMIN_HTTP_PORT", process.env.ADMIN_HTTP_PORT),
    uiEnabled: enabledUnlessLiterallyFalse(process.env.ADMIN_UI_ENABLED),
    staticDir: process.env.ADMIN_STATIC_DIR ?? DEFAULT_STATIC_DIR,
  };
}
