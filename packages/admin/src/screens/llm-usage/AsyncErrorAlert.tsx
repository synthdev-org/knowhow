// Shared Alert(danger)/Stack/Text/Button-retry error-state block (code-review
// finding — hand-copied five times: four sections in LlmUsageScreen.tsx plus
// UsageEntriesTable.tsx's own "Usage entries: unable to load" block). Every
// call site already gets its loading/error state from the SAME
// `useAsyncSection` hook, so only the section label and which `run()` to
// retry ever differed — a future change to the retry-error treatment (icon,
// copy, loading guard) now has one place to change instead of five.
//
// `UsageEntriesTable.tsx`'s SEPARATE "Export CSV: unable to start" alert is
// deliberately NOT folded in here — it has no Retry button (the same Export
// button re-triggers it) and a different message shape, not a copy of this
// pattern.
import { Alert, Button, Stack, Text } from "@knowhow/ui";

export interface AsyncErrorAlertProps {
  /** e.g. "Cost & volume", "Usage over time", "Usage entries". */
  label: string;
  error: string;
  onRetry: () => void;
}

export function AsyncErrorAlert({ label, error, onRetry }: AsyncErrorAlertProps) {
  return (
    <Alert tone="danger" role="alert">
      <Stack gap="2xs">
        <Text>
          {label}: unable to load — {error}
        </Text>
        <Button intent="secondary" onClick={onRetry}>
          Retry
        </Button>
      </Stack>
    </Alert>
  );
}
