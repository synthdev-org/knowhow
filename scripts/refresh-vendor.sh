#!/usr/bin/env bash
# Packs the two packages knowhow-enterprise consumes into its vendor/ directory and records the commit.
# Usage: scripts/refresh-vendor.sh /path/to/knowhow-enterprise
set -euo pipefail
dest="${1:?usage: refresh-vendor.sh <knowhow-enterprise checkout>}/vendor"
root="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$dest"
(cd "$root" && pnpm exec tsc -b packages/tier1-ports packages/oidc-test-fixtures)
for pkg in tier1-ports oidc-test-fixtures; do
  (cd "$root/packages/$pkg" && pnpm pack --pack-destination "$dest")
done
git -C "$root" rev-parse HEAD > "$dest/OPEN_REPO_SHA"
