/* eslint-disable security/detect-non-literal-fs-filename -- the proposal queue's own computed paths (state dir + fixed names, never user-supplied); the single funnel for this store's fs access */
export { chmodSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
