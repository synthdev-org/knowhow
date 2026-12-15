import { describe, expect, it } from "vitest";

import { Semaphore } from "./semaphore.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("Semaphore", () => {
  it("runs one task at a time, FIFO, at size 1", async () => {
    const sem = new Semaphore(1);
    const order: string[] = [];
    const gate = deferred();
    const a = sem.run(async () => {
      order.push("a-start");
      await gate.promise;
      order.push("a-end");
    });
    const b = sem.run(async () => void order.push("b"));
    await Promise.resolve();
    expect(order).toEqual(["a-start"]);
    gate.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(["a-start", "a-end", "b"]);
  });

  it("allows up to `size` tasks in flight and queues the rest", async () => {
    const sem = new Semaphore(2);
    let inFlight = 0;
    let peak = 0;
    const gates = [deferred(), deferred(), deferred()];
    const tasks = gates.map((g) =>
      sem.run(async () => {
        peak = Math.max(peak, ++inFlight);
        await g.promise;
        inFlight--;
      }),
    );
    await Promise.resolve();
    expect(inFlight).toBe(2);
    gates.forEach((g) => g.resolve());
    await Promise.all(tasks);
    expect(peak).toBe(2);
  });

  it("releases the slot when a task throws", async () => {
    const sem = new Semaphore(1);
    await expect(sem.run(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(sem.run(async () => "ok")).resolves.toBe("ok");
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects invalid size %s", (size) => {
    expect(() => new Semaphore(size)).toThrow(/positive integer/);
  });
});
