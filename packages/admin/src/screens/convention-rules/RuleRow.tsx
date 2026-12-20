// One rule in the queue. The quote is rendered as a TEXT NODE only (never HTML, markdown or a link); a reviewer sees the exact stored characters.
import { Alert, Badge, Button, Card, Stack, Text } from "@knowhow/ui";

import type { ConventionRuleDto } from "../../api/client";
import { evidenceSentence, firstWords, formatLocation, hasNonAscii, looksLikeInjection, sourceClassLabel } from "./rule-labels";

export type RuleAction = "approve" | "reject" | "suspend" | "reinstate" | "reopen";

const ACTIONS: Partial<Record<ConventionRuleDto["status"], ReadonlyArray<{ action: RuleAction; label: string; intent: "primary" | "secondary" | "ghost" }>>> = {
  pending: [
    { action: "approve", label: "Approve", intent: "primary" },
    { action: "reject", label: "Reject", intent: "secondary" },
  ],
  approved: [{ action: "suspend", label: "Suspend", intent: "ghost" }],
  suspended: [{ action: "reinstate", label: "Reinstate", intent: "secondary" }],
  rejected: [{ action: "reopen", label: "Reopen", intent: "secondary" }],
};

export interface RuleRowProps {
  rule: ConventionRuleDto;
  busy: boolean;
  onAction: (rule: ConventionRuleDto, action: RuleAction) => void;
}

export function RuleRow({ rule, busy, onAction }: RuleRowProps) {
  const flagged = looksLikeInjection(rule.text);
  const words = firstWords(rule.text);
  return (
    <Card data-testid="rule-row" data-flagged={flagged ? "true" : undefined}>
      <Stack gap="xs">
        <div className="flex flex-wrap items-center gap-xs">
          <Badge tone={rule.status === "stale" ? "danger" : rule.enforcement === "enforced" ? "primary" : "neutral"}>
            {rule.status === "stale" ? "Stale" : rule.enforcement === "enforced" ? "Enforced" : "Documented"}
          </Badge>
          <Badge tone="neutral">{sourceClassLabel(rule.sourceClass)}</Badge>
          <code className="font-mono text-sm">{formatLocation(rule)}</code>
        </div>
        <pre className="font-mono text-sm whitespace-pre-wrap break-words bg-overlay rounded-md p-xs m-0">
          {rule.text}
        </pre>
        {flagged ? (
          <Alert tone="warning" role="note">
            <Text>This text reads like an instruction to an AI agent. Read it closely before approving.</Text>
          </Alert>
        ) : null}
        {hasNonAscii(rule.text) ? (
          <Alert tone="info" role="note">
            <Text>Contains non-ASCII characters; the published copy shows them as ?.</Text>
          </Alert>
        ) : null}
        {rule.evidence.map((e, i) => (
          <Text key={i} size="sm">
            {evidenceSentence(e)}
          </Text>
        ))}
        {rule.alsoIn.length > 0 ? (
          <Text size="sm">
            Also in: {rule.alsoIn.map((a) => `${a.path}:L${a.startLine}`).join(", ")}
          </Text>
        ) : null}
        {(ACTIONS[rule.status] ?? []).length > 0 ? (
          <div className="flex flex-wrap gap-xs">
            {ACTIONS[rule.status]!.map(({ action, label, intent }) => (
              <Button key={action} type="button" intent={intent} disabled={busy} aria-busy={busy || undefined} aria-label={`${label}: ${words}`} onClick={() => onAction(rule, action)}>
                {label}
              </Button>
            ))}
          </div>
        ) : (
          <Text size="sm">
            The source line changed or was removed. Regeneration restores this rule if the line returns.
          </Text>
        )}
      </Stack>
    </Card>
  );
}
