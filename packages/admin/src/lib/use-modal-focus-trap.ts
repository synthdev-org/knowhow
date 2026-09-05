// Shared Modal focus-trap + focus-return hook (code-review finding —
// `ConnectorsPanel.tsx`'s `ClearQuarantineConfirmModal` was originally the
// only one of this package's several form-in-`Modal` components
// (`MembersScreen`'s invite modal, `ApiKeysScreen`'s issue modal,
// `OAuthClientsScreen`'s register modal, `ConflictsPanel`'s dismiss/revert
// modal) that got this treatment — every other modal left a keyboard/
// screen-reader user with no Escape-to-close, and Tab/Shift+Tab free to
// wander into background page content while the dialog was open, an ARIA
// APG modal-dialog-pattern gap (UX & Design → Accessibility). All five now
// wire this hook in. `@knowhow/ui`'s `Modal` provides neither today (same
// limitation `ConnectorsPanel.tsx`'s original header comment on this hook
// noted) — this is every modal caller's own behavior to provide, not the
// shared component's.
import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** On mount: remembers the element that had focus (the triggering button),
 *  moves focus to the Modal's first focusable element. While mounted:
 *  Tab/Shift+Tab cycles stay inside `panelRef`'s subtree; Escape invokes
 *  `onEscape`. On unmount (confirm, cancel, or Escape — every path that
 *  removes the Modal from the tree): returns focus to the remembered
 *  triggering element. */
export function useModalFocusTrap(panelRef: RefObject<HTMLElement | null>, onEscape: () => void): void {
  // Latest-ref: some callers (e.g. ApiKeysScreen's issue modal, which swaps
  // between a "collect fields" view and a subsequent "key issued" view
  // inside the same mounted Modal) need Escape's behavior to follow current
  // state rather than whatever `onEscape` closure existed when this hook's
  // effect first ran.
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;

    function focusableElements(): HTMLElement[] {
      if (!panel) return [];
      return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
    }

    focusableElements()[0]?.focus();

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        onEscapeRef.current();
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const elements = focusableElements();
      if (elements.length === 0) {
        return;
      }
      const first = elements[0]!;
      const last = elements[elements.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !panel?.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !panel?.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      previouslyFocused?.focus();
    };
    // Runs once per mount/unmount of the Modal that owns this hook — every
    // caller only ever mounts the Modal conditionally from a `null`/target
    // state, so there is no "same instance, target changed" case to react
    // to (mirrors this hook's original ConnectorsPanel.tsx precedent).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
