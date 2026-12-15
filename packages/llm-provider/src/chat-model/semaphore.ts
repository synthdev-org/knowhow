/** Counting semaphore backing each adapter's client-side concurrency gate
 * (ADR 0008 amendments). Size 1 behaves exactly like the old `mutexTail`
 * promise chain: FIFO, one at a time. Internal to chat-model/ — not exported
 * from the barrel. */
export class Semaphore {
  private free: number;
  private readonly waiters: Array<() => void> = [];

  constructor(size: number) {
    if (!Number.isInteger(size) || size < 1) {
      throw new Error(`concurrency must be a positive integer, got ${size}`);
    }
    this.free = size;
  }

  /** Runs `fn` once a slot is free; the slot is released even if `fn` throws,
   * so a failed call never starves the queue behind it. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) {
      this.free--;
    } else {
      // The releaser hands its slot straight to us (free is not incremented).
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.free++;
    }
  }
}
