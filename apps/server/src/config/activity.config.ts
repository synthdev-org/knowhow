// Config namespace: ACTIVITY_* (architecture rule 13). docs/specs/spec-activity.md.
// Boot-time kill switch for the admin "what is happening now" read model:
// default ON, disabled only by the literal string "false". When off, no
// recorders are constructed and GET /api/accounts/activity answers 404.

import { enabledUnlessLiterallyFalse } from "./parse-boolean.js";

export interface ActivityConfig {
  enabled: boolean;
}

export function loadActivityConfig(): ActivityConfig {
  return { enabled: enabledUnlessLiterallyFalse(process.env.ACTIVITY_ENABLED) };
}
