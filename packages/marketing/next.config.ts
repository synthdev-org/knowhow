import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// Static export per docs/adr/0002-marketing-site-separate-from-wiki.md: this
// package ships inside the existing apps/server deployable, whose
// composition root serves this build's static output at a mount point
// (e.g. /) — no Node server of its own.
const nextConfig: NextConfig = {
  output: "export",
  // Pin explicitly: an unrelated package-lock.json in $HOME (outside this
  // repo entirely) makes Turbopack's root auto-detection pick the wrong
  // directory otherwise. Points at the pnpm-workspace root (not this
  // package's own dir) so Turbopack can trace module resolution through
  // pnpm's workspace node_modules/.pnpm symlink structure.
  turbopack: {
    root: fileURLToPath(new URL("../..", import.meta.url)),
  },
};

export default nextConfig;
