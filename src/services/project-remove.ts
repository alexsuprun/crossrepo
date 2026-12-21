import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  Ctx,
  DeleteBranchMode,
  FinalStep,
  ProcessCwd,
  Tx,
} from "../domain/ctx.ts";
import { PROJECT_LIST_HINT } from "../domain/hints.ts";
import { type HookName, hookEnv, hookVars } from "../domain/project.ts";
import type { RepoItem, Warning } from "../domain/report.ts";
import { GitError, XrError } from "../errors/index.ts";
import { defaultBranch } from "./default-branch.ts";
import { hookWarning, runHookSteps } from "./hooks.ts";
import { type ProjectEntry, targetProject } from "./projects.ts";

/** The flags of `xr project remove`. */
export interface ProjectRemoveOptions {
  /** Skip the uncommitted check only (D36). */
  force: boolean;
  /** `project.delete-branch`, with the saved profile applied. */
  deleteBranch: DeleteBranchMode;
}

/** What `xr project remove` did. */
export interface RemovedProject {
  projectDir: string;
  branch: string;
  repos: RepoItem[];
  /** `xr` was in the project folder and moved to the codebase. */
  movedOut: boolean;
}

/** The most uncommitted file names the `uncommitted-changes` message shows per worktree. */
const SHOWN_FILES = 5;

/**
 * The project to remove, in the order of `targetProject`: the one named
 * (folder name, else branch), else the project of the current project folder,
 * else the one picked. The current project needs a Yes in a terminal; No
 * throws `interrupted`. Runs before the transaction, so no lock is held while
 * the user answers. Changes nothing.
 */
export async function removeTarget(
  ctx: Pick<
    Ctx,
    "fs" | "config" | "out" | "prompt" | "discovery" | "interactive"
  >,
  codebase: string,
  args: readonly (string | undefined)[],
): Promise<ProjectEntry> {
  const [name] = args;
  const project = await targetProject(ctx, codebase, name, {
    message: "Pick the project to remove",
    missing: "Give the project to remove.",
    hint: "xr project remove <project>",
  });
  if (
    name === undefined &&
    ctx.discovery.kind === "project" &&
    ctx.interactive &&
    !(await ctx.prompt.confirm(`Remove the project ${project.name}?`))
  ) {
    throw new XrError({
      code: "interrupted",
      message: `The project ${project.name} was not removed.`,
    });
  }
  return project;
}

/**
 * The check phase and the delete phase of `xr project remove`, run inside a
 * transaction that holds the lock. The checks change nothing except
 * `origin/<default>`, which the merged check fetches: no drift, no uncommitted
 * changes (unless `force`), each branch merged when `deleteBranch` is
 * `merged`, `sh` found when `pre-remove` or `post-remove` is set, and
 * `pre-remove` passed. Then the `tx.finals` steps remove the worktrees, the
 * branches unless `deleteBranch` is `none`, and the project folder last.
 * Last, `post-remove` runs in the codebase folder; a failed or stopped line is
 * a `hook-failed` warning, not an error.
 */
export async function removeProject(
  ctx: Pick<
    Ctx,
    | "fs"
    | "git"
    | "out"
    | "config"
    | "hooks"
    | "processes"
    | "env"
    | "platform"
    | "cwd"
    | "chdir"
  >,
  tx: Tx,
  codebase: string,
  project: ProjectEntry,
  { force, deleteBranch }: ProjectRemoveOptions,
): Promise<RemovedProject> {
  const { fs } = ctx;
  const { path: projectDir, branch, repos } = project;
  const { signal } = tx;
  const worktree = (repo: string) => join(projectDir, repo);

  if (!fs.exists(join(projectDir, ".crossrepo", "project.yaml"))) {
    throw new XrError({
      code: "project-not-found",
      message: `The project ${project.name} is gone.`,
      hint: `Run \`${PROJECT_LIST_HINT}\` to see the projects.`,
      details: { project: project.name },
    });
  }
  checkDrift(fs, projectDir, repos);
  const missing = new Set(repos.filter((repo) => !fs.exists(worktree(repo))));
  if (!force) {
    await checkUncommitted(
      ctx,
      signal,
      repos
        .filter((repo) => !missing.has(repo))
        .map((repo) => ({ repo, path: worktree(repo) })),
      {
        lead: "Removing the project",
        hint: `Commit or stash the changes, then run the command again. Or run \`xr project remove ${project.name} --force\` to remove the project anyway.`,
      },
    );
  }
  // `--force` does not skip it: it guards the branches, not the worktrees.
  const checked =
    deleteBranch === "merged"
      ? await checkBranchesMerged(
          ctx,
          signal,
          codebase,
          repos,
          branch,
          project.profile,
        )
      : undefined;
  const { preRemove, postRemove } = ctx.config;
  if (preRemove.length || postRemove.length) ctx.hooks.findSh();
  const env = (hook: HookName) =>
    hookEnv(
      ctx.env,
      ctx.config.vars,
      hookVars({
        codebasePath: codebase,
        codebaseName: ctx.config.name ?? basename(codebase),
        projectPath: projectDir,
        projectName: project.name,
        branch,
        repos,
        changed: repos,
        hook,
      }),
      ctx.platform,
    );
  await runHookSteps(ctx, tx, "pre-remove", preRemove, {
    cwd: projectDir,
    env: env("pre-remove"),
    cleanup: (command) => ({
      what: "pre-remove hook",
      path: projectDir,
      command: `Undo by hand what \`${command}\` did, if anything.`,
    }),
  });

  const programs = await programsInWorktrees(
    ctx,
    signal,
    repos.filter((repo) => !missing.has(repo)).map(worktree),
  );
  // Before the delete: the folder must exist to find its real path.
  const realProjectDir = fs.realpath(projectDir);
  const movedOut = isInside(fs, projectDir, ctx.cwd);
  // Windows cannot delete the current folder of a process.
  if (movedOut) ctx.chdir(codebase);

  const branchResults = new Map<string, BranchResult>();
  const worktreeSteps = repos.map((repo) =>
    removeWorktreeFinal(ctx, codebase, projectDir, repo, missing.has(repo)),
  );
  const branchSteps =
    deleteBranch === "none"
      ? []
      : repos.map((repo) =>
          deleteBranchFinal(
            ctx,
            codebase,
            repo,
            branch,
            deleteBranch,
            branchResults,
            checked,
          ),
        );
  await tx.finals([
    ...worktreeSteps,
    ...branchSteps,
    {
      label: "Remove project folder",
      run: () => fs.remove(projectDir),
      manualCleanup: {
        what: "project folder",
        path: projectDir,
        command: `rm -rf "${projectDir}"`,
      },
    },
  ]);
  if (programs.length) {
    ctx.out.emit({
      type: "warning",
      warning: programsStillRunning(project.name, realProjectDir, programs),
    });
  }
  await runPostRemove(ctx, tx, "post-remove", postRemove, {
    cwd: codebase,
    env: env("post-remove"),
    done: "The project is removed.",
  });

  return {
    projectDir,
    branch,
    movedOut,
    repos: repos.map((repo) =>
      removedRepoItem(repo, missing.has(repo), branchResults.get(repo)),
    ),
  };
}

/**
 * The lines of a post-remove hook, one at a time, after the delete phase. The
 * first failed line, or a Ctrl-C, ends the hook with a `hook-failed` warning
 * whose hint starts with `done`: nothing can be undone, so the command still succeeds.
 */
export async function runPostRemove(
  ctx: Pick<Ctx, "hooks" | "out">,
  tx: Tx,
  hook: HookName,
  lines: readonly string[],
  {
    cwd,
    env,
    done,
  }: { cwd: string; env: Readonly<Record<string, string>>; done: string },
): Promise<void> {
  for (const [index, command] of lines.entries()) {
    try {
      await runHookSteps(ctx, tx, hook, [command], {
        cwd,
        env,
        cleanup: (line) => ({
          what: `${hook} hook`,
          path: cwd,
          command: `Undo by hand what \`${line}\` did, if anything.`,
        }),
      });
    } catch (error) {
      const warning = hookWarning(hook, error, lines.slice(index), done);
      if (!warning) throw error;
      ctx.out.emit({ type: "warning", warning });
      return;
    }
  }
}

/**
 * The "Remove worktree `<repo>`" final step: `git worktree remove --force`, or
 * `git worktree prune` when the worktree folder is `gone`.
 */
export function removeWorktreeFinal(
  ctx: Pick<Ctx, "git" | "fs">,
  codebase: string,
  projectDir: string,
  repo: string,
  gone: boolean,
): FinalStep {
  const dir = join(codebase, repo);
  const path = join(projectDir, repo);
  return {
    label: gone
      ? `Remove worktree ${repo} (worktree folder missing)`
      : `Remove worktree ${repo}`,
    run: () =>
      gone ? ctx.git.worktreePrune(dir) : removeWorktree(ctx, dir, path),
    manualCleanup: {
      what: `worktree of ${repo}`,
      path,
      command: gone
        ? `git -C "${dir}" worktree prune`
        : `git -C "${dir}" worktree remove --force "${path}"`,
    },
  };
}

/**
 * `git worktree remove --force`. When a running program writes a file while git
 * deletes, git fails with `Directory not empty`: then delete the rest and prune.
 */
async function removeWorktree(
  ctx: Pick<Ctx, "git" | "fs">,
  dir: string,
  path: string,
): Promise<void> {
  try {
    await ctx.git.worktreeRemove(dir, path);
  } catch (error) {
    // git runs with `LC_ALL=C`, so the text is stable.
    if (
      !(error instanceof GitError) ||
      !error.stderr.includes("Directory not empty")
    ) {
      throw error;
    }
    ctx.fs.remove(path);
    await ctx.git.worktreePrune(dir);
  }
}

/**
 * The "Delete branch `<repo>`" final step: `git branch -D`, as the merged check
 * already ran for `merged`. `checked` is the commit of each branch that check
 * found merged. Its result goes to `results`.
 */
export function deleteBranchFinal(
  ctx: Pick<Ctx, "git" | "out">,
  codebase: string,
  repo: string,
  branch: string,
  mode: Exclude<DeleteBranchMode, "none">,
  results: Map<string, BranchResult>,
  checked?: ReadonlyMap<string, string>,
): FinalStep {
  const dir = join(codebase, repo);
  return {
    label: `Delete branch ${repo}`,
    run: async () => {
      results.set(
        repo,
        await deleteProjectBranch(ctx, { dir, repo, branch, mode, checked }),
      );
    },
    manualCleanup: {
      what: `branch ${branch} of ${repo}`,
      path: dir,
      command: `git -C "${dir}" branch -D ${branch}`,
    },
  };
}

/** The `repos` item of a removed worktree. `branch` is the result of its branch step, if it ran. */
export function removedRepoItem(
  repo: string,
  missing: boolean,
  branch: BranchResult | undefined,
): RepoItem {
  const head = missing
    ? "worktree folder missing, git entry pruned"
    : "worktree removed";
  if (!branch) {
    return {
      repo,
      status: "ok",
      message: missing ? head : `${head}, branch kept`,
      branchDeleted: false,
    };
  }
  return {
    repo,
    status: "ok",
    message: `${head}, ${BRANCH_MESSAGES[branch]}`,
    branchDeleted: branch === "deleted",
  };
}

/** What the branch step of a repo did. */
export type BranchResult = "deleted" | "gone";

const BRANCH_MESSAGES: Record<BranchResult, string> = {
  deleted: "branch deleted",
  gone: "branch already gone",
};

/**
 * `git branch -D`; a branch that is not there is not an error. With `merged`,
 * a branch that moved since the merged check (for example a `pre-remove` hook
 * committed to it) fails the step, so it stays. With `all`, a branch with
 * commits on no remote gets a `branch-not-pushed` warning that gives its last
 * commit, so the user can restore it.
 */
async function deleteProjectBranch(
  ctx: Pick<Ctx, "git" | "out">,
  {
    dir,
    repo,
    branch,
    mode,
    checked,
  }: {
    dir: string;
    repo: string;
    branch: string;
    mode: Exclude<DeleteBranchMode, "none">;
    checked?: ReadonlyMap<string, string>;
  },
): Promise<BranchResult> {
  const commit = await ctx.git.revision(dir, `refs/heads/${branch}`);
  if (commit === undefined) return "gone";
  if (mode === "merged" && commit !== checked?.get(repo)) {
    throw new XrError({
      code: "branches-not-merged",
      message: `The branch ${branch} of ${dir} changed after the merged check, so it was kept.`,
      hint: "Look at its new commits. To delete it anyway, run the leftover command.",
      details: { branches: [{ repo, branch }] },
    });
  }
  const unpushed =
    mode === "all" && (await ctx.git.unpushedCommits(dir, branch)).length > 0;
  await ctx.git.branchDelete(dir, branch, { force: true });
  if (unpushed) {
    ctx.out.emit({
      type: "warning",
      warning: {
        code: "branch-not-pushed",
        message: `The branch ${branch} of ${dir} had commits on no remote. It was deleted; its last commit was ${commit}.`,
        hint: `To restore it, run \`git -C "${dir}" branch ${branch} ${commit}\`.`,
      },
    });
  }
  return "deleted";
}

/**
 * `branches-not-merged` when a project branch is not merged into
 * `origin/<default branch>` of its repo. A branch that is gone is skipped.
 * First fetches only the default branch from origin in each repo whose branch
 * is there, so a merge made on the remote counts. A failed fetch is a
 * `merged-check-not-fetched` warning, and the check uses the local ref as it
 * is; a Ctrl-C is not caught. Changes nothing apart from `origin/<default>`
 * and `git commit-tree`, which adds a commit that no ref points to. Gives the
 * checked commit of each branch, by repo. `profile` is the saved profile of
 * the project, for the key the hint names.
 */
export async function checkBranchesMerged(
  ctx: Pick<Ctx, "git" | "config" | "out">,
  signal: AbortSignal,
  codebase: string,
  repos: readonly string[],
  branch: string,
  profile: string | undefined,
): Promise<Map<string, string>> {
  const checked = new Map<string, string>();
  const unmerged: UnmergedBranch[] = [];
  for (const repo of repos) {
    const dir = join(codebase, repo);
    const commit = await ctx.git.revision(dir, `refs/heads/${branch}`, {
      signal,
    });
    if (commit === undefined) continue;
    const target = await defaultBranch(ctx, repo, dir, signal);
    const fetched = await fetchDefaultBranch(ctx, signal, repo, dir, target);
    if (await isMerged(ctx, signal, dir, commit, target)) {
      checked.set(repo, commit);
    } else {
      unmerged.push({ repo, branch, target, fetched });
    }
  }
  if (unmerged.length) {
    const key =
      profile !== undefined &&
      ctx.config.profiles[profile]?.deleteBranch !== undefined
        ? `profiles.${profile}.delete-branch`
        : "project.delete-branch";
    throw branchesNotMerged(unmerged, key);
  }
  return checked;
}

interface UnmergedBranch {
  repo: string;
  branch: string;
  target: string;
  /** The fetch of `origin/<target>` worked. */
  fetched: boolean;
}

/**
 * `git fetch` of `target` only. A `GitError` is a `merged-check-not-fetched`
 * warning and gives `false`; an aborted `signal` or any other error throws.
 */
async function fetchDefaultBranch(
  ctx: Pick<Ctx, "git" | "out">,
  signal: AbortSignal,
  repo: string,
  dir: string,
  target: string,
): Promise<boolean> {
  try {
    await ctx.git.fetchBranch(dir, target, { signal });
    return true;
  } catch (error) {
    if (signal.aborted || !(error instanceof GitError)) throw error;
    ctx.out.emit({
      type: "warning",
      warning: {
        code: "merged-check-not-fetched",
        message: `Could not fetch ${target} from origin in ${repo}, so the merged check used the local origin/${target}, which can be out of date.`,
        hint: `Run \`git -C "${dir}" fetch origin ${target}\` to see the error.`,
      },
    });
    return false;
  }
}

/**
 * The branch is an ancestor of `origin/<target>`, or its net change is there
 * already (a squash merge): a commit with the tree of the branch on top of the
 * merge base is one that `git cherry` marks with `-`. A branch whose tree is
 * the tree of the merge base changes nothing, so it counts as merged.
 */
async function isMerged(
  ctx: Pick<Ctx, "git">,
  signal: AbortSignal,
  dir: string,
  head: string,
  target: string,
): Promise<boolean> {
  const { git } = ctx;
  const upstream = `refs/remotes/origin/${target}`;
  if ((await git.revision(dir, upstream, { signal })) === undefined) {
    return false;
  }
  if (await git.isAncestor(dir, head, upstream, { signal })) return true;
  const base = await git.mergeBase(dir, upstream, head, { signal });
  if (base === undefined) return false;
  const tree = await git.revision(dir, `${head}^{tree}`, { signal });
  if (tree === undefined) return false;
  if (tree === (await git.revision(dir, `${base}^{tree}`, { signal }))) {
    return true;
  }
  const squash = await git.commitTree(dir, tree, base, { signal });
  return git.cherry(dir, upstream, squash, { signal });
}

function branchesNotMerged(unmerged: UnmergedBranch[], key: string): XrError {
  const lines = unmerged.map(
    ({ repo, branch, target }) =>
      `  ${repo}: ${branch} (not in origin/${target})`,
  );
  const notFetched = unmerged
    .filter(({ fetched }) => !fetched)
    .map(({ repo }) => repo);
  const merge = notFetched.length
    ? `Merge the branches, or, when they are merged already, make \`git fetch\` work in ${notFetched.join(", ")} (xr could not fetch there)`
    : "Merge the branches";
  return new XrError({
    code: "branches-not-merged",
    message: [
      `\`${key}\` is \`merged\`, but these branches are not merged:`,
      ...lines,
    ].join("\n"),
    hint: `${merge}, then run the command again. To delete them anyway, set \`${key}: all\` (or \`none\` to keep them) in \`.crossrepo/config.local.yaml\`, run the command again, then remove that setting.`,
    details: {
      branches: unmerged.map(({ repo, branch }) => ({ repo, branch })),
    },
  });
}

/**
 * The folders in the project folder that are not repos of the record, in name
 * order. Files and folders whose name starts with `.` (such as `.idea`) do not count.
 */
export function driftFolders(
  fs: Ctx["fs"],
  projectDir: string,
  repos: readonly string[],
): string[] {
  const known = new Set(repos);
  return fs
    .listDirs(projectDir)
    .filter((name) => !known.has(name) && !name.startsWith("."));
}

/** `project-drift` when `driftFolders` finds a folder. */
function checkDrift(
  fs: Ctx["fs"],
  projectDir: string,
  repos: readonly string[],
): void {
  const folders = driftFolders(fs, projectDir, repos);
  if (!folders.length) return;
  const list = folders.join(", ");
  throw new XrError({
    code: "project-drift",
    message: `The project folder ${projectDir} has ${folders.length === 1 ? "a folder that is not a repo" : "folders that are not repos"} of the project: ${list}.`,
    hint: `Move ${list} out of the project folder, then run the command again.`,
    details: { path: projectDir, folders },
  });
}

/** The texts of the `uncommitted-changes` error. */
export interface UncommittedTexts {
  /** The start of the message, such as `Removing the project`. */
  lead: string;
  hint: string;
}

/**
 * `uncommitted-changes` when a worktree has changed, staged or untracked files
 * that are not ignored (D36). Reads only.
 */
export async function checkUncommitted(
  ctx: Pick<Ctx, "git">,
  signal: AbortSignal,
  worktrees: readonly { repo: string; path: string }[],
  texts: UncommittedTexts,
): Promise<void> {
  const changed: { repo: string; path: string; files: string[] }[] = [];
  for (const { repo, path } of worktrees) {
    const files = await ctx.git.uncommittedFiles(path, { signal });
    if (files.length) changed.push({ repo, path, files });
  }
  if (changed.length) throw uncommittedChanges(changed, texts);
}

function uncommittedChanges(
  worktrees: { repo: string; path: string; files: string[] }[],
  { lead, hint }: UncommittedTexts,
): XrError {
  const lines = worktrees.map(({ repo, path, files }) => {
    const shown = files.slice(0, SHOWN_FILES).join(", ");
    const more =
      files.length > SHOWN_FILES
        ? ` and ${files.length - SHOWN_FILES} more`
        : "";
    const count = `${files.length} uncommitted ${files.length === 1 ? "file" : "files"}`;
    return `  ${repo} (${path}): ${count} (${shown}${more})`;
  });
  return new XrError({
    code: "uncommitted-changes",
    message: [`${lead} would lose uncommitted changes:`, ...lines].join("\n"),
    hint,
    details: { worktrees },
  });
}

/**
 * The programs, other than `xr` and its ancestors, whose current folder is in
 * one of `worktrees`. Empty when `xr` cannot tell (Windows, no `lsof`). Reads only.
 */
async function programsInWorktrees(
  ctx: Pick<Ctx, "fs" | "processes">,
  signal: AbortSignal,
  worktrees: readonly string[],
): Promise<ProcessCwd[]> {
  if (!worktrees.length) return [];
  const list = await ctx.processes.cwds(signal);
  if (!list) return [];
  // `lsof` prints real paths (on macOS `/var` is `/private/var`).
  return processesInWorktrees(
    list,
    ctx.processes.self,
    worktrees.map((path) => ctx.fs.realpath(path)),
  );
}

/** The `programs-still-running` warning: these programs now run in a deleted folder. */
function programsStillRunning(
  name: string,
  realProjectDir: string,
  programs: readonly ProcessCwd[],
): Warning {
  return {
    code: "programs-still-running",
    message: `These programs still run in a folder of the removed project ${name}:`,
    lines: programs.map(
      ({ pid, command, cwd }) =>
        `${pid} ${command}  ${relative(realProjectDir, cwd)}`,
    ),
    hint: "Stop or restart them: their folder is gone.",
  };
}

/**
 * The processes whose `cwd` is one of `folders` (real paths) or inside one,
 * without `self` and its ancestors (found by following `ppid` in `processes`).
 */
export function processesInWorktrees(
  processes: readonly ProcessCwd[],
  self: number,
  folders: readonly string[],
): ProcessCwd[] {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const skip = new Set<number>([self]);
  for (
    let pid: number | undefined = byPid.get(self)?.ppid;
    pid !== undefined && pid > 1 && !skip.has(pid);
    pid = byPid.get(pid)?.ppid
  ) {
    skip.add(pid);
  }
  const inside = (cwd: string) =>
    folders.some(
      (folder) =>
        cwd === folder ||
        cwd.startsWith(folder.endsWith(sep) ? folder : folder + sep),
    );
  return processes.filter(({ pid, cwd }) => !skip.has(pid) && inside(cwd));
}

/** `dir` is `folder` or inside it, with symlinks resolved when the paths exist. */
export function isInside(fs: Ctx["fs"], folder: string, dir: string): boolean {
  const real = (path: string) => {
    try {
      return fs.realpath(path);
    } catch {
      return resolve(path);
    }
  };
  const rel = relative(real(folder), real(dir));
  return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}
