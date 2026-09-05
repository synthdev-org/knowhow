// Minimal ambient declaration for `picomatch` (this workspace's pinned
// picomatch@4.0.5 ships no type definitions of its own, and no
// `@types/picomatch` package is resolved anywhere in pnpm-lock.yaml — it has
// only ever been a dev-tooling transitive of vite/vitest/tinyglobby/
// dependency-cruiser until this module's package.json, see path-filter.ts).
// Covers only the surface this module actually uses (the callable compiler
// plus its static `isMatch` helper), not picomatch's full API.
declare module "picomatch" {
  interface PicomatchOptions {
    readonly strictBrackets?: boolean;
    readonly strictSlashes?: boolean;
    readonly dot?: boolean;
    readonly nocase?: boolean;
    readonly windows?: boolean;
  }

  interface Picomatch {
    (pattern: string | readonly string[], options?: PicomatchOptions): (input: string) => boolean;
    isMatch(input: string, pattern: string | readonly string[], options?: PicomatchOptions): boolean;
  }

  const picomatch: Picomatch;
  export = picomatch;
}
