import { Badge } from "@knowhow/ui";

import { ATTENTION_ICON, StatusIcon } from "../../lib/status-icon.js";
import { attentionLabel, type ConnectorAttentionKind } from "./connector-health-rules.js";

/** The "needs attention" badge: icon + text + tone, so the state never rides on colour alone. */
export function AttentionBadge({ kind, className }: { kind: ConnectorAttentionKind; className?: string }) {
  return (
    <Badge tone={kind === "quarantined" ? "danger" : "warning"} className={className}>
      {/* eslint-disable-next-line security/detect-object-injection -- `kind` is a closed three-literal union, never user input */}
      <StatusIcon kind={ATTENTION_ICON[kind]} />
      {attentionLabel(kind)}
    </Badge>
  );
}
