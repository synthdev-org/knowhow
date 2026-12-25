// Maps a Node platform/arch pair to the release asset name the installer
// (apps/server/public/install.sh) downloads. Keep both in step.
const TARGETS = new Set(["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]);

export function releaseAssetName(platform: string, arch: string): string {
  const target = `${platform}-${arch}`;
  if (!TARGETS.has(target)) throw new Error(`unsupported build target ${target} (supported: ${[...TARGETS].join(", ")})`);
  return `knowhow-axi-${target}`;
}

/** Non-throwing variant: null when the platform is not a release target. */
export function optionalReleaseAssetName(platform: string, arch: string): string | null {
  try {
    return releaseAssetName(platform, arch);
  } catch {
    return null;
  }
}
