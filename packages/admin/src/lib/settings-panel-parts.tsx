// Shared chrome of the settings panels and key screens (memory costing, agent keys): the loading skeleton, the retryable error,
// the inline save error and the success toast. Presentational only.
import { Alert, Button, Skeleton, Stack, Text, Toast, ToastTitle } from "@knowhow/ui";

export function LoadingSkeleton({ label }: { label: string }) {
  return (
    <Stack gap="xs" aria-label={label}>
      <Skeleton className="h-6 w-64" />
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-10 w-full" />
    </Stack>
  );
}

export function LoadErrorAlert({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <Alert tone="danger" role="alert">
      <Stack gap="2xs">
        <Text>{error}</Text>
        <Button type="button" intent="secondary" onClick={onRetry}>
          Retry
        </Button>
      </Stack>
    </Alert>
  );
}

export function SaveErrorAlert({ message }: { message: string }) {
  return (
    <Alert tone="danger" role="alert">
      <Text>{message}</Text>
    </Alert>
  );
}

export function SuccessToast({ message }: { message: string }) {
  return (
    <div aria-live="polite" className="fixed bottom-md right-md">
      <Toast tone="success" role="status">
        <ToastTitle>{message}</ToastTitle>
      </Toast>
    </div>
  );
}
