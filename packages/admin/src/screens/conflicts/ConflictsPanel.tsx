// The presentational half of the conflicts screen split (mirrors
// LicenseScreen.tsx/LicenseStatusPanel.tsx's own split, per the work brief:
// `ConflictsScreen` owns fetch/mutation state, this file owns every render
// decision from plain props alone — loading, error+retry, empty, the table,
// pagination, the dismiss/revert modal, and the success toast. It knows
// nothing about `fetch`, `apiDeps`, `ApiHttpError`, or any of the three
// `/api/accounts/conflicts*` routes — that is entirely `ConflictsScreen`'s
// job (sibling file), which delegates rendering here in full and only
// passes down plain callbacks (`onRetry`, `onNextPage`, `onOpenAction`,
// `onConfirmAction`, ...).
//
// Row actions (spec-reconciliation.md decision 7 / "Primary flow"): a
// `disposition: 'unresolved', status: 'active'` row gets a "Dismiss"
// button; a `disposition: 'supersede' | 'split_scope', status: 'active'`
// row gets a "Revert" button — mutually exclusive per row by construction,
// since `disposition` only ever holds one of those three values. Both are
// gated on `isAdmin` (resolved by `ConflictsScreen` from `GET /session`,
// the same mechanism `MembersScreen` already uses) — a non-admin member
// sees every row (read access) but the actions themselves are never
// rendered, not shown-then-disabled, per the spec's "Permission-denied"
// rule (CASL's check is already resolved server-side).
//
// Status is encoded by label text as well as `Badge` tone
// ("Accessibility": status must not be color-only) — every `Badge` below
// always renders a text label, never an icon/color alone.
import { useRef, useState, type FormEvent } from "react";

import {
  Alert,
  Badge,
  Button,
  EmptyState,
  EmptyStateDescription,
  EmptyStateTitle,
  Field,
  FieldLabel,
  Heading,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  ModalPanel,
  Pagination,
  PaginationItem,
  Skeleton,
  Stack,
  Table,
  TableCell,
  TableCellHead,
  TableHead,
  TableRow,
  Text,
  Textarea,
  Toast,
  ToastTitle,
} from "@knowhow/ui";

import type { ConflictDispositionDto, ConflictStatusDto, ConflictSummaryDto } from "@knowhow/accounts/http-contract";

import { formatDate } from "../../lib/format-date.js";
import { useModalFocusTrap } from "../../lib/use-modal-focus-trap.js";

type BadgeTone = "danger" | "neutral" | "primary" | "success";

/** Distinct tone + label per disposition (spec's "Accessibility": label
 * text, not color alone, so the record below always carries both). */
const DISPOSITION_BADGE: Record<ConflictDispositionDto, { tone: BadgeTone; label: string }> = {
  unresolved: { tone: "danger", label: "Unresolved" },
  supersede: { tone: "primary", label: "Supersede" },
  split_scope: { tone: "neutral", label: "Split scope" },
};

/** Distinct tone + label per status — same accessibility requirement. */
const STATUS_BADGE: Record<ConflictStatusDto, { tone: BadgeTone; label: string }> = {
  active: { tone: "primary", label: "Active" },
  dismissed: { tone: "success", label: "Dismissed" },
  reverted: { tone: "danger", label: "Reverted" },
};

export interface ConflictActionTarget {
  conflict: ConflictSummaryDto;
  action: "dismiss" | "revert";
}

export interface ConflictsPanelProps {
  /** True while the initial (or a retried/paged) fetch is in flight. */
  loading: boolean;
  /** A user-facing message describing the last failed fetch, or `null`.
   * Blocks the table off-screen while set — a genuine load failure, not
   * the transient race banner below. */
  error: string | null;
  /** The "already resolved" race message (spec-reconciliation.md's "Race/
   * already-acted-on"), or `null`. Rendered with the same danger-toned
   * `Alert` treatment as `error` but does NOT block the table — the page
   * has already been silently re-fetched by the time this is set, so the
   * table underneath is current, not stale. */
  raceMessage: string | null;
  /** The current page of conflicts. */
  conflicts: ConflictSummaryDto[];
  /** Whether the logged-in session may dismiss/revert — resolved by
   * `ConflictsScreen` from `GET /session`, same mechanism as
   * `MembersScreen`. */
  isAdmin: boolean;
  /** The cursor for the next page, or `undefined` when this is the last
   * page — the "Next" pagination control is disabled exactly when this is
   * `undefined`. */
  nextCursor: string | undefined;
  onNextPage: () => void;
  onRetry: () => void;
  /** The row+action a modal is currently open for, or `null`. */
  actionTarget: ConflictActionTarget | null;
  actionSubmitting: boolean;
  actionError: string | null;
  onOpenAction: (conflict: ConflictSummaryDto, action: "dismiss" | "revert") => void;
  onCloseAction: () => void;
  onConfirmAction: (note: string) => void;
  /** A success message to show as a toast, or `null`. */
  toast: string | null;
}

/** Renders the full `/admin/conflicts` screen body from props alone. */
export function ConflictsPanel({
  loading,
  error,
  raceMessage,
  conflicts,
  isAdmin,
  nextCursor,
  onNextPage,
  onRetry,
  actionTarget,
  actionSubmitting,
  actionError,
  onOpenAction,
  onCloseAction,
  onConfirmAction,
  toast,
}: ConflictsPanelProps) {
  return (
    <Stack gap="lg" className="max-w-6xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        Conflicts
      </Heading>

      {loading ? (
        <Stack gap="xs" aria-label="Loading conflicts">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </Stack>
      ) : null}

      {error ? (
        <Alert tone="danger" role="alert">
          <Stack gap="2xs">
            <Text>{error}</Text>
            <Button intent="secondary" onClick={onRetry}>
              Retry
            </Button>
          </Stack>
        </Alert>
      ) : null}

      {!loading && !error && raceMessage ? (
        <Alert tone="danger" role="alert">
          <Text>{raceMessage}</Text>
        </Alert>
      ) : null}

      {!loading && !error && conflicts.length === 0 ? (
        <EmptyState>
          <EmptyStateTitle>No conflicts</EmptyStateTitle>
          <EmptyStateDescription>No fact conflicts have been detected yet.</EmptyStateDescription>
        </EmptyState>
      ) : null}

      {!loading && !error && conflicts.length > 0 ? (
        <>
          <ConflictsTable conflicts={conflicts} isAdmin={isAdmin} onOpenAction={onOpenAction} />
          <Pagination>
            <NextPageItem nextCursor={nextCursor} onNextPage={onNextPage} />
          </Pagination>
        </>
      ) : null}

      {actionTarget ? (
        <ConflictActionModal
          target={actionTarget}
          submitting={actionSubmitting}
          error={actionError}
          onCancel={onCloseAction}
          onConfirm={onConfirmAction}
        />
      ) : null}

      {toast ? (
        <div aria-live="polite" className="fixed bottom-md right-md">
          <Toast tone="success" role="status">
            <ToastTitle>{toast}</ToastTitle>
          </Toast>
        </div>
      ) : null}
    </Stack>
  );
}

interface ConflictsTableProps {
  conflicts: ConflictSummaryDto[];
  isAdmin: boolean;
  onOpenAction: (conflict: ConflictSummaryDto, action: "dismiss" | "revert") => void;
}

/** The conflicts table + rows, split out of `ConflictsPanel` so its per-row
 * action-eligibility branching doesn't add to the parent's complexity. */
function ConflictsTable({ conflicts, isAdmin, onOpenAction }: ConflictsTableProps) {
  return (
    <Table>
      <TableHead>
        <TableRow>
          <TableCellHead>Fact A</TableCellHead>
          <TableCellHead>Fact B</TableCellHead>
          <TableCellHead>Disposition</TableCellHead>
          <TableCellHead>Status</TableCellHead>
          <TableCellHead>Reasoning</TableCellHead>
          <TableCellHead>Detected</TableCellHead>
          {isAdmin ? <TableCellHead align="end">Actions</TableCellHead> : null}
        </TableRow>
      </TableHead>
      {conflicts.map((conflict) => (
        <ConflictRow key={conflict.id} conflict={conflict} isAdmin={isAdmin} onOpenAction={onOpenAction} />
      ))}
    </Table>
  );
}

interface ConflictRowProps {
  conflict: ConflictSummaryDto;
  isAdmin: boolean;
  onOpenAction: (conflict: ConflictSummaryDto, action: "dismiss" | "revert") => void;
}

function ConflictRow({ conflict, isAdmin, onOpenAction }: ConflictRowProps) {
  const canDismiss = conflict.disposition === "unresolved" && conflict.status === "active";
  const canRevert =
    (conflict.disposition === "supersede" || conflict.disposition === "split_scope") && conflict.status === "active";
  return (
    // `Table`/`TableRow` (packages/ui) render plain `<div>`s with no
    // `role="row"` of their own (a styling-only DS component, not a semantic
    // `<table>`) — `data-testid` is this file's test-scoping seam for "find
    // this row's own action button" rather than a real ARIA row role.
    <TableRow data-testid={`conflict-row-${conflict.id}`}>
      <TableCell>
        <span className="block max-w-xs truncate" title={conflict.factA.excerpt}>
          {conflict.factA.excerpt}
        </span>
      </TableCell>
      <TableCell>
        <span className="block max-w-xs truncate" title={conflict.factB.excerpt}>
          {conflict.factB.excerpt}
        </span>
      </TableCell>
      <TableCell>
        <Badge tone={DISPOSITION_BADGE[conflict.disposition].tone}>
          {DISPOSITION_BADGE[conflict.disposition].label}
        </Badge>
      </TableCell>
      <TableCell>
        <Badge tone={STATUS_BADGE[conflict.status].tone}>{STATUS_BADGE[conflict.status].label}</Badge>
      </TableCell>
      <TableCell>
        <span className="block max-w-xs truncate" title={conflict.reasoning}>
          {conflict.reasoning}
        </span>
      </TableCell>
      <TableCell>{formatDate(conflict.detectedAt)}</TableCell>
      {isAdmin ? (
        <TableCell align="end">
          {canDismiss ? (
            <Button intent="ghost" onClick={() => { onOpenAction(conflict, "dismiss"); }}>
              Dismiss
            </Button>
          ) : null}
          {canRevert ? (
            <Button intent="ghost" onClick={() => { onOpenAction(conflict, "revert"); }}>
              Revert
            </Button>
          ) : null}
        </TableCell>
      ) : null}
    </TableRow>
  );
}

interface NextPageItemProps {
  nextCursor: string | undefined;
  onNextPage: () => void;
}

/** The "Next" pagination control, split out of `ConflictsPanel` so its
 * enabled/disabled click+keydown branching doesn't add to the parent's
 * complexity. */
function NextPageItem({ nextCursor, onNextPage }: NextPageItemProps) {
  const hasNextPage = nextCursor !== undefined;
  return (
    <PaginationItem
      role="button"
      aria-label="Next page"
      tabIndex={hasNextPage ? 0 : -1}
      aria-disabled={!hasNextPage}
      className={hasNextPage ? undefined : "opacity-40 pointer-events-none cursor-not-allowed"}
      onClick={() => {
        if (hasNextPage) {
          onNextPage();
        }
      }}
      onKeyDown={(event) => {
        if (hasNextPage && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onNextPage();
        }
      }}
    >
      Next
    </PaginationItem>
  );
}

interface ConflictActionModalProps {
  target: ConflictActionTarget;
  submitting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (note: string) => void;
}

/** The dismiss/revert modal — composed from `IssueApiKeyModal`'s
 * form-in-modal shape (ApiKeysScreen.tsx), substituting a labeled
 * `Textarea` for the `Input`. Owns only its own local `note` draft; the
 * actual `POST` and its success/error handling live in `ConflictsScreen`
 * (passed down as `onConfirm`/`submitting`/`error`), same as this file's
 * header comment describes. */
function ConflictActionModal({ target, submitting, error, onCancel, onConfirm }: ConflictActionModalProps) {
  const [note, setNote] = useState("");
  const isDismiss = target.action === "dismiss";
  const title = isDismiss ? "Dismiss conflict" : "Revert resolution";
  // Deliberately distinct from the row's own "Dismiss"/"Revert" trigger
  // button (same "Confirm revoke"/"Confirm remove" convention ApiKeysScreen/
  // MembersScreen already use) — both buttons coexist in the DOM while the
  // modal is open (packages/ui's `Modal` has no portal/aria-hidden
  // background management), so reusing the same label would leave two
  // same-named buttons with no way to disambiguate them by accessible name.
  const confirmLabel = isDismiss ? "Confirm dismiss" : "Confirm revert";
  const submittingLabel = isDismiss ? "Dismissing…" : "Reverting…";
  const noteIsEmpty = note.trim().length === 0;
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef, onCancel);

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (submitting || noteIsEmpty) {
      return;
    }
    onConfirm(note);
  }

  return (
    <Modal>
      <ModalOverlay />
      <ModalPanel role="dialog" aria-modal="true" aria-labelledby="conflict-action-title">
        <div ref={panelRef}>
        <ModalHeader>
          <Heading size="lg" as="h2" id="conflict-action-title">
            {title}
          </Heading>
        </ModalHeader>
        <ModalBody>
          <form onSubmit={(e) => { void handleSubmit(e); }} noValidate>
            <Stack gap="md">
              <Text tone="muted">
                {isDismiss
                  ? "This marks the conflict as dismissed. A note is required for the audit trail."
                  : "This undoes the automated resolution. A note is required for the audit trail."}
              </Text>
              <Field>
                <FieldLabel id="conflict-note-label">Note</FieldLabel>
                <Textarea
                  id="conflict-note"
                  aria-labelledby="conflict-note-label"
                  required
                  value={note}
                  onChange={(event) => { setNote(event.target.value); }}
                />
              </Field>
              {error ? (
                <Alert tone="danger" role="alert">
                  <Stack gap="2xs">
                    <Text>{error}</Text>
                    <Button
                      type="button"
                      intent="secondary"
                      onClick={() => {
                        if (!noteIsEmpty) {
                          onConfirm(note);
                        }
                      }}
                    >
                      Retry
                    </Button>
                  </Stack>
                </Alert>
              ) : null}
            </Stack>
            <ModalFooter>
              <Button type="button" intent="ghost" onClick={onCancel} disabled={submitting}>
                Cancel
              </Button>
              <Button type="submit" intent="primary" disabled={submitting || noteIsEmpty}>
                {submitting ? submittingLabel : confirmLabel}
              </Button>
            </ModalFooter>
          </form>
        </ModalBody>
        </div>
      </ModalPanel>
    </Modal>
  );
}
