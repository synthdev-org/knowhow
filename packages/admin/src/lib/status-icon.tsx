// Tiny inline icons so a status never rides on colour alone. Decorative
// (aria-hidden): the adjacent text always carries the meaning.
export type StatusIconKind = "error" | "warning" | "lock";

const PATHS: Record<StatusIconKind, string> = {
  error: "M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm-2.5 4 5 5m0-5-5 5",
  warning: "M8 2 14.5 13.5h-13L8 2Zm0 4.5v3.5m0 2v.01",
  lock: "M4.5 7V5a3.5 3.5 0 0 1 7 0v2M3.5 7h9v7h-9V7Z",
};

export function StatusIcon({ kind }: { kind: StatusIconKind }) {
  return (
    <svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="mr-3xs shrink-0">
      <path d={PATHS[kind]} />
    </svg>
  );
}

export const ATTENTION_ICON = { quarantined: "lock", failed_run: "error", completed_with_errors: "warning" } as const;
