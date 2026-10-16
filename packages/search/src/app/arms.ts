// plan-workstream-6.md A2 — multi-query arm runner. Arms are separate
// `searchCandidates` calls (each its own tenant-scoped transaction, rule 9)
// run in waves of ARM_CONCURRENCY, primary first. Every arm is settled, never
// left in flight or unhandled, before the caller decides what a failure means.

/** Max concurrently in-flight arms per search (pool is `max` 10 per replica). */
export const ARM_CONCURRENCY = 2;

export async function runArms<T>(
  count: number,
  run: (index: number) => Promise<T>,
  concurrency: number = ARM_CONCURRENCY,
): Promise<PromiseSettledResult<T>[]> {
  const settled = new Array<PromiseSettledResult<T>>(count);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < count) {
      const index = next++;
      try {
        settled[index] = { status: "fulfilled", value: await run(index) };
      } catch (reason) {
        settled[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));
  return settled;
}
