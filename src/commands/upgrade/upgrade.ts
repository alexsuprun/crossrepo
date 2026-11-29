import type { CommandUnit, Ctx } from "../../domain/ctx.ts";
import type { Block, Report } from "../../domain/report.ts";
import {
  detectInstall,
  type InstallKind,
  inNodeModules,
  installCommand,
  isNewer,
  type PackageManager,
} from "../../domain/upgrade.ts";
import { interrupted, XrError } from "../../errors/index.ts";
import { listenForInterrupts } from "../../runners/transaction.ts";
import { check } from "../../services/check.ts";

/**
 * `xr upgrade [--check]`: asks the package manager that installed the running
 * `xr` (npm or bun global) for the latest version and installs exactly that
 * version with it. Never downgrades, never asks. Runs in any folder and takes
 * no lock: it changes nothing in the codebase.
 */
export const xrUpgrade: CommandUnit = {
  accepts: ["none", "codebase", "project", "broken-project"],
  async run(ctx, _args, options = {}) {
    const ctrlC = listenForInterrupts(ctx.interrupts, () => interrupted());
    try {
      return await ctrlC.until(
        upgrade(ctx, options.check === true, ctrlC.signal),
      );
    } catch (error) {
      const stopped = error instanceof XrError && error.code === "interrupted";
      if (ctrlC.signal.aborted && !stopped) {
        throw interrupted(error);
      }
      throw error;
    }
  },
};

async function upgrade(
  ctx: Ctx,
  checkOnly: boolean,
  signal: AbortSignal,
): Promise<Report> {
  const manager = await findManager(ctx, signal);
  const current = ctx.version;
  const latest = await check(
    ctx,
    `Looking up the latest crossrepo with ${manager}`,
    () => ctx.installer.latestVersion(manager, signal),
  );
  const newer = isNewer(latest, current);
  if (checkOnly) {
    return report(
      newer
        ? `crossrepo ${latest} is available (now ${current}, ${manager}). Run \`xr upgrade\` to install it.`
        : `crossrepo ${current} is the latest version (${manager}).`,
      {
        current,
        latest,
        "upgrade-available": newer,
        manager,
      },
    );
  }
  if (!newer) {
    return report(`Already on the latest version (${current}).`, {
      version: current,
      latest,
      manager,
      upgraded: false,
    });
  }
  const command = installCommand(manager, latest);
  try {
    await check(ctx, `Installing crossrepo@${latest} with ${manager}`, () =>
      ctx.installer.install(manager, latest, signal),
    );
  } catch (error) {
    if (error instanceof XrError && !signal.aborted) {
      error.report = [
        { type: "value", key: "command", value: { code: command } },
      ];
    }
    throw error;
  }
  return report(`Upgraded crossrepo ${current} -> ${latest} (${manager})`, {
    previous: current,
    version: latest,
    manager,
    upgraded: true,
  });
}

/**
 * The package manager that installed the running `xr`. bun is found from the
 * path alone; `npm root -g` runs only for a script inside a `node_modules`
 * folder, so a source checkout never starts npm.
 */
async function findManager(
  ctx: Ctx,
  signal: AbortSignal,
): Promise<PackageManager> {
  const raw = ctx.installer.script;
  const script = raw === undefined ? undefined : realPath(ctx, raw);
  let kind: InstallKind = "unknown";
  if (script !== undefined) {
    const roots = {
      bunRoot: realPath(ctx, ctx.installer.bunRoot),
      platform: ctx.platform,
    };
    kind = detectInstall(script, roots);
    if (kind === "unknown" && inNodeModules(script, ctx.platform)) {
      const npmRoot = realPath(ctx, await ctx.installer.npmRoot(signal));
      kind = detectInstall(script, { ...roots, npmRoot });
    }
  }
  if (kind === "npm" || kind === "bun") return kind;
  const global = `\`${installCommand("npm", "latest")}\` or \`${installCommand("bun", "latest")}\``;
  throw new XrError({
    code: "upgrade-unsupported-install",
    message:
      kind === "bunx"
        ? "xr runs from bunx, so `xr upgrade` cannot upgrade it."
        : "xr does not run from a global npm or bun install, so `xr upgrade` cannot upgrade it.",
    hint:
      kind === "bunx"
        ? `Run \`bunx crossrepo@latest\` to use the latest version, or install it with ${global}.`
        : `Install it with ${global}; then \`xr upgrade\` works.`,
    details: { install: kind, script: script ?? null },
  });
}

/** `path` with symlinks resolved (`~/.bun/bin/xr` is one), or as given when that fails. */
function realPath(ctx: Ctx, path: string): string {
  try {
    return ctx.fs.realpath(path);
  } catch {
    return path;
  }
}

/** One note for text modes; the values are for JSON only, as the note shows them. */
function report(
  note: string,
  values: Record<string, string | boolean>,
): Report {
  const blocks: Block[] = [{ type: "note", tone: "ok", text: note }];
  for (const [key, value] of Object.entries(values)) {
    blocks.push({ type: "value", key, value, jsonOnly: true });
  }
  return { blocks };
}
