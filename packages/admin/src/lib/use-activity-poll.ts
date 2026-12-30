// Polls the Home "activity" read model (docs/specs/spec-activity.md): a
// setTimeout chain (never overlapping requests), paused while the tab is
// hidden, refetching on becoming visible, backing off 10/20/40/60s on
// failure and resetting on success. Stops on unmount, on 401 (the api client
// is already redirecting to login) and on 404 (ACTIVITY_ENABLED=false).
import { useEffect, useRef, useState } from "react";

import type { GetActivityResponse } from "@knowhow/accounts/http-contract";

import { ApiHttpError } from "../api/client";

export const ACTIVITY_POLL_INTERVAL_MS = 10_000;
export const ACTIVITY_BACKOFF_MS = [10_000, 20_000, 40_000, 60_000];

export interface ActivityPollState {
  data: GetActivityResponse | null;
  /** The last request failed (data, if any, is stale). */
  failed: boolean;
  /** The server answered 404: the feature is off, hide the section. */
  disabled: boolean;
}

// 404 hides the section (feature off); 401 just stops (the client redirects).
const TERMINAL_STATUS_STATE = new Map<number, ActivityPollState | null>([
  [404, { data: null, failed: false, disabled: true }],
  [401, null],
]);

const statusOf = (cause: unknown): number => (cause instanceof ApiHttpError ? cause.status : 0);

const nextDelay = (failures: number, intervalMs: number, backoffMs: number[]): number =>
  failures === 0 ? intervalMs : (backoffMs[Math.min(failures, backoffMs.length) - 1] ?? intervalMs);

export function useActivityPoll(
  fetchActivity: () => Promise<GetActivityResponse>,
  intervalMs: number = ACTIVITY_POLL_INTERVAL_MS,
  backoffMs: number[] = ACTIVITY_BACKOFF_MS,
): ActivityPollState {
  const [state, setState] = useState<ActivityPollState>({ data: null, failed: false, disabled: false });
  // The latest fetcher, so a new closure per render never restarts the chain.
  const fetcher = useRef(fetchActivity);
  fetcher.current = fetchActivity;

  useEffect(() => {
    let stopped = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;

    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (stopped || document.visibilityState === "hidden") return;
      timer = setTimeout(run, delay);
    };

    async function run() {
      if (stopped || inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const data = await fetcher.current();
        if (stopped) return;
        failures = 0;
        setState({ data, failed: false, disabled: false });
      } catch (cause) {
        if (stopped) return;
        const status = statusOf(cause);
        if (TERMINAL_STATUS_STATE.has(status)) {
          stopped = true;
          const terminal = TERMINAL_STATUS_STATE.get(status);
          if (terminal) setState(terminal);
          return;
        }
        failures += 1;
        setState((previous) => ({ ...previous, failed: true }));
      } finally {
        inFlight = false;
      }
      schedule(nextDelay(failures, intervalMs, backoffMs));
    }

    const onVisibility = () => {
      if (document.visibilityState === "hidden") clearTimeout(timer);
      else if (!inFlight) void run();
    };

    document.addEventListener("visibilitychange", onVisibility);
    void run();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, backoffMs]);

  return state;
}
