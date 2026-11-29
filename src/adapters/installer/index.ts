import { execFile } from "node:child_process";
import { join, resolve as resolvePath } from "node:path";
import { XrError } from "../../errors/index.ts";

/** The package managers `xr upgrade` uses. */
export type PackageManager = "npm" | "bun";

/**
 * The installer adapter, as `ctx.installer`: the only code that runs `npm` or
 * `bun`. Named calls only, each with fixed arguments and no shell (AD-6).
 * An aborted `signal` stops the child, and the call fails with `upgrade-failed`.
 */
export interface Installer {
  /** The path of the running `xr` script as started (`process.argv[1]`), or `undefined`. */
  readonly script: string | undefined;
  /** The bun install folder: `$BUN_INSTALL`, else `~/.bun`. */
  readonly bunRoot: string;
  /** `npm root -g`: the folder of the global npm packages. */
  npmRoot(signal?: AbortSignal): Promise<string>;
  /** The latest published version of crossrepo, from the registry of `manager`. */
  latestVersion(manager: PackageManager, signal?: AbortSignal): Promise<string>;
  /**
   * `npm i -g crossrepo@<version>` or `bun add -g crossrepo@<version>`; output goes
   * live to `stderr`. A `version` that is not `x.y.z` throws `internal` and runs nothing.
   */
  install(
    manager: PackageManager,
    version: string,
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface CreateInstallerOptions {
  platform: NodeJS.Platform;
  /** The env of the child; its `PATH` finds `npm` and `bun`. */
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  script: string | undefined;
  /** Gets the live output of `install`. */
  stderr: (text: string) => void;
}

const VERSION = /^\d+\.\d+\.\d+$/;

/**
 * The file and arguments to run. On Windows `npm` is `npm.cmd`, which `execFile`
 * cannot start without a shell, so it runs through `cmd.exe`. Every argument is
 * fixed or a checked version, so no user text reaches `cmd.exe`.
 */
export function commandLine(
  manager: PackageManager,
  args: readonly string[],
  platform: NodeJS.Platform,
): { file: string; args: string[] } {
  if (manager === "npm" && platform === "win32") {
    return { file: "cmd.exe", args: ["/d", "/s", "/c", "npm.cmd", ...args] };
  }
  return { file: manager, args: [...args] };
}

function installArgs(manager: PackageManager, version: string): string[] {
  return manager === "npm"
    ? ["i", "-g", `crossrepo@${version}`]
    : ["add", "-g", `crossrepo@${version}`];
}

const LOOKUP_ARGS: Record<PackageManager, string[]> = {
  npm: ["view", "crossrepo", "version"],
  bun: ["info", "crossrepo", "version"],
};

function lastLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1) ?? ""
  );
}

export function createInstaller({
  platform,
  env,
  home,
  script,
  stderr,
}: CreateInstallerOptions): Installer {
  const manual = (manager: PackageManager, version: string) =>
    `${manager} ${installArgs(manager, version).join(" ")}`;

  function run(
    manager: PackageManager,
    args: readonly string[],
    {
      signal,
      live = false,
      hint,
    }: {
      signal?: AbortSignal;
      live?: boolean;
      hint: string;
    },
  ): Promise<string> {
    const shown = `${manager} ${args.join(" ")}`;
    const failed = (message: string, details?: Record<string, unknown>) =>
      new XrError({ code: "upgrade-failed", message, hint, details });
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(failed(`\`${shown}\` was stopped before it started.`));
        return;
      }
      const line = commandLine(manager, args, platform);
      const child = execFile(
        line.file,
        line.args,
        {
          env,
          encoding: "utf8",
          windowsHide: true,
          signal,
          maxBuffer: Number.POSITIVE_INFINITY,
        },
        (error, stdout, childStderr) => {
          if (!error) {
            resolve(stdout);
            return;
          }
          if (signal?.aborted) {
            reject(failed(`\`${shown}\` was stopped.`));
            return;
          }
          const code = (error as { code?: unknown }).code;
          // On Windows npm runs through cmd.exe, which always exists and reports a missing npm.cmd itself.
          const viaCmd = manager === "npm" && platform === "win32";
          if (
            code === "ENOENT" ||
            (viaCmd && /is not recognized/i.test(childStderr))
          ) {
            reject(
              new XrError({
                code: "package-manager-not-found",
                message: `\`${manager}\` was not found on PATH.`,
                hint: `Install ${manager} or put it on PATH, then run \`xr upgrade\` again.`,
                details: { manager },
              }),
            );
            return;
          }
          const exitCode = typeof code === "number" ? code : null;
          const killedBy = (error as { signal?: unknown }).signal;
          if (typeof killedBy === "string" && killedBy) {
            reject(
              failed(`\`${shown}\` was stopped by ${killedBy}.`, {
                command: shown,
                exitCode,
                signal: killedBy,
                stderr: childStderr,
              }),
            );
            return;
          }
          const first = childStderr
            .split(/\r?\n/)
            .map((text) => text.trim())
            .find(Boolean);
          reject(
            failed(
              first
                ? `\`${shown}\` failed: ${first}`
                : `\`${shown}\` failed with exit code ${exitCode}.`,
              { command: shown, exitCode, stderr: childStderr },
            ),
          );
        },
      );
      if (live) {
        child.stdout?.on("data", (chunk: string) => stderr(chunk));
        child.stderr?.on("data", (chunk: string) => stderr(chunk));
      }
    });
  }

  return {
    script,
    bunRoot: env.BUN_INSTALL
      ? resolvePath(env.BUN_INSTALL)
      : join(home, ".bun"),
    async npmRoot(signal) {
      const stdout = await run("npm", ["root", "-g"], {
        signal,
        hint: `Install by hand: \`${manual("npm", "latest")}\` or \`${manual("bun", "latest")}\`.`,
      });
      return lastLine(stdout);
    },
    async latestVersion(manager, signal) {
      const hint = `Check the network, or install by hand: \`${manual(manager, "latest")}\`.`;
      const stdout = await run(manager, LOOKUP_ARGS[manager], { signal, hint });
      const version = lastLine(stdout);
      if (!VERSION.test(version)) {
        throw new XrError({
          code: "upgrade-failed",
          message: `\`${manager} ${LOOKUP_ARGS[manager].join(" ")}\` gave no version: ${version || "no output"}.`,
          hint,
        });
      }
      return version;
    },
    async install(manager, version, signal) {
      if (!VERSION.test(version)) {
        throw new XrError({
          code: "internal",
          message: `Refused to install the version "${version}".`,
        });
      }
      await run(manager, installArgs(manager, version), {
        signal,
        live: true,
        hint: `Run \`${manual(manager, version)}\` by hand to see the full error and fix it.`,
      });
    },
  };
}
