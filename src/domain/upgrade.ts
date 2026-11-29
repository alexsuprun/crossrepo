/** The package managers `xr upgrade` installs with. */
export type PackageManager = "npm" | "bun";

/** How the running `xr` was installed. Only `npm` and `bun` can upgrade. */
export type InstallKind = PackageManager | "bunx" | "unknown";

export interface InstallRoots {
  /** `$BUN_INSTALL`, else `~/.bun`. */
  bunRoot: string;
  /** `npm root -g`; absent when not looked up yet. */
  npmRoot?: string;
  platform: string;
}

const PACKAGE = "crossrepo";

/**
 * How the running `xr` was installed, from the real path of its script (symlinks
 * resolved). bun is checked first, as it needs no `npm root -g`.
 */
export function detectInstall(
  realScriptPath: string,
  { bunRoot, npmRoot, platform }: InstallRoots,
): InstallKind {
  const script = norm(realScriptPath, platform);
  const inside = (root: string, rest: string) =>
    script.startsWith(`${norm(root, platform)}/${norm(rest, platform)}/`);
  if (inside(bunRoot, `install/global/node_modules/${PACKAGE}`)) return "bun";
  const parts = script.split("/");
  const at = packageAt(parts);
  if (at > 0 && parts.slice(0, at - 1).some((p) => p.startsWith("bunx-"))) {
    return "bunx";
  }
  if (npmRoot !== undefined && inside(npmRoot, PACKAGE)) return "npm";
  return "unknown";
}

/** The script is inside some `node_modules/crossrepo/` folder: an install, not a source checkout. */
export function inNodeModules(
  realScriptPath: string,
  platform: string,
): boolean {
  return packageAt(norm(realScriptPath, platform).split("/")) > 0;
}

/** `/` separators, no trailing `/`, and on Windows lower case, so paths compare as text. */
function norm(path: string, platform: string): string {
  const slashed = platform === "win32" ? path.replace(/\\/g, "/") : path;
  const trimmed = slashed.replace(/\/+$/, "");
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/** The index of the last `crossrepo` part right after `node_modules`, or -1. */
function packageAt(parts: readonly string[]): number {
  const at = parts.lastIndexOf(PACKAGE);
  return at > 0 && parts[at - 1] === "node_modules" ? at : -1;
}

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
const ANY = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/;

/**
 * `latest` is a higher `x.y.z` than `current`. A release is higher than a
 * prerelease of the same `x.y.z`. A `latest` that is not a plain `x.y.z`, or a
 * `current` that cannot be read, is never newer, so xr never downgrades.
 */
export function isNewer(latest: string, current: string): boolean {
  const next = RELEASE.exec(latest);
  const now = ANY.exec(current);
  if (!next || !now) return false;
  for (const i of [1, 2, 3]) {
    const diff = Number(next[i]) - Number(now[i]);
    if (diff !== 0) return diff > 0;
  }
  return now[4] !== undefined;
}

/** The global install command of `manager`, as a user types it. */
export function installCommand(
  manager: PackageManager,
  version: string,
): string {
  return manager === "npm"
    ? `npm i -g ${PACKAGE}@${version}`
    : `bun add -g ${PACKAGE}@${version}`;
}
