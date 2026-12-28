import { useEffect } from "react";

/** Clears a transient message (`set(null)`) after `ms`; the timer is dropped when the message changes or the screen unmounts. */
export function useAutoDismiss(message: string | null, set: (next: null) => void, ms: number): void {
  useEffect(() => {
    if (message === null) return;
    const timer = setTimeout(() => {
      set(null);
    }, ms);
    return () => {
      clearTimeout(timer);
    };
  }, [message, set, ms]);
}
