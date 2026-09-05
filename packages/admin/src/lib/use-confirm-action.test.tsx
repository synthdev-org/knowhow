// Unit tests for useConfirmAction (code-review finding — extracted from
// three near-identical hand-rolled copies in ApiKeysScreen/MembersScreen/
// OAuthClientsScreen; rule-testing rule 1: new logic requires a unit test in
// the same change). ApiKeysScreen.test.tsx/MembersScreen.test.tsx/
// OAuthClientsScreen.test.tsx already cover this hook indirectly through
// each screen's own revoke/remove UI; these tests exercise the hook's own
// state machine directly and in isolation.
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useConfirmAction } from "./use-confirm-action.js";

describe("useConfirmAction", () => {
  it("starts with no id armed and no errors", () => {
    const { result } = renderHook(() => useConfirmAction<string>(async () => {}));

    expect(result.current.confirmingId).toBeNull();
    expect(result.current.errors).toEqual({});
  });

  it("arms an id via confirm(), and cancel() disarms it without running the action", () => {
    const execute = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useConfirmAction<string>(execute));

    act(() => {
      result.current.confirm("row-1");
    });
    expect(result.current.confirmingId).toBe("row-1");

    act(() => {
      result.current.cancel("row-1");
    });
    expect(result.current.confirmingId).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });

  it("cancel() also clears a previously recorded error for that id, so no live 'Retry' survives a Cancel click (bug fix)", async () => {
    const execute = vi.fn().mockRejectedValueOnce(new Error("boom"));
    const { result } = renderHook(() => useConfirmAction<string>(execute));

    act(() => {
      result.current.confirm("row-1");
    });
    await act(async () => {
      await result.current.run("row-1");
    });
    expect(result.current.errors["row-1"]).toBeDefined();

    act(() => {
      result.current.cancel("row-1");
    });

    expect(result.current.confirmingId).toBeNull();
    expect(result.current.errors["row-1"]).toBeUndefined();
  });

  it("cancel() for one id never clears another id's recorded error", async () => {
    const execute = vi.fn().mockRejectedValue(new Error("boom"));
    const { result } = renderHook(() => useConfirmAction<string>(execute));

    await act(async () => {
      await result.current.run("row-1");
    });
    await act(async () => {
      await result.current.run("row-2");
    });

    act(() => {
      result.current.cancel("row-1");
    });

    expect(result.current.errors["row-1"]).toBeUndefined();
    expect(result.current.errors["row-2"]).toBeDefined();
  });

  it("run() disarms the confirming id on success and clears any prior error for that id", async () => {
    const execute = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useConfirmAction<string>(execute));

    act(() => {
      result.current.confirm("row-1");
    });
    await act(async () => {
      await result.current.run("row-1");
    });

    expect(execute).toHaveBeenCalledWith("row-1");
    expect(result.current.confirmingId).toBeNull();
    expect(result.current.errors).toEqual({});
  });

  it("run() records a per-id error on failure and leaves other ids' state untouched", async () => {
    const execute = vi.fn().mockRejectedValue(new Error("boom"));
    const { result } = renderHook(() => useConfirmAction<string>(execute));

    act(() => {
      result.current.confirm("row-1");
    });
    await act(async () => {
      await result.current.run("row-1");
    });

    // D12 (no auto-retry): a failed run leaves the row still armed and
    // surfaces a per-id error — nothing here resubmits on its own; only an
    // explicit second run() (the row's own "Retry" button) does.
    expect(result.current.confirmingId).toBe("row-1");
    expect(result.current.errors["row-1"]).toBe("Something went wrong. Try again.");
    expect(result.current.errors["row-2"]).toBeUndefined();
  });

  it("a retried run() that succeeds clears the previously recorded error", async () => {
    const execute = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce(undefined);
    const { result } = renderHook(() => useConfirmAction<string>(execute));

    await act(async () => {
      await result.current.run("row-1");
    });
    expect(result.current.errors["row-1"]).toBeDefined();

    await act(async () => {
      await result.current.run("row-1");
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.current.errors["row-1"]).toBeUndefined();
  });

  it("submittingId is set for the duration of run() and cleared afterward", async () => {
    let resolveExecute!: () => void;
    const execute = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveExecute = resolve;
        }),
    );
    const { result } = renderHook(() => useConfirmAction<string>(execute));

    act(() => {
      result.current.confirm("row-1");
    });
    expect(result.current.submittingId).toBeNull();

    let runPromise!: Promise<void>;
    act(() => {
      runPromise = result.current.run("row-1");
    });
    expect(result.current.submittingId).toBe("row-1");

    await act(async () => {
      resolveExecute();
      await runPromise;
    });
    expect(result.current.submittingId).toBeNull();
  });

  it("cancel() is a no-op while the id's run() is still in flight (bug fix: execute cannot be aborted, so disarming early would hide the confirm UI while the mutation completed anyway)", async () => {
    let resolveExecute!: () => void;
    const execute = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveExecute = resolve;
        }),
    );
    const { result } = renderHook(() => useConfirmAction<string>(execute));

    act(() => {
      result.current.confirm("row-1");
    });
    let runPromise!: Promise<void>;
    act(() => {
      runPromise = result.current.run("row-1");
    });

    // The admin clicks "Cancel" while the DELETE is still in flight.
    act(() => {
      result.current.cancel("row-1");
    });
    expect(result.current.confirmingId).toBe("row-1");

    await act(async () => {
      resolveExecute();
      await runPromise;
    });
    expect(execute).toHaveBeenCalledTimes(1);

    // Once the run has actually finished, cancel() works normally again.
    act(() => {
      result.current.cancel("row-1");
    });
    expect(result.current.confirmingId).toBeNull();
  });

  it("uses the caller-supplied describeError override instead of the shared default", async () => {
    const execute = vi.fn().mockRejectedValue(new Error("boom"));
    const describeError = vi.fn().mockReturnValue("custom copy");
    const { result } = renderHook(() => useConfirmAction<string>(execute, { describeError }));

    await act(async () => {
      await result.current.run("row-1");
    });

    await waitFor(() => {
      expect(result.current.errors["row-1"]).toBe("custom copy");
    });
    expect(describeError).toHaveBeenCalled();
  });
});
