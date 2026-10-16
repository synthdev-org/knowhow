// Built-in "never useful to index" path patterns (build output, deps,
// binaries, generated code, logs, junk). Applied to every code container
// unless it sets `defaultExcludes: false`; layered under the operator's own
// `include`/`exclude` (path-filter.ts), which stays unchanged.
import picomatch from "picomatch";

const DIRS = [
  // build output
  "dist", "build", "out", "target", "bin", "obj", ".next", ".nuxt", ".output", "coverage", "__pycache__",
  // dependencies / vendored
  "node_modules", "vendor", ".venv", "venv", "Pods", "third_party",
  // generated / snapshots
  "__snapshots__",
  // editor + VCS
  ".git", ".idea", ".vscode",
  // tool caches and scratch
  ".cache", ".turbo", ".parcel-cache", ".svelte-kit", ".angular", ".docusaurus", ".expo", ".gradle", ".terraform",
  ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nyc_output", "storybook-static",
];

const FILES = [
  // compiled / build artifacts
  "*.d.ts", "*.js.map", "*.tsbuildinfo", "*.pyc", "*.class", "*.o", "*.a", "*.so", "*.dll", "*.exe", "*.wasm", "*.jar",
  // minified / bundled
  "*.min.js", "*.min.css", "*.bundle.js", "*.chunk.js",
  // logs and program output
  "*.out", "*.log", "*.tmp", "*.bak", "*.swp", "*.pid",
  // lockfiles (data-file-filter.ts covers a few by exact name; this is the catch-all)
  "*.lock", "bun.lockb", "packages.lock.json",
  // binary assets
  "*.png", "*.jpg", "*.jpeg", "*.gif", "*.ico", "*.webp", "*.woff", "*.woff2", "*.ttf", "*.otf", "*.eot",
  "*.mp4", "*.mp3", "*.zip", "*.tar", "*.tgz", "*.gz", "*.pdf", "*.sqlite", "*.db",
  // generated code
  "*.pb.go", "*_pb2.py", "*.generated.*", "*.snap",
  ".DS_Store", "Thumbs.db", ".gitkeep", ".keep", "*.orig", "*.rej", "*.swo", "*~",
  // secrets and credentials: never index (the example/template env files are kept)
  ".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "id_rsa*", "id_ed25519*", "id_ecdsa*",
  ".npmrc", ".pypirc", ".netrc", "*.crt", "*.cer",
  // more binary assets: images, media, archives, office docs, native libs, packages
  "*.bmp", "*.tif", "*.tiff", "*.avif", "*.heic", "*.psd", "*.ai", "*.sketch", "*.fig",
  "*.mov", "*.avi", "*.webm", "*.wav", "*.ogg", "*.flac", "*.m4a",
  "*.7z", "*.rar", "*.bz2", "*.xz", "*.zst", "*.iso", "*.dmg",
  "*.doc", "*.docx", "*.xls", "*.xlsx", "*.ppt", "*.pptx",
  "*.dylib", "*.node", "*.pyd", "*.whl", "*.egg", "*.gem", "*.deb", "*.rpm", "*.sqlite3",
];

export const DEFAULT_EXCLUDE_PATTERNS: readonly string[] = [
  ...DIRS.map((d) => `**/${d}/**`),
  ...FILES.map((f) => `**/${f}`),
];

// nocase so `.LOG`/`.PNG` match too; dot:true so `.git/**`, `.idea/**` etc. match; the default skips dotfiles.
const isDefaultExcluded = picomatch([...DEFAULT_EXCLUDE_PATTERNS], { dot: true, nocase: true });
// `.env.example` / `.env.sample` / `.env.template` document the config shape and hold no secrets.
const isEnvTemplate = picomatch("**/.env.{example,sample,template,dist}", { dot: true, nocase: true });

/** `true` when `path` matches a built-in never-index pattern. */
export function matchesDefaultExclude(path: string): boolean {
  return isDefaultExcluded(path) && !isEnvTemplate(path);
}
