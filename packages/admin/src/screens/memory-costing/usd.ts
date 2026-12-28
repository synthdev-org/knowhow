// USD <-> integer micro-USD at the UI edge (spec-shared-memory.md P4-D3). Math.round absorbs float drift (19.99 * 1e6).
export const MICRO = 1_000_000;
export const usdToMicro = (usd: string | number): number => Math.round(Number(usd) * MICRO);
export const microToUsd = (micro: number): string => String(micro / MICRO);
