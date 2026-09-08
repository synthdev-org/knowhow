#!/usr/bin/env node
// Bundles one apps/* deployable's first-party code (that app + every
// @knowhow/* workspace package it depends on, transitively) into a single
// minified ESM file with esbuild, leaving genuine third-party npm packages
// as external `import`s to be satisfied by a real node_modules at runtime.
// Also assembles a self-contained "runtime root" staging directory the
// Dockerfile copies verbatim into the runtime image — no other source,
// tests, or docs from the rest of the monorepo.
//
// Why not `--packages=external`: pnpm symlinks workspace packages
// (@knowhow/*) into node_modules too, so esbuild's built-in "resolved to
// node_modules => external" heuristic would incorrectly externalize our own
// first-party packages right along with real third-party ones — the whole
// point here is to inline the former and only leave the latter external.
// Instead we walk the workspace's package.json graph ourselves to build an
// explicit external list containing only genuine third-party dependency
// names, and pass those one-by-one via esbuild's `external` option.
//
// Path-depth note (apps/server-specific, but harmless for any other app):
// a few of apps/server's own modules (bootstrap/migrate.ts,
// bootstrap/migration-order.ts, config/marketing.config.ts) locate
// repo-relative runtime assets (migration *.sql files, tools/module-graph.json)
// by walking up from their own `import.meta.url` — they were written
// assuming tsc's per-file dist/ output, which mirrors src/'s nesting depth
// (dist/bootstrap/migrate.js sits exactly as deep as src/bootstrap/migrate.ts
// did). A single bundled file collapses every original module's
// `import.meta.url` to one shared value (the bundle file's own), so the
// bundle's OWN location must sit at that same depth for the existing
// "../../../../" arithmetic to keep landing on the real repo root — hence
// the extra `dist/bundle/` nesting below (apps/<app>/dist/bundle/main.js is
// 4 path segments under the runtime root, matching apps/<app>/src/bootstrap/
// or apps/<app>/src/config/). This is a build/packaging placement choice,
// not a code change.
//
// Usage: node tools/build-bundle.mjs <appName> [variant]
// (or APP_NAME=<appName> BUILD_VARIANT=<variant> node tools/build-bundle.mjs)
// variant is "managed" (default) or "self-hosted".
//
// SELF-HOSTED BUILD VARIANT (spec-self-hosted.md Decision 1's 2026-08-04
// amendment; spec-licensing.md Decision 4; plan-deliver-licensing.md §1/§2
// Phase 0/§8.1): one bundling pipeline, two build-time-configured outputs —
// never a second entry point or composition-root variant (apps/server/src/main.ts
// stays the SAME single source for both). The mechanism is esbuild's own
// `define` + dead-code elimination, already required by this file's
// minification step:
//   - `variant === "self-hosted"` sets `define["process.env.LICENSING_MODE"]`
//     to the literal string `"self_hosted"`. main.ts computes
//     `licensingConfig.mode` from `process.env.LICENSING_MODE === "managed"
//     ? "managed" : "self_hosted"` (apps/server/src/config/licensing.config.ts)
//     — once esbuild substitutes that env-var read with a compile-time
//     constant, the ternary folds to the literal `"self_hosted"`, the
//     `if (licensingConfig.mode === "self_hosted") {...} else {...}` branch
//     in main.ts's composition root becomes provably always-true, and
//     esbuild's minifier (already enabled) dead-code-eliminates the `else`
//     branch — which is the ONLY place `ManagedTenantSource`/
//     `PostgresTenantLicenseStore` are constructed (main.ts's own header
//     comment on that import states this invariant explicitly). No customer
//     env var can ever reach that branch in a self-hosted image, closing the
//     2026-08-04 security-review finding.
//   - The SAME `define` mechanism also bakes in the four other
//     self-hosted-sensitive constants spec-licensing.md requires be "baked
//     into the image at build time — never customer-configurable, never
//     read from an env var or mounted file": `LICENSING_PUBLIC_KEYS`
//     (Decision 1), `LICENSING_PHONE_HOME_ENDPOINT_URL` and
//     `LICENSING_PHONE_HOME_RESPONSE_PUBLIC_KEY_PEM` (Decision 2), and
//     `LICENSING_STATE_INTEGRITY_SECRET` (Decision 3). Each is read from
//     THIS SCRIPT's own `process.env` — the Docker build stage's
//     environment (populated by the build pipeline/CI secrets), never the
//     running container's — and substituted via `define` for the matching
//     `process.env.LICENSING_*` read in
//     apps/server/src/config/licensing.config.ts, exactly like
//     `LICENSING_MODE` above. Once substituted, that source expression is a
//     compile-time string literal baked into the bundle; nothing an operator
//     sets in the self-hosted container's own runtime environment (e.g. via
//     docker-compose.yml or `docker run -e`) can reach it, because the code
//     that would have read it no longer exists. `LICENSING_LICENSE_TOKEN`/
//     `LICENSING_LICENSE_FILE_PATH` are deliberately NOT baked in here — the
//     customer's own issued license token is meant to be customer-supplied
//     (spec-licensing.md Decision 1) — nor are the plain numeric tuning
//     knobs (`LICENSING_PHONE_HOME_INTERVAL_MS` etc.), which carry no
//     forgery risk.
//   - Output goes to a DISTINCT directory — `dist/runtime-root-self-hosted/`,
//     never the managed variant's `dist/runtime-root/` — so the two are
//     structurally unambiguous at the filesystem/publish-tag level too
//     (plan-deliver-licensing.md §2 Phase 0's tag/channel-separation
//     deliverable — this script's caller, e.g. the CI publish step, is
//     expected to tag/push each directory's image under distinct
//     identifiers, never a shared default tag).
//   - VERIFICATION (plan-deliver-licensing.md §8.1's rewritten test — "not a
//     minified-symbol grep"): esbuild's own build metafile (module-graph-level
//     build metadata, requested via `metafile: true`) is inspected after the
//     self-hosted build — if either `managed-tenant-source.ts` or
//     `postgres-tenant-license-store.ts`'s source path appears anywhere in
//     `metafile.inputs`, the module was pulled into the bundle despite the
//     `define`, and this script fails loudly rather than shipping a
//     regressed image. A minifier could rename an identifier and still pass
//     a text grep; it cannot make a module vanish from the metafile's own
//     module graph if that module is genuinely still reachable.
//
// Emits apps/<appName>/dist/runtime-root/ (managed) or
// apps/<appName>/dist/runtime-root-self-hosted/ (self-hosted), a directory
// tree ready to become
// the runtime image's filesystem root as-is:
//   apps/<appName>/dist/bundle/main.js   minified ESM bundle, no sourcemap
//   package.json                         {"type":"module","dependencies":{...}}
//                                        — only the third-party deps the
//                                        bundle still `import`s at runtime,
//                                        each pinned to the EXACT version the
//                                        workspace's frozen-lockfile install
//                                        resolved (see pinVersions below) so
//                                        the runtime `pnpm install --prod`
//                                        can never drift onto dependency
//                                        versions CI didn't test.
//   pnpm-workspace.yaml                  carries over the workspace's
//                                        onlyBuiltDependencies allow-list so
//                                        the runtime `pnpm install --prod`
//                                        doesn't silently skip postinstall
//                                        scripts the real install already
//                                        vetted and allowed
//   tools/module-graph.json              copied verbatim, if present
//   packages/<dir>/src/adapters/postgres/migrations/*.sql
//                                        copied for every reachable
//                                        first-party module that has one —
//                                        the only "packages/*/src" content
//                                        that ships, and it's DDL data the
//                                        app applies at boot, not business
//                                        logic/source.
//   <manifest-declared bundle assets>    each entry of the target app
//                                        package.json's
//                                        "knowhow.bundleAssets" array
//                                        ({ from, to, required }) is copied
//                                        from <repo root>/<from> to
//                                        <runtime root>/<to>. This is how an
//                                        app ships non-code runtime assets
//                                        that aren't discoverable from the
//                                        @knowhow/* dependency walk — e.g.
//                                        apps/server declares
//                                        packages/marketing's Next.js
//                                        static-export output (out/), which
//                                        bootstrap/marketing-server.ts
//                                        serves at runtime and refuses to
//                                        boot without (docs/adr/0002, 0003).
//                                        A `required: true` asset that is
//                                        missing fails THIS step loudly
//                                        (its `prebundle` build step was
//                                        skipped) instead of crash-looping
//                                        the deployable at startup.
//   <manifest-declared worker bundles>   each entry of the target app
//                                        package.json's
//                                        "knowhow.workerBundles" array
//                                        ({ entry, outfile }) is bundled as
//                                        its OWN standalone, minified,
//                                        source-free esbuild output —
//                                        separately from the main
//                                        apps/<appName>/dist/bundle/main.js
//                                        bundle above, reusing the same
//                                        `external` third-party list — and
//                                        written to <runtime root>/<outfile>.
//                                        This is how an app ships a
//                                        `worker_threads.Worker` entry point:
//                                        a Worker is spawned pointed at a
//                                        file path Node resolves itself, so
//                                        esbuild's own main-entry-point graph
//                                        never sees or bundles it just by
//                                        being referenced from application
//                                        code. E.g. apps/server declares
//                                        packages/indexing's code-analysis
//                                        worker thread script here, emitted
//                                        as a sibling of the main bundle
//                                        (apps/server/dist/bundle/code-
//                                        analysis-worker-thread.js) so
//                                        `CodeAnalysisWorkerRunner` can find
//                                        it via a same-directory lookup from
//                                        its own `import.meta.url` at
//                                        runtime (spec-self-hosted.md
//                                        Decision 1 — no raw .ts source, no
//                                        `tsx`, ships in this image).

import { build } from "esbuild";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  cpSync,
  readdirSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

// --- pure helpers (exported for unit tests — see tools/build-bundle.test.mjs)

/**
 * Extracts pnpm-workspace.yaml's `onlyBuiltDependencies` allow-list from the
 * file's raw text, using a real YAML parser (never a regex — any legal YAML
 * variation the regex missed used to silently yield an empty allow-list).
 *
 * Returns:
 *   - string[] (non-empty) when the key is present and valid;
 *   - null when the key is genuinely absent (the workspace declares no
 *     allow-list, so there is nothing to carry into the runtime root);
 * Throws (loudly failing the build) when:
 *   - the text is not parseable YAML at all;
 *   - the key is present but empty, null, not an array, or contains
 *     non-string entries — a present-but-unextractable allow-list must never
 *     silently degrade to "no allow-list".
 */
/**
 * Parses pnpm-workspace.yaml's raw text and asserts it's a YAML mapping —
 * the shared parse+shape-check both `extractOnlyBuiltDependencies` and
 * `extractAllowBuilds` need before reading their own key out of `doc`.
 * Throws (loudly failing the build) on unparseable YAML or a non-mapping
 * root (array/scalar/null).
 */
function parseWorkspaceYamlMapping(yamlText) {
  let doc;
  try {
    doc = parseYaml(yamlText);
  } catch (error) {
    throw new Error(
      `pnpm-workspace.yaml is not parseable YAML: ${error.message}`,
    );
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    let kind;
    if (doc === null) {
      kind = "null";
    } else if (Array.isArray(doc)) {
      kind = "an array";
    } else {
      kind = typeof doc;
    }
    throw new Error(
      `pnpm-workspace.yaml did not parse to a YAML mapping (got ${kind})`,
    );
  }
  return doc;
}

export function extractOnlyBuiltDependencies(yamlText) {
  const doc = parseWorkspaceYamlMapping(yamlText);
  if (!Object.hasOwn(doc, "onlyBuiltDependencies")) {
    return null;
  }
  const list = doc.onlyBuiltDependencies;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(
      `pnpm-workspace.yaml has an onlyBuiltDependencies key, but it is not a non-empty list ` +
        `(got: ${JSON.stringify(list)}). Fix the file — a present-but-empty allow-list would ` +
        `silently block vetted postinstall scripts in the runtime install.`,
    );
  }
  const invalid = list.filter((entry) => typeof entry !== "string" || entry.trim() === "");
  if (invalid.length > 0) {
    throw new Error(
      `pnpm-workspace.yaml's onlyBuiltDependencies contains non-string/empty entries: ` +
        `${JSON.stringify(invalid)}`,
    );
  }
  return list;
}

/**
 * Extracts pnpm-workspace.yaml's `allowBuilds` map from the file's raw text.
 *
 * `onlyBuiltDependencies` alone is NOT sufficient on the pnpm version this
 * repo pins (confirmed empirically against a standalone runtime-root
 * install): pnpm still answers `ERR_PNPM_IGNORED_BUILDS` for
 * sharp/protobufjs/@google/genai unless this explicit per-package boolean
 * map (the same shape `pnpm approve-builds` writes) is ALSO present and
 * every listed package is set to `true` — `onlyBuiltDependencies` only
 * marks a package as a build-script *candidate*, `allowBuilds` is the
 * actual per-package approval pnpm gates on.
 *
 * Returns:
 *   - Record<string, boolean> (non-empty) when the key is present and valid;
 *   - null when genuinely absent (mirrors extractOnlyBuiltDependencies'
 *     own null-when-absent contract);
 * Throws (loudly failing the build) when:
 *   - the text is not parseable YAML at all;
 *   - the key is present but not a non-empty plain object, or any value
 *     isn't a boolean — a present-but-unextractable map must never
 *     silently degrade to "no map".
 */
export function extractAllowBuilds(yamlText) {
  const doc = parseWorkspaceYamlMapping(yamlText);
  if (!Object.hasOwn(doc, "allowBuilds")) {
    return null;
  }
  const map = doc.allowBuilds;
  if (typeof map !== "object" || map === null || Array.isArray(map) || Object.keys(map).length === 0) {
    throw new Error(
      `pnpm-workspace.yaml has an allowBuilds key, but it is not a non-empty mapping ` +
        `(got: ${JSON.stringify(map)}). Fix the file — a present-but-empty allow map would ` +
        `silently block vetted postinstall scripts in the runtime install.`,
    );
  }
  const invalid = Object.entries(map).filter(([, value]) => typeof value !== "boolean");
  if (invalid.length > 0) {
    throw new Error(
      `pnpm-workspace.yaml's allowBuilds contains non-boolean values: ` +
        `${JSON.stringify(Object.fromEntries(invalid))}`,
    );
  }
  return map;
}

/**
 * Reads the target app package.json's `knowhow.bundleAssets` manifest — the
 * app-declared list of non-code runtime assets to copy into the runtime
 * root — and returns it normalized: [{ from, to, required }].
 *
 * Absent manifest (no "knowhow" field, or no "bundleAssets" in it) means the
 * app declares no extra assets: returns []. Anything malformed throws — a
 * typo here must fail the build, not silently ship an image missing a
 * runtime asset.
 */
export function selectBundleAssets(pkgJson) {
  const manifest = pkgJson?.knowhow?.bundleAssets;
  if (manifest === undefined) return [];
  if (!Array.isArray(manifest)) {
    throw new Error(
      `${pkgJson?.name ?? "app"} package.json's knowhow.bundleAssets must be an array ` +
        `(got: ${JSON.stringify(manifest)})`,
    );
  }
  return manifest.map((entry, i) => {
    const label = `${pkgJson?.name ?? "app"} knowhow.bundleAssets[${i}]`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${label} must be an object with "from" and "to" (got: ${JSON.stringify(entry)})`);
    }
    const { from, to, required } = entry;
    for (const [key, value] of [["from", from], ["to", to]]) {
      if (typeof value !== "string" || value.trim() === "") {
        throw new Error(`${label}.${key} must be a non-empty string (got: ${JSON.stringify(value)})`);
      }
      if (path.isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
        throw new Error(
          `${label}.${key} must be a repo-relative path without ".." segments (got: ${JSON.stringify(value)})`,
        );
      }
    }
    if (required !== undefined && typeof required !== "boolean") {
      throw new Error(`${label}.required must be a boolean when present (got: ${JSON.stringify(required)})`);
    }
    return { from, to, required: required === true };
  });
}

/**
 * Reads the target app package.json's `knowhow.workerBundles` manifest — the
 * app-declared list of extra `worker_threads` entry points that must ship as
 * their OWN standalone, source-free bundle (same rationale as
 * `bundleAssets` above, but for code rather than static assets): a
 * `worker_threads.Worker` is spawned pointed at a file path Node resolves
 * itself, entirely outside esbuild's own module graph for the main
 * `apps/<app>/src/main.ts` entry point, so it never gets bundled just by
 * being imported/referenced from application code (it isn't — it's handed
 * to `new Worker(...)` as a string path at runtime). Without this manifest,
 * a worker script ships as raw, unbundled `.ts` source (or not at all) in
 * the production image, defeating spec-self-hosted.md Decision 1.
 *
 * Absent manifest (no "knowhow" field, or no "workerBundles" in it) means
 * the app declares no extra worker entry points: returns []. Anything
 * malformed throws — a typo here must fail the build, not silently ship an
 * image missing a runtime asset.
 *
 * Each entry is `{ entry, outfile }`:
 *   - `entry`: repo-relative path to the worker's own TypeScript source file
 *     (the `worker_threads` WORKER side, e.g.
 *     "packages/indexing/src/adapters/code-analysis/code-analysis-worker-thread.ts").
 *   - `outfile`: repo-relative path, rooted at the runtime root (NOT the
 *     source repo), where the bundled `.js` worker is written — conventionally
 *     a sibling of the main bundle (e.g.
 *     "apps/server/dist/bundle/code-analysis-worker-thread.js") so the
 *     consuming adapter can find it via a same-directory lookup from its own
 *     `import.meta.url` at runtime, exactly like every bundled module's
 *     `import.meta.url` already collapses to the main bundle's own location
 *     (see this file's header "Path-depth note").
 */
export function selectWorkerBundleEntries(pkgJson) {
  const manifest = pkgJson?.knowhow?.workerBundles;
  if (manifest === undefined) return [];
  if (!Array.isArray(manifest)) {
    throw new Error(
      `${pkgJson?.name ?? "app"} package.json's knowhow.workerBundles must be an array ` +
        `(got: ${JSON.stringify(manifest)})`,
    );
  }
  return manifest.map((item, i) => {
    const label = `${pkgJson?.name ?? "app"} knowhow.workerBundles[${i}]`;
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`${label} must be an object with "entry" and "outfile" (got: ${JSON.stringify(item)})`);
    }
    const { entry, outfile } = item;
    for (const [key, value] of [["entry", entry], ["outfile", outfile]]) {
      if (typeof value !== "string" || value.trim() === "") {
        throw new Error(`${label}.${key} must be a non-empty string (got: ${JSON.stringify(value)})`);
      }
      if (path.isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
        throw new Error(
          `${label}.${key} must be a repo-relative path without ".." segments (got: ${JSON.stringify(value)})`,
        );
      }
    }
    return { entry, outfile };
  });
}

/**
 * Pins every collected third-party dependency to the exact version actually
 * installed in the workspace (i.e. what the frozen-lockfile install
 * resolved), so the runtime root's synthetic package.json carries "x.y.z"
 * exact versions instead of the raw semver ranges from workspace
 * package.jsons — the runtime `pnpm install --prod` (which has no lockfile)
 * must not be free to resolve newer versions CI never tested.
 *
 * `occurrences`: Map of depName -> [{ pkg, dir, range }] — every workspace
 * package that declares the dep, with its directory (pnpm's strict layout
 * means the installed version must be resolved from the DEPENDING package's
 * own node_modules, not from the repo root).
 * `resolveVersion`: (depName, fromDir) => exact installed version string
 * (injected; the real one is resolveInstalledVersion below).
 *
 * Throws when two workspace packages resolve DIFFERENT installed versions of
 * the same dep — the flat runtime node_modules can only hold one, so
 * silently picking either would ship an untested combination. The error
 * lists every version and which package resolved it.
 *
 * Returns { depName: "x.y.z", ... } sorted by dep name.
 */
export function pinVersions(occurrences, resolveVersion) {
  const pinned = {};
  for (const depName of [...occurrences.keys()].sort((a, b) => a.localeCompare(b))) {
    const byVersion = new Map(); // version -> [pkg names]
    for (const occ of occurrences.get(depName)) {
      const version = resolveVersion(depName, occ.dir);
      if (typeof version !== "string" || version.trim() === "") {
        throw new Error(
          `resolved an empty/invalid installed version for ${depName} from ${occ.pkg} (${occ.dir}): ` +
            `${JSON.stringify(version)}`,
        );
      }
      if (!byVersion.has(version)) byVersion.set(version, []);
      byVersion.get(version).push(`${occ.pkg} (range ${occ.range})`);
    }
    if (byVersion.size > 1) {
      const detail = [...byVersion.entries()]
        .map(([version, pkgs]) => `  ${version} <- ${pkgs.join(", ")}`)
        .join("\n");
      throw new Error(
        `workspace packages resolve conflicting installed versions of ${depName} — ` +
          `the runtime image's flat node_modules can only carry one:\n${detail}\n` +
          `Align the declared ranges (or the lockfile) so a single version satisfies every dependent.`,
      );
    }
    pinned[depName] = byVersion.keys().next().value;
  }
  return pinned;
}

/**
 * Resolves the version of `depName` actually installed for the workspace
 * package at `fromDir` (pnpm's strict, per-package layout — resolve from the
 * depending package's own directory, never the repo root).
 *
 * Resolution tiers (each falls through to the next):
 *   1. require.resolve("<dep>/package.json") from fromDir — precise, but
 *      some packages' "exports" field blocks the "./package.json" subpath.
 *   2. Node's own directory walk done directly on the filesystem: read
 *      <ancestor>/node_modules/<dep>/package.json walking up from fromDir —
 *      immune to both exports-field blocking and packages whose declared
 *      entry point doesn't resolve via require (e.g. @modelcontextprotocol/sdk,
 *      whose exports/main point require at a dist/cjs file the installed
 *      package doesn't ship, breaking require.resolve entirely).
 *   3. require.resolve("<dep>") and walk up from the resolved entry point to
 *      the nearest package.json whose "name" matches.
 */

// Tier 1: require.resolve("<dep>/package.json") — precise, but some
// packages' "exports" field blocks the "./package.json" subpath, in which
// case this returns undefined so the caller falls through to tier 2.
export function resolveViaPackageJsonSubpath(req, depName) {
  try {
    const pkgJsonPath = req.resolve(`${depName}/package.json`);
    const { version } = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    return version || undefined;
  } catch {
    return undefined;
  }
}

// Tier 2: walk node_modules/ directories up from fromDir on the filesystem
// directly — immune to both exports-field blocking and packages whose
// declared entry point doesn't resolve via require. Returns undefined (never
// throws) when no matching package.json is found anywhere up the tree, so
// the caller falls through to tier 3.
export function resolveViaNodeModulesWalk(depName, fromDir) {
  for (let dir = path.resolve(fromDir); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", ...depName.split("/"), "package.json");
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, "utf8"));
      if (pkg.name === depName && pkg.version) return pkg.version;
    }
    if (path.dirname(dir) === dir) break;
  }
  return undefined;
}

// Tier 3 (last resort): require.resolve("<dep>") and walk up from the
// resolved entry point to the nearest package.json whose "name" matches.
// Throws (rather than returning undefined) since there is no further tier to
// fall through to.
export function resolveViaEntryPointWalk(req, depName, fromDir) {
  let entry;
  try {
    entry = req.resolve(depName);
  } catch (error) {
    throw new Error(
      `cannot resolve ${depName} from ${fromDir} — is the workspace installed ` +
        `(pnpm install --frozen-lockfile)? (${error.message})`,
    );
  }
  let dir = path.dirname(entry);
  while (true) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, "utf8"));
      if (pkg.name === depName && pkg.version) return pkg.version;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `resolved ${depName}'s entry point at ${entry} (from ${fromDir}) but found no ` +
      `package.json named "${depName}" walking up from it`,
  );
}

export function resolveInstalledVersion(depName, fromDir) {
  const req = createRequire(path.join(fromDir, "noop.js"));
  const viaSubpath = resolveViaPackageJsonSubpath(req, depName);
  if (viaSubpath) return viaSubpath;
  const viaNodeModulesWalk = resolveViaNodeModulesWalk(depName, fromDir);
  if (viaNodeModulesWalk) return viaNodeModulesWalk;
  return resolveViaEntryPointWalk(req, depName, fromDir);
}

/**
 * The self-hosted build's actual exclusion mechanism. NOT esbuild's
 * `define` + minifier dead-code-elimination alone — confirmed empirically
 * (during this feature's own delivery) that esbuild's tree-shaking decides
 * which modules are reachable BEFORE its minifier folds a
 * `process.env.LICENSING_MODE === "managed"` branch to a constant, so a
 * define-only approach still pulls the "managed"-branch modules into the
 * bundle even though the branch is provably dead — a real, observed failure
 * of the naive approach, not a hypothetical. This plugin instead intercepts
 * module RESOLUTION itself (an `onResolve`/`onLoad` pair, the standard
 * esbuild "virtual module" pattern) for the three specific relative-import
 * specifiers `packages/licensing/src/index.ts`'s own barrel uses to reach
 * the managed-mode-only classes, redirecting each to a tiny synthetic
 * throwing-stub module instead of ever reading the real file — so the real
 * file is provably never parsed, resolved, or included in the bundle's
 * module graph at all, independent of any minifier's ability to reason
 * about dead branches. Scoped narrowly to imports FROM
 * packages/licensing/src/index.ts specifically (the one place these three
 * specifiers are used in source), so nothing else in the graph is affected.
 */
function selfHostedManagedModuleStubPlugin() {
  const STUB_NAMESPACE = "licensing-self-hosted-stub";
  const LICENSING_BARREL_SUFFIX = path.join("packages", "licensing", "src", "index.ts");
  const STUBS = {
    "./app/managed-tenant-source.js": { exportName: "ManagedTenantSource" },
    "./adapters/postgres/postgres-tenant-license-store.js": { exportName: "PostgresTenantLicenseStore" },
    "./adapters/postgres/postgres-tenant-state-auditor.js": { exportName: "PostgresTenantStateAuditor" },
  };
  const filter = new RegExp(
    "^\\./(app/managed-tenant-source|adapters/postgres/postgres-tenant-license-store|adapters/postgres/postgres-tenant-state-auditor)\\.js$",
  );

  return {
    name: "self-hosted-managed-module-stub",
    setup(build) {
      build.onResolve({ filter }, (args) => {
        if (!args.importer.endsWith(LICENSING_BARREL_SUFFIX)) {
          return undefined; // only intercept the barrel's own re-export lines
        }
        const stub = STUBS[args.path];
        if (!stub) return undefined;
        return { path: args.path, namespace: STUB_NAMESPACE, pluginData: stub };
      });
      build.onLoad({ filter: /.*/, namespace: STUB_NAMESPACE }, (args) => {
        const { exportName } = args.pluginData;
        const errorMessage = `${exportName} is excluded from the self-hosted build variant (spec-licensing.md Decision 4)`;
        return {
          contents:
            `export class ${exportName} {\n` +
            `  constructor() {\n` +
            `    throw new Error(${JSON.stringify(errorMessage)});\n` +
            `  }\n` +
            `}\n`,
          loader: "js",
        };
      });
    },
  };
}

/**
 * Source-path fragments that must be ABSENT from a self-hosted bundle's
 * module graph (spec-licensing.md Decision 4's security amendment — see this
 * file's header comment). Matched as a substring against each metafile input
 * path, so this doesn't care whether esbuild reports repo-relative or
 * absolute paths.
 */
export const SELF_HOSTED_EXCLUDED_MODULE_FRAGMENTS = [
  "packages/licensing/src/app/managed-tenant-source.ts",
  "packages/licensing/src/adapters/postgres/postgres-tenant-license-store.ts",
  "packages/licensing/src/adapters/postgres/postgres-tenant-state-auditor.ts",
];

/**
 * Module-graph-level check (plan-deliver-licensing.md §8.1/§9): given an
 * esbuild metafile's `inputs` object, returns the list of excluded-fragment
 * matches actually found in the self-hosted bundle's module graph — empty
 * when the build is clean. A non-empty result means dead-code elimination
 * failed to remove a managed-mode-only module, a real security regression,
 * not a cosmetic issue.
 */
export function findExcludedModulesInMetafile(metafileInputs, excludedFragments = SELF_HOSTED_EXCLUDED_MODULE_FRAGMENTS) {
  const inputPaths = Object.keys(metafileInputs ?? {});
  const found = [];
  for (const fragment of excludedFragments) {
    const matches = inputPaths.filter((p) => p.replaceAll("\\", "/").includes(fragment));
    if (matches.length > 0) found.push({ fragment, matches });
  }
  return found;
}

/**
 * Secondary check (plan-deliver-licensing.md §8.1/§9's "kept as a secondary
 * text-search check" — the module-graph check above is the primary defense
 * against a renamed-not-removed regression, and this SQL fragment is a
 * string literal, not an identifier, so minification can't hide it the way
 * it can hide a class name.
 *
 * Deliberately NOT the bare "licensing.tenant_state" substring: that table
 * name is legitimately referenced by `TenantEntitlementWriterImpl`
 * (`INSERT INTO licensing.tenant_state ...`) and `assertTenantContext`'s
 * error message, BOTH of which main.ts constructs unconditionally in every
 * mode (see main.ts's own comment at the `TenantEntitlementWriterImpl`
 * construction site — self-hosted's `grantTrial` calls still need to land
 * somewhere; `SelfHostedTokenSource` simply never reads that table back).
 * A bare substring match would false-positive on that legitimate, dual-mode
 * write path. The actual security property this guards
 * (spec-licensing.md Decision 4's 2026-08-04 amendment; the fail-open
 * "no forged token, no DB access" finding) is specifically about the
 * managed-mode READ path — `PostgresTenantLicenseStore.read`'s own
 * `FROM licensing.tenant_state` SELECT (`READ_TENANT_STATE_SQL`) — which
 * exists ONLY inside the module the graph check above already excludes.
 * This fragment does not appear in `TenantEntitlementWriterImpl`'s
 * `INSERT INTO ...` statement, so it's a precise probe for that read path
 * specifically leaking back in.
 */
export const SELF_HOSTED_EXCLUDED_SCHEMA_STRING = "FROM licensing.tenant_state";

export function bundleContainsExcludedSchemaString(bundleSource, needle = SELF_HOSTED_EXCLUDED_SCHEMA_STRING) {
  return bundleSource.includes(needle);
}

// --- discover every workspace package.json (apps/* and packages/**) so we
// can map a "@knowhow/<name>" dependency to the directory that provides it —
// this can't be assumed 1:1 from the package name alone (e.g.
// "@knowhow/connectors-runtime" lives at packages/connectors/runtime, not
// packages/connectors-runtime).
// package.json directly in `dir`, or (one extra level, for packages/connectors/*)
// in any of `dir`'s immediate subdirectories.
export function findPackageJsonsIn(dir) {
  const pkgPath = path.join(dir, "package.json");
  if (existsSync(pkgPath)) return [pkgPath];
  const found = [];
  for (const sub of readdirSync(dir)) {
    const subDir = path.join(dir, sub);
    if (!statSync(subDir).isDirectory()) continue;
    const subPkgPath = path.join(subDir, "package.json");
    if (existsSync(subPkgPath)) found.push(subPkgPath);
  }
  return found;
}

function findWorkspacePackageJsons(rootDirs) {
  const found = [];
  for (const root of rootDirs) {
    const abs = path.join(repoRoot, root);
    if (!existsSync(abs)) continue;
    for (const entry of readdirSync(abs)) {
      const dir = path.join(abs, entry);
      if (!statSync(dir).isDirectory()) continue;
      found.push(...findPackageJsonsIn(dir));
    }
  }
  return found;
}

/** Pure CLI-arg resolution — no I/O, no `process.exit`, so it's directly
 * unit-testable (unlike `main()`, which has always mixed this validation
 * with real fs/esbuild/process side effects). Returns `{ok:false, message}`
 * for either invalid-usage case `main()` used to `console.error` + `exit(1)`
 * on directly. */
export function resolveBuildTarget(argv, env) {
  const appName = argv[2] ?? env.APP_NAME;
  if (!appName) {
    return { ok: false, message: "usage: node tools/build-bundle.mjs <appName> [variant]" };
  }
  const variant = argv[3] ?? env.BUILD_VARIANT ?? "managed";
  if (variant !== "managed" && variant !== "self-hosted") {
    return {
      ok: false,
      message: `usage: node tools/build-bundle.mjs <appName> [variant] — variant must be "managed" or "self-hosted", got "${variant}"`,
    };
  }
  return { ok: true, appName, variant, isSelfHosted: variant === "self-hosted" };
}

/** Reads every workspace `package.json` at `pkgPaths` into a `name -> {dir,
 * deps}` map, skipping any that declares no `name` (mirrors the map
 * `main()`'s dependency-graph walk used to build inline). Exported for unit
 * tests — real `readFileSync` calls, same "fs isn't a port" treatment as
 * `findPackageJsonsIn`/`resolveInstalledVersion` below (rule-testing rule 4).
 */
export function collectWorkspacePackagesByName(pkgPaths) {
  const byName = new Map();
  for (const pkgPath of pkgPaths) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (!pkg.name) continue;
    byName.set(pkg.name, {
      dir: path.dirname(pkgPath),
      deps: {
        ...pkg.dependencies,
        ...pkg.optionalDependencies,
        ...pkg.peerDependencies,
      },
    });
  }
  return byName;
}

/** BFS from the target app over `"@knowhow/*"` dependency edges, collecting
 * every genuine third-party dependency (and which workspace package(s)
 * declare it — needed to resolve each one's installed version from the
 * depending package's own `node_modules`) and every first-party module
 * directory reached along the way. Pure — no I/O, takes the already-loaded
 * `byName` map from {@link collectWorkspacePackagesByName}. Exported for unit
 * tests, since this loop was previously main()'s single largest contributor
 * to its cognitive complexity and had no coverage of its own. */
/** One dependency edge's worth of {@link walkDependencyGraph}'s BFS body —
 * either records a third-party occurrence, or enqueues an unvisited
 * first-party module. Not exported: an implementation detail exercised
 * entirely through walkDependencyGraph's own tests, same as gmm.ts's private
 * E-step/M-step helpers. */
function visitDependencyEdge(edge, graph) {
  const { name, dir, depName, range } = edge;
  const { byName, visitedModules, queue, thirdPartyOccurrences } = graph;
  if (!depName.startsWith("@knowhow/")) {
    if (!thirdPartyOccurrences.has(depName)) thirdPartyOccurrences.set(depName, []);
    thirdPartyOccurrences.get(depName).push({ pkg: name, dir, range });
    return;
  }
  const dep = byName.get(depName);
  if (!dep) {
    throw new Error(`${name} depends on ${depName}, but no workspace package.json declares that name`);
  }
  if (!visitedModules.has(depName)) {
    queue.push({ name: depName, dir: dep.dir, deps: dep.deps });
  }
}

export function walkDependencyGraph(appPkgName, appDir, startDeps, byName) {
  const visitedModules = new Map(); // package name -> dir
  const thirdPartyOccurrences = new Map(); // dep name -> [{ pkg, dir, range }]
  const queue = [{ name: appPkgName, dir: appDir, deps: startDeps }];
  const graph = { byName, visitedModules, queue, thirdPartyOccurrences };

  while (queue.length > 0) {
    const { name, dir, deps } = queue.shift();
    if (visitedModules.has(name)) continue;
    visitedModules.set(name, dir);

    for (const [depName, range] of Object.entries(deps ?? {})) {
      visitDependencyEdge({ name, dir, depName, range }, graph);
    }
  }

  return { visitedModules, thirdPartyOccurrences };
}

/** Builds the `esbuild.build()` options object for one variant — pure, no
 * I/O, so `main()`'s self-hosted-only `define`/`plugins` ternary (previously
 * inline in the `build({...})` call) is unit-testable on its own. */
export function buildEsbuildOptions({ appDir, appName, outfile, external, isSelfHosted, env }) {
  return {
    entryPoints: [path.join(appDir, "src", "main.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    sourcemap: false,
    logLevel: "info",
    external,
    // Self-hosted only: bakes LICENSING_MODE in as a compile-time constant
    // (belt-and-suspenders — ensures the managed branch's inert stub classes,
    // see selfHostedManagedModuleStubPlugin, are never even reached at
    // runtime, though the plugin below is what actually keeps the real
    // managed-mode classes out of the bundle) plus the virtual-module plugin
    // that is the real exclusion mechanism — see this file's header comment
    // and selfHostedManagedModuleStubPlugin's own comment for why `define`
    // alone was tried and found insufficient. Also bakes in the four other
    // self-hosted-sensitive LICENSING_* constants (public keys, phone-home
    // endpoint + response key, state-integrity secret) from THIS SCRIPT's
    // own build-time process.env — see this file's header comment for why.
    // Values default to "" when unset at build time, matching
    // licensing.config.ts's own `?? ""` runtime fallback, so a build run
    // without production key material (e.g. local/CI) behaves exactly as it
    // does today rather than failing.
    ...(isSelfHosted
      ? {
          define: {
            "process.env.LICENSING_MODE": JSON.stringify("self_hosted"),
            "process.env.LICENSING_PUBLIC_KEYS": JSON.stringify(env.LICENSING_PUBLIC_KEYS ?? ""),
            "process.env.LICENSING_PHONE_HOME_ENDPOINT_URL": JSON.stringify(env.LICENSING_PHONE_HOME_ENDPOINT_URL ?? ""),
            "process.env.LICENSING_PHONE_HOME_RESPONSE_PUBLIC_KEY_PEM": JSON.stringify(
              env.LICENSING_PHONE_HOME_RESPONSE_PUBLIC_KEY_PEM ?? "",
            ),
            "process.env.LICENSING_STATE_INTEGRITY_SECRET": JSON.stringify(env.LICENSING_STATE_INTEGRITY_SECRET ?? ""),
          },
          plugins: [selfHostedManagedModuleStubPlugin()],
        }
      : {}),
    // metafile is only needed for the self-hosted verification below, but
    // requesting it unconditionally costs nothing at build time and keeps
    // this one `build()` call identical in shape for both variants.
    metafile: true,
  };
}

/** Builds the `esbuild.build()` options object for one `knowhow.workerBundles`
 * entry (see `selectWorkerBundleEntries`'s header comment) — pure, no I/O, so
 * `main()`'s per-entry `build()` call site stays a thin driver. Deliberately
 * simpler than {@link buildEsbuildOptions}: a worker script never touches
 * `licensing/`, so there is no managed/self-hosted `define`/plugin branch to
 * carry here, and no `metafile` is requested since nothing verifies a worker
 * bundle's module graph the way `verifySelfHostedBundle` does for the main
 * one. `external` is the SAME list `main()` already computed by walking the
 * app's own `@knowhow/*` dependency graph — a worker entry point declared in
 * `knowhow.workerBundles` is only reachable at all because the app already
 * depends (directly or transitively) on the `@knowhow/*` package that owns
 * it, so every third-party dependency the worker's module graph needs was
 * already collected into that same list. */
export function buildWorkerBundleEsbuildOptions({ entryPoint, outfile, external }) {
  return {
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    sourcemap: false,
    logLevel: "info",
    external,
  };
}

/** Runs both self-hosted-only bundle checks (module-graph + schema-string)
 * and logs each pass — `main()` only needs to know whether to `exit(1)` and
 * with which message, same "one exit point" shape `resolveBuildTarget`
 * above uses. Real `readFileSync` of the just-built bundle, same "fs isn't a
 * port" treatment as the other fs-touching helpers here. */
export function verifySelfHostedBundle(buildResult, outfile) {
  const excludedFound = findExcludedModulesInMetafile(buildResult.metafile?.inputs);
  if (excludedFound.length > 0) {
    return {
      ok: false,
      message:
        "[build-bundle] SELF-HOSTED BUILD REJECTED: managed-mode-only module(s) were pulled into " +
        "the bundle's module graph despite LICENSING_MODE being baked in as a compile-time " +
        "constant — dead-code elimination failed. This is the security property " +
        "spec-licensing.md Decision 4's 2026-08-04 amendment exists to guarantee; a minified-" +
        "symbol-text grep would NOT have caught this (see this file's header comment). Found:\n" +
        excludedFound.map(({ fragment, matches }) => `  ${fragment}:\n    ${matches.join("\n    ")}`).join("\n"),
    };
  }
  console.log("[build-bundle] self-hosted module-graph check passed: no managed-mode-only module reachable in the bundle");

  // Secondary check — a SQL string literal, unaffected by minification, so
  // it's checked independently of the module-graph result above.
  const bundleSource = readFileSync(outfile, "utf-8");
  if (bundleContainsExcludedSchemaString(bundleSource)) {
    return {
      ok: false,
      message:
        `[build-bundle] SELF-HOSTED BUILD REJECTED: the managed-only schema string ` +
        `"${SELF_HOSTED_EXCLUDED_SCHEMA_STRING}" was found in the self-hosted bundle text. ` +
        "This is a SQL literal, not an identifier — minification cannot hide it, so its " +
        "presence here means managed-mode-only code reached the bundle by some path the " +
        "module-graph check above didn't catch.",
    };
  }
  console.log(`[build-bundle] self-hosted schema-string check passed: "${SELF_HOSTED_EXCLUDED_SCHEMA_STRING}" absent from bundle text`);
  return { ok: true };
}

/** `tools/module-graph.json` — the data file bootstrap/migration-order.ts
 * reads (repo-relative from its own import.meta.url) to derive migration
 * order. Copied verbatim if present; skipped otherwise (a future app that
 * doesn't use this convention just won't have it, harmlessly). */
export function copyModuleGraphIfPresent(runtimeRoot, root = repoRoot) {
  const moduleGraphSrc = path.join(root, "tools", "module-graph.json");
  if (!existsSync(moduleGraphSrc)) return;
  const moduleGraphDest = path.join(runtimeRoot, "tools", "module-graph.json");
  mkdirSync(path.dirname(moduleGraphDest), { recursive: true });
  cpSync(moduleGraphSrc, moduleGraphDest);
}

/** Each reachable first-party module's Postgres migration `*.sql` files
 * (`packages/<dir>/src/adapters/postgres/migrations/*.sql`) — the only
 * `packages/*'/src` content that ships, and only the `.sql` payloads, never
 * the surrounding TypeScript. */
export function copyModuleMigrations(visitedModules, appPkgName, runtimeRoot, root = repoRoot) {
  for (const [name, dir] of visitedModules) {
    if (name === appPkgName) continue; // the app itself has no such directory
    const migrationsDir = path.join(dir, "src", "adapters", "postgres", "migrations");
    if (!existsSync(migrationsDir)) continue;
    const relDir = path.relative(root, migrationsDir);
    const destDir = path.join(runtimeRoot, relDir);
    mkdirSync(destDir, { recursive: true });
    for (const filename of readdirSync(migrationsDir)) {
      if (!filename.endsWith(".sql")) continue;
      cpSync(path.join(migrationsDir, filename), path.join(destDir, filename));
    }
  }
}

/** App-declared bundle assets (package.json `"knowhow.bundleAssets"`) — the
 * non-code runtime files this app reads off disk that can't be discovered
 * from the `@knowhow/*` dependency walk. E.g. apps/server declares
 * packages/marketing's static export (`next build` with output: "export",
 * producing packages/marketing/out): config/marketing.config.ts resolves it
 * at `<runtime root>/packages/marketing/out` (four levels up from the bundle
 * at apps/<app>/dist/bundle/main.js — same path arithmetic as the migrations
 * note above) and bootstrap/marketing-server.ts fails fast at boot if the
 * directory is missing, so the manifest's "to" must stay byte-identical to
 * that path. A missing `required: true` asset means the build pipeline
 * skipped this app's `prebundle` script (the Dockerfile runs it before this
 * one) — returns `{ok:false, message}` so `main()` can fail the bundle
 * loudly rather than letting the runtime image crash-loop at startup. */
export function copyBundleAssets(appPkg, runtimeRoot, root = repoRoot) {
  for (const asset of selectBundleAssets(appPkg)) {
    const assetSrc = path.join(root, asset.from);
    if (!existsSync(assetSrc)) {
      if (asset.required) {
        return {
          ok: false,
          message:
            `[build-bundle] required bundle asset ${asset.from} (declared in ${appPkg.name}'s ` +
            `knowhow.bundleAssets) is missing — its build step must run before bundling. ` +
            `Run: pnpm --filter "${appPkg.name}" run --if-present prebundle`,
        };
      }
      console.log(`[build-bundle] optional bundle asset ${asset.from} not present — skipping`);
      continue;
    }
    const assetDest = path.join(runtimeRoot, asset.to);
    mkdirSync(path.dirname(assetDest), { recursive: true });
    cpSync(assetSrc, assetDest, { recursive: true });
  }
  return { ok: true };
}

/** Writes the runtime root's seed `package.json` (+ optional
 * `pnpm-workspace.yaml` allow-list) — the runtime needs `"type": "module"`
 * alongside the bundle so Node treats `dist/bundle/main.js` as ESM, plus the
 * third-party dependencies the bundle still imports, pinned to the exact
 * versions {@link pinVersions} resolved.
 *
 * Carries over the workspace's own allow-list for dependency install/build
 * scripts (`pnpm-workspace.yaml`'s `onlyBuiltDependencies` AND
 * `allowBuilds` — see `extractAllowBuilds`' header comment for why both are
 * required, not just the former) via a matching `pnpm-workspace.yaml` here —
 * this synthetic package.json is installed standalone (outside the real
 * workspace), and without an equivalent allow-list pnpm blocks postinstall
 * scripts (e.g. protobufjs' codegen, sharp's prebuilt binary fetch) that the
 * real workspace install already vetted and allowed. (pnpm no longer reads a
 * package.json "pnpm" field for this — see https://pnpm.io/settings — hence
 * the separate file.) Extraction is a real YAML parse that throws on a
 * present-but-invalid key (see `extractOnlyBuiltDependencies`/
 * `extractAllowBuilds`) — never a silent empty list/map. */
export function writeRuntimeManifests({ appName, pinnedDeps, runtimeRoot, root = repoRoot }) {
  const rootWorkspaceYamlPath = path.join(root, "pnpm-workspace.yaml");
  let onlyBuiltDependencies = null;
  let allowBuilds = null;
  if (existsSync(rootWorkspaceYamlPath)) {
    const rootWorkspaceYamlText = readFileSync(rootWorkspaceYamlPath, "utf8");
    onlyBuiltDependencies = extractOnlyBuiltDependencies(rootWorkspaceYamlText);
    allowBuilds = extractAllowBuilds(rootWorkspaceYamlText);
  }

  const runtimePkg = {
    name: `@knowhow/${appName}-runtime`,
    private: true,
    type: "module",
    dependencies: pinnedDeps,
  };
  writeFileSync(
    path.join(runtimeRoot, "package.json"),
    JSON.stringify(runtimePkg, null, 2) + "\n",
  );

  if (onlyBuiltDependencies !== null) {
    writeFileSync(
      path.join(runtimeRoot, "pnpm-workspace.yaml"),
      stringifyYaml(
        allowBuilds !== null ? { allowBuilds, onlyBuiltDependencies } : { onlyBuiltDependencies },
      ),
    );
    if (allowBuilds === null) {
      // onlyBuiltDependencies alone used to be assumed sufficient — it is
      // not, on the pnpm version this repo pins (confirmed empirically: a
      // standalone `pnpm install --prod` against a runtime-root carrying
      // only onlyBuiltDependencies still answers ERR_PNPM_IGNORED_BUILDS
      // for sharp/protobufjs/@google/genai). Warn loudly rather than
      // shipping a runtime install that will hard-fail.
      console.warn(
        "[build-bundle] pnpm-workspace.yaml has onlyBuiltDependencies but no allowBuilds map — " +
          "writing onlyBuiltDependencies alone; the runtime `pnpm install --prod` may still " +
          "answer ERR_PNPM_IGNORED_BUILDS for any of those packages without an accompanying " +
          "allowBuilds:{<pkg>:true} entry.",
      );
    }
  } else {
    // Key genuinely absent from the workspace file (verified by a real YAML
    // parse, not a failed regex): keep the existing semantic — no runtime
    // allow-list file — but say so, so a missing allow-list is never a
    // silent surprise when the runtime install then blocks a postinstall.
    console.warn(
      `[build-bundle] ${existsSync(rootWorkspaceYamlPath) ? "pnpm-workspace.yaml has no onlyBuiltDependencies key" : "no pnpm-workspace.yaml found"} — ` +
        `not writing a runtime allow-list; the runtime pnpm install will refuse to run any ` +
        `dependency build scripts (and pnpm exits non-zero on ignored builds).`,
    );
  }
}

async function main() {
  const target = resolveBuildTarget(process.argv, process.env);
  if (!target.ok) {
    console.error(target.message);
    process.exit(1);
  }
  const { appName, isSelfHosted } = target;

  const appDir = path.join(repoRoot, "apps", appName);
  const appPkgPath = path.join(appDir, "package.json");
  if (!existsSync(appPkgPath)) {
    console.error(`no such app: ${appPkgPath} does not exist`);
    process.exit(1);
  }

  const workspacePkgJsonPaths = findWorkspacePackageJsons(["apps", "packages"]);
  const byName = collectWorkspacePackagesByName(workspacePkgJsonPaths);

  const appPkg = JSON.parse(readFileSync(appPkgPath, "utf8"));
  const startDeps = {
    ...appPkg.dependencies,
    ...appPkg.optionalDependencies,
    ...appPkg.peerDependencies,
  };
  const { visitedModules, thirdPartyOccurrences } = walkDependencyGraph(appPkg.name, appDir, startDeps, byName);

  // Pin each third-party dep to the exact version the workspace's
  // frozen-lockfile install actually resolved (fails loudly on conflicting
  // resolutions — see pinVersions).
  const pinnedDeps = pinVersions(thirdPartyOccurrences, resolveInstalledVersion);

  const external = Object.keys(pinnedDeps);
  console.log(
    `[build-bundle] ${appName}: inlining ${visitedModules.size} first-party package(s), ` +
      `externalizing ${external.length} third-party dependency(ies):\n  ` +
      external.map((name) => `${name}@${pinnedDeps[name]}`).join(", "),
  );

  // --- assemble the runtime-root staging directory. Distinct directory per
  // variant (see this file's header comment) — never a shared default path
  // a publish step could confuse.
  const runtimeRoot = path.join(appDir, "dist", isSelfHosted ? "runtime-root-self-hosted" : "runtime-root");
  mkdirSync(runtimeRoot, { recursive: true });

  const outfile = path.join(runtimeRoot, "apps", appName, "dist", "bundle", "main.js");
  const buildResult = await build(buildEsbuildOptions({ appDir, appName, outfile, external, isSelfHosted, env: process.env }));

  if (isSelfHosted) {
    const verification = verifySelfHostedBundle(buildResult, outfile);
    if (!verification.ok) {
      console.error(verification.message);
      process.exit(1);
    }
  }

  copyModuleGraphIfPresent(runtimeRoot);
  copyModuleMigrations(visitedModules, appPkg.name, runtimeRoot);

  const assetResult = copyBundleAssets(appPkg, runtimeRoot);
  if (!assetResult.ok) {
    console.error(assetResult.message);
    process.exit(1);
  }

  // Extra worker_threads entry points (knowhow.workerBundles) — each becomes
  // its OWN standalone, minified, source-free bundle (never inlined into the
  // main bundle above, since a worker script is handed to `new Worker(path)`
  // as a runtime file path, not `import`ed from application code — see
  // selectWorkerBundleEntries's header comment for why that means esbuild's
  // main-entry-point bundling never sees it on its own).
  for (const workerBundle of selectWorkerBundleEntries(appPkg)) {
    const workerEntryPoint = path.join(repoRoot, workerBundle.entry);
    const workerOutfile = path.join(runtimeRoot, workerBundle.outfile);
    await build(buildWorkerBundleEsbuildOptions({ entryPoint: workerEntryPoint, outfile: workerOutfile, external }));
    console.log(`[build-bundle] wrote worker bundle ${workerBundle.entry} -> ${workerOutfile}`);
  }

  writeRuntimeManifests({ appName, pinnedDeps, runtimeRoot });

  console.log(`[build-bundle] wrote runtime root at ${runtimeRoot}`);
}

// Only run the build when executed directly (node tools/build-bundle.mjs ...),
// not when imported — the exported pure helpers above are unit-tested via
// import from tools/build-bundle.test.mjs.
const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    await main();
  } catch (error) {
    console.error(`[build-bundle] ERROR: ${error?.stack ?? error}`);
    process.exit(1);
  }
}
