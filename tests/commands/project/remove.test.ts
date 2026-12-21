import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as gitAdapter from "../../../src/adapters/git/index.ts";
import * as hooksAdapter from "../../../src/adapters/hooks/index.ts";
import * as processesAdapter from "../../../src/adapters/processes/index.ts";
import * as promptAdapter from "../../../src/adapters/prompt/index.ts";
import { main } from "../../../src/cli/index.ts";
import { renderCodebaseConfig } from "../../../src/domain/codebase-config.ts";
import { GitError } from "../../../src/errors/index.ts";
import { afterCall, withFault } from "../../helpers/faults.ts";
import { git, makeRepos } from "../../helpers/git.ts";
import {
  type FakeInterrupts,
  fakeInterrupts,
} from "../../helpers/interrupts.ts";
import { type Isolation, isolate, writeFile } from "../../helpers/isolate.ts";
import { fakeConfirm, fakeKeys, fakePick } from "../../helpers/prompt.ts";

let iso: Isolation;
let codebase: string;
let projects: string;
let configFile: string;
let lockFile: string;
let login: string;
let remotes: Record<string, string | undefined>;
let spies: { mockRestore(): void }[];
let interrupts: FakeInterrupts;
let chdirs: string[];

const REMOVE = ["project", "remove"];
const ESCAPE = "\x1b";

beforeEach(async () => {
  iso = isolate();
  codebase = join(iso.root, "shop");
  projects = join(codebase, ".projects");
  mkdirSync(codebase);
  configFile = join(codebase, ".crossrepo", "config.yaml");
  lockFile = join(codebase, ".crossrepo", "xr.lock");
  spies = [];
  interrupts = fakeInterrupts();
  chdirs = [];
  remotes = makeRepos(codebase, { api: {}, web: {} });
  writeConfig();
  writeFile(join(codebase, "AGENTS.md"), "# Team\n");
  const made = await run(["project", "create", "feat/login", "--all"]);
  if (made.code !== 0) throw new Error(made.stderr);
  login = join(projects, "feat--login");
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  iso.restore();
});

/** The codebase config with api and web, plus `extra` YAML at the end. */
function writeConfig(extra = "") {
  writeFile(
    configFile,
    renderCodebaseConfig([
      { name: "api", remote: remotes.api as string, defaultBranch: "main" },
      { name: "web", remote: remotes.web as string, defaultBranch: "main" },
    ]) + extra,
  );
}

/** Puts `pre-remove` lines in the codebase config. */
function preRemove(lines: string[]) {
  hooks({ "pre-remove": lines });
}

/** Puts hook lists, such as `{ "post-remove": [...] }`, and optional vars YAML in the codebase config. */
function hooks(lists: Record<string, string[]>, vars = "") {
  writeConfig(
    [
      "project:",
      ...Object.entries(lists).flatMap(([name, lines]) => [
        `  ${name}:`,
        ...lines.map((line) => `    - ${JSON.stringify(line)}`),
      ]),
      vars,
      "",
    ].join("\n"),
  );
}

function testEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  return env;
}

interface RunOptions {
  cwd?: string;
  tty?: boolean;
}

async function run(
  argv: string[],
  { cwd = codebase, tty = false }: RunOptions = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await main({
    version: "1.2.3",
    argv,
    env: testEnv(),
    isTTY: { stdin: tty, stdout: tty, stderr: false },
    cwd,
    home: iso.home,
    interrupts,
    // The test runner must never change its own folder.
    chdir: (dir) => {
      chdirs.push(dir);
    },
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

async function json(argv: string[], options?: RunOptions) {
  const result = await run(["--json", ...argv], options);
  return { ...result, data: JSON.parse(result.stdout) };
}

/** Makes `createGit` give a wrapped adapter for the rest of the test. */
function fakeGit(wrap: (git: gitAdapter.Git) => gitAdapter.Git) {
  const real = gitAdapter.createGit;
  spies.push(
    spyOn(gitAdapter, "createGit").mockImplementation((options) =>
      wrap(real(options)),
    ),
  );
}

function branches(repo: string): string[] {
  return git(join(codebase, repo), "branch", "--format=%(refname:short)")
    .split("\n")
    .filter(Boolean)
    .sort();
}

function worktreePaths(repo: string): string[] {
  return (
    git(join(codebase, repo), "worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      // git writes `C:/x` on Windows.
      .map((line) => resolve(line.slice("worktree ".length)))
  );
}

/** What a refused remove must leave as it was. */
function state() {
  return {
    projects: existsSync(projects) ? readdirSync(projects).sort() : null,
    login: existsSync(login) ? readdirSync(login).sort() : null,
    api: { branches: branches("api"), worktrees: worktreePaths("api") },
    web: { branches: branches("web"), worktrees: worktreePaths("web") },
  };
}

/** The state after a remove of `feat--login` that kept the branches. */
function removedState() {
  return {
    projects: [],
    login: null,
    api: {
      branches: ["feat/login", "main"],
      worktrees: [join(codebase, "api")],
    },
    web: {
      branches: ["feat/login", "main"],
      worktrees: [join(codebase, "web")],
    },
  };
}

const kept = (repo: string) => ({
  repo,
  status: "ok",
  message: "worktree removed, branch kept",
  branchDeleted: false,
});

describe("xr project remove: success", () => {
  test("by folder name, --json: worktrees and folder gone, branches kept", async () => {
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data).toEqual({
      ok: true,
      warnings: [],
      project: login,
      branch: "feat/login",
      repos: [kept("api"), kept("web")],
    });
    expect(state()).toEqual(removedState());
    expect(existsSync(lockFile)).toBe(false);
    expect(chdirs).toEqual([]);
  });

  test("by branch: the same as by folder name", async () => {
    const result = await json([...REMOVE, "feat/login"]);
    expect(result.code).toBe(0);
    expect(result.data.project).toBe(login);
    expect(state()).toEqual(removedState());
  });

  test("text mode: the step lines in delete order, then the Report", async () => {
    writeConfig("project:\n  delete-branch: merged\n");
    const result = await run([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    const order = [
      "✓ Remove worktree api",
      "✓ Remove worktree web",
      "✓ Delete branch api",
      "✓ Delete branch web",
      "✓ Remove project folder",
    ].map((line) => result.stderr.indexOf(line));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(result.stdout).toBe(
      [
        join(".projects", "feat--login"),
        "",
        "feat/login",
        "",
        "✓ api: worktree removed, branch deleted",
        "✓ web: worktree removed, branch deleted",
        "",
      ].join("\n"),
    );
  });

  test("an ignored file only: the remove goes on", async () => {
    appendFileSync(join(codebase, "api", ".git", "info", "exclude"), "*.log\n");
    writeFile(join(login, "api", "debug.log"), "x\n");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(state()).toEqual(removedState());
  });

  test("unpushed commits do not count as lost work", async () => {
    git(join(login, "api"), "commit", "--quiet", "--allow-empty", "-m", "x");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
  });

  test("a folder whose name starts with a dot is not drift and goes with the project", async () => {
    mkdirSync(join(login, ".idea"));
    writeFile(join(login, ".idea", "workspace.xml"), "x\n");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(existsSync(login)).toBe(false);
  });

  test("files next to the worktrees, such as AGENTS.md, are not drift", async () => {
    writeFile(join(login, "notes.txt"), "mine\n");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(existsSync(login)).toBe(false);
  });

  test("--force with changes: the worktree goes with its changes", async () => {
    writeFile(join(login, "api", "new.txt"), "x\n");
    const result = await json([...REMOVE, "feat--login", "--force"]);
    expect(result.code).toBe(0);
    expect(state()).toEqual(removedState());
  });

  test("a worktree on another branch is accepted", async () => {
    git(join(login, "api"), "switch", "--quiet", "-c", "other");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.repos).toEqual([kept("api"), kept("web")]);
    expect(worktreePaths("api")).toEqual([join(codebase, "api")]);
  });

  test("a missing worktree folder: git worktree prune, with the warning on the step line", async () => {
    rmSync(join(login, "api"), { recursive: true });
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.repos).toEqual([
      {
        repo: "api",
        status: "ok",
        message: "worktree folder missing, git entry pruned",
        branchDeleted: false,
      },
      kept("web"),
    ]);
    expect(result.stderr).toContain(
      "✓ Remove worktree api (worktree folder missing)",
    );
    expect(state()).toEqual(removedState());
  });

  test("a broken record of another project is a warning, not a stop", async () => {
    writeFile(join(projects, "broken", ".crossrepo", "project.yaml"), "x: [\n");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.warnings.map((w: { code: string }) => w.code)).toEqual([
      "invalid-project-record",
    ]);
    expect(existsSync(login)).toBe(false);
  });
});

describe("xr project remove with project.delete-branch", () => {
  const localFile = () => join(codebase, ".crossrepo", "config.local.yaml");
  const userFile = () => join(iso.home, ".crossrepo", "config.yaml");
  /** Commits a new file in the worktree of `repo`; gives the commit. */
  const commitIn = (repo: string, file = "x.txt", text = "x\n") => {
    const dir = join(login, repo);
    writeFile(join(dir, file), text);
    git(dir, "add", "--", file);
    git(dir, "commit", "--quiet", "-m", `add ${file}`);
    return git(dir, "rev-parse", "HEAD").trim();
  };
  /**
   * Puts the same change as a new commit on origin main, as a squash merge
   * does, and fetches it unless `fetch` is false.
   */
  const squashToOrigin = (
    repo: string,
    file = "x.txt",
    text = "x\n",
    fetch = true,
  ) => {
    const work = join(iso.root, `squash-${repo}`);
    git(iso.root, "clone", "--quiet", remotes[repo] as string, work);
    writeFile(join(work, "other.txt"), "other\n");
    git(work, "add", "other.txt");
    git(work, "commit", "--quiet", "-m", "other");
    writeFile(join(work, file), text);
    git(work, "add", "--", file);
    git(work, "commit", "--quiet", "-m", "squash");
    git(work, "push", "--quiet", "origin", "main");
    if (fetch) git(join(codebase, repo), "fetch", "--quiet", "origin");
  };
  /** Points origin of `repo` to a folder that does not exist, so a fetch fails. */
  const breakOrigin = (repo: string) =>
    git(
      join(codebase, repo),
      "remote",
      "set-url",
      "origin",
      join(iso.root, "gone"),
    );
  /** Records the repo folder of each `fetchBranch` call. */
  const countFetches = () => {
    const calls: string[] = [];
    fakeGit((g) => ({
      ...g,
      fetchBranch: (dir, branch, options) => {
        calls.push(`${dir} ${branch}`);
        return g.fetchBranch(dir, branch, options);
      },
    }));
    return calls;
  };
  const notFetched = (repo: string) => ({
    code: "merged-check-not-fetched",
    message: `Could not fetch main from origin in ${repo}, so the merged check used the local origin/main, which can be out of date.`,
    hint: `Run \`git -C "${join(codebase, repo)}" fetch origin main\` to see the error.`,
  });
  const deleteBranch = (mode: string) =>
    writeFile(localFile(), `project:\n  delete-branch: ${mode}\n`);
  const deleted = (repo: string) => ({
    repo,
    status: "ok",
    message: "worktree removed, branch deleted",
    branchDeleted: true,
  });

  test("none: the branches are kept, the output as with no key", async () => {
    deleteBranch("none");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.repos).toEqual([kept("api"), kept("web")]);
    expect(state()).toEqual(removedState());
  });

  test("merged, branches with no own commits: deleted", async () => {
    deleteBranch("merged");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([]);
    expect(result.data.repos).toEqual([deleted("api"), deleted("web")]);
    expect(branches("api")).toEqual(["main"]);
    expect(branches("web")).toEqual(["main"]);
  });

  test("merged, a branch that origin/main has (fast-forward): deleted", async () => {
    deleteBranch("merged");
    commitIn("api");
    git(join(login, "api"), "push", "--quiet", "origin", "HEAD:main");
    git(join(codebase, "api"), "fetch", "--quiet", "origin");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.repos[0]).toEqual(deleted("api"));
    expect(branches("api")).toEqual(["main"]);
  });

  test("merged, a squash-merged branch: deleted with -D", async () => {
    deleteBranch("merged");
    commitIn("api");
    squashToOrigin("api");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.ok).toBe(true);
    expect(result.data.warnings).toEqual([]);
    expect(result.data.repos).toEqual([deleted("api"), deleted("web")]);
    expect(branches("api")).toEqual(["main"]);
  });

  test("merged, a branch squash-merged on origin that the local origin/main does not have yet: fetched, deleted", async () => {
    deleteBranch("merged");
    commitIn("api");
    squashToOrigin("api", "x.txt", "x\n", false);
    expect(git(join(codebase, "api"), "rev-parse", "origin/main")).not.toBe(
      git(remotes.api as string, "rev-parse", "main"),
    );
    const calls = countFetches();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([]);
    expect(result.data.repos).toEqual([deleted("api"), deleted("web")]);
    expect(branches("api")).toEqual(["main"]);
    expect(calls).toEqual([
      `${join(codebase, "api")} main`,
      `${join(codebase, "web")} main`,
    ]);
  });

  test("merged, the fetch runs before pre-remove and before any worktree is removed", async () => {
    const out = join(iso.root, "pre.txt");
    preRemove([`touch "${out}"`]);
    deleteBranch("merged");
    const seen: boolean[][] = [];
    fakeGit((g) => ({
      ...g,
      fetchBranch: (dir, branch, options) => {
        seen.push([
          existsSync(out),
          existsSync(join(login, "api")),
          existsSync(join(login, "web")),
        ]);
        return g.fetchBranch(dir, branch, options);
      },
    }));
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(seen).toEqual([
      [false, true, true],
      [false, true, true],
    ]);
    expect(existsSync(out)).toBe(true);
  });

  test("merged, the fetch fails and the local ref has the merge: deleted, a merged-check-not-fetched warning, exit 0", async () => {
    deleteBranch("merged");
    breakOrigin("api");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([notFetched("api")]);
    expect(result.data.repos).toEqual([deleted("api"), deleted("web")]);
    expect(branches("api")).toEqual(["main"]);
  });

  test("merged, the fetch fails and the local ref is stale: branches-not-merged with a git fetch hint, nothing changed", async () => {
    deleteBranch("merged");
    commitIn("api");
    squashToOrigin("api", "x.txt", "x\n", false);
    breakOrigin("api");
    const before = state();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("branches-not-merged");
    expect(result.data.error.details).toEqual({
      branches: [{ repo: "api", branch: "feat/login" }],
    });
    expect(result.data.error.hint).toContain("git fetch");
    expect(result.data.warnings).toEqual([notFetched("api")]);
    expect(state()).toEqual(before);
  });

  test("merged, a git error that is not a GitError is not turned into a warning", async () => {
    deleteBranch("merged");
    fakeGit((g) => withFault(g, "fetchBranch", 1, new Error("boom")));
    const before = state();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("internal");
    expect(state()).toEqual(before);
  });

  test("merged, Ctrl-C during the fetch: interrupted, no warning, nothing changed, exit 130", async () => {
    deleteBranch("merged");
    fakeGit((g) => ({
      ...g,
      fetchBranch: () => {
        interrupts.fire();
        return Promise.reject(
          new GitError({ args: ["fetch"], exitCode: null, stderr: "" }),
        );
      },
    }));
    const before = state();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(130);
    expect(result.data.error.code).toBe("interrupted");
    expect(result.data.warnings).toEqual([]);
    expect(state()).toEqual(before);
    expect(existsSync(lockFile)).toBe(false);
  });

  for (const mode of ["all", "none"]) {
    test(`${mode}: no fetch`, async () => {
      deleteBranch(mode);
      const calls = countFetches();
      const result = await json([...REMOVE, "feat--login"]);
      expect(result.code).toBe(0);
      expect(calls).toEqual([]);
    });
  }

  test("merged, a branch deleted by hand: no fetch in that repo", async () => {
    deleteBranch("merged");
    git(join(login, "api"), "switch", "--quiet", "-c", "other");
    git(join(codebase, "api"), "branch", "-D", "feat/login");
    const calls = countFetches();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(calls).toEqual([`${join(codebase, "web")} main`]);
  });

  test("merged, a squash-merged branch with two commits: deleted", async () => {
    deleteBranch("merged");
    commitIn("api", "a.txt", "a\n");
    commitIn("api", "b.txt", "b\n");
    const work = join(iso.root, "squash2");
    git(iso.root, "clone", "--quiet", remotes.api as string, work);
    writeFile(join(work, "other.txt"), "other\n");
    git(work, "add", "other.txt");
    git(work, "commit", "--quiet", "-m", "other");
    writeFile(join(work, "a.txt"), "a\n");
    writeFile(join(work, "b.txt"), "b\n");
    git(work, "add", "a.txt", "b.txt");
    git(work, "commit", "--quiet", "-m", "squash");
    git(work, "push", "--quiet", "origin", "main");
    git(join(codebase, "api"), "fetch", "--quiet", "origin");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.repos).toEqual([deleted("api"), deleted("web")]);
    expect(branches("api")).toEqual(["main"]);
    expect(branches("web")).toEqual(["main"]);
  });

  test("merged, a pre-remove hook that commits to the branch: the branch stays, its step is a leftover", async () => {
    deleteBranch("merged");
    preRemove(["git -C api commit --quiet --allow-empty -m late"]);
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("branches-not-merged");
    expect(
      result.data.error.details.leftovers.map(
        (leftover: { what: string }) => leftover.what,
      ),
    ).toEqual([
      "branch feat/login of api",
      "branch feat/login of web",
      "project folder",
    ]);
    expect(
      git(
        join(codebase, "api"),
        "log",
        "-1",
        "--format=%s",
        "feat/login",
      ).trim(),
    ).toBe("late");
  });

  test("merged, a saved profile that sets delete-branch: the hint names the profile key", async () => {
    writeConfig(
      "project:\n  delete-branch: all\nprofiles:\n  spike:\n    delete-branch: merged\n",
    );
    appendFileSync(
      join(login, ".crossrepo", "project.yaml"),
      "profile: spike\n",
    );
    commitIn("api");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("branches-not-merged");
    expect(result.data.error.hint).toContain(
      "`profiles.spike.delete-branch: all`",
    );
    expect(result.data.error.hint).not.toContain("project.delete-branch");
  });

  test("merged, a branch whose commits change nothing in the end: deleted", async () => {
    deleteBranch("merged");
    const dir = join(login, "api");
    commitIn("api");
    git(dir, "rm", "--quiet", "x.txt");
    git(dir, "commit", "--quiet", "-m", "drop x.txt");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(branches("api")).toEqual(["main"]);
  });

  test("merged, an unmerged branch: branches-not-merged, nothing changed, pre-remove not run", async () => {
    const out = join(iso.root, "pre.txt");
    preRemove([`touch "${out}"`]);
    deleteBranch("merged");
    commitIn("api");
    const before = state();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    const { error } = result.data;
    expect(error.code).toBe("branches-not-merged");
    expect(error.details).toEqual({
      branches: [{ repo: "api", branch: "feat/login" }],
    });
    expect(error.message).toContain("  api: feat/login (not in origin/main)");
    expect(error.message).not.toContain("<default branch>");
    expect(error.hint).not.toContain("git fetch");
    expect(error.hint).toContain("`project.delete-branch: all`");
    expect(error.hint).toContain("config.local.yaml");
    expect(error.hint).toContain("remove that setting");
    expect(state()).toEqual(before);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(lockFile)).toBe(false);
  });

  test("merged, unmerged branches in both repos: each is listed", async () => {
    deleteBranch("merged");
    commitIn("api");
    commitIn("web");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.details.branches).toEqual([
      { repo: "api", branch: "feat/login" },
      { repo: "web", branch: "feat/login" },
    ]);
  });

  test("merged, an unmerged branch with --force: still branches-not-merged", async () => {
    deleteBranch("merged");
    commitIn("api");
    const before = state();
    const result = await json([...REMOVE, "feat--login", "--force"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("branches-not-merged");
    expect(state()).toEqual(before);
  });

  test("merged, the check runs after the uncommitted check", async () => {
    deleteBranch("merged");
    commitIn("api");
    writeFile(join(login, "web", "new.txt"), "x\n");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.data.error.code).toBe("uncommitted-changes");
  });

  for (const mode of ["merged", "all"]) {
    test(`${mode}, a branch deleted by hand: branch already gone, exit 0`, async () => {
      deleteBranch(mode);
      git(join(login, "api"), "switch", "--quiet", "-c", "other");
      git(join(codebase, "api"), "branch", "-D", "feat/login");
      const result = await json([...REMOVE, "feat--login"]);
      expect(result.code).toBe(0);
      expect(result.data.repos[0]).toEqual({
        repo: "api",
        status: "ok",
        message: "worktree removed, branch already gone",
        branchDeleted: false,
      });
      expect(result.data.warnings).toEqual([]);
    });
  }

  test("merged, a missing worktree folder still gets its branch step", async () => {
    deleteBranch("merged");
    rmSync(join(login, "web"), { recursive: true });
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.repos[1]).toEqual({
      repo: "web",
      status: "ok",
      message: "worktree folder missing, git entry pruned, branch deleted",
      branchDeleted: true,
    });
    expect(branches("web")).toEqual(["main"]);
  });

  test("merged, no default branch: no-default-branch, nothing changed", async () => {
    writeFile(
      configFile,
      [
        "repos:",
        "  api:",
        `    remote: ${JSON.stringify(remotes.api)}`,
        "  web:",
        `    remote: ${JSON.stringify(remotes.web)}`,
        "    default-branch: main",
        "",
      ].join("\n"),
    );
    git(join(codebase, "api"), "remote", "set-head", "origin", "--delete");
    deleteBranch("merged");
    const before = state();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("no-default-branch");
    expect(state()).toEqual(before);
  });

  test("merged, a default branch that origin does not have: branches-not-merged", async () => {
    writeFile(
      configFile,
      [
        "repos:",
        "  api:",
        `    remote: ${JSON.stringify(remotes.api)}`,
        "    default-branch: trunk",
        "  web:",
        `    remote: ${JSON.stringify(remotes.web)}`,
        "    default-branch: main",
        "",
      ].join("\n"),
    );
    deleteBranch("merged");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.details.branches).toEqual([
      { repo: "api", branch: "feat/login" },
    ]);
  });

  test("all, an unmerged branch that is pushed: deleted, no warning", async () => {
    deleteBranch("all");
    commitIn("api");
    git(join(login, "api"), "push", "--quiet", "origin", "feat/login");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([]);
    expect(result.data.repos).toEqual([deleted("api"), deleted("web")]);
    expect(branches("api")).toEqual(["main"]);
  });

  test("all, a branch with commits on no remote: deleted, a branch-not-pushed warning with a restore hint, exit 0", async () => {
    deleteBranch("all");
    const commit = commitIn("api");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.repos).toEqual([deleted("api"), deleted("web")]);
    const api = join(codebase, "api");
    expect(result.data.warnings).toEqual([
      {
        code: "branch-not-pushed",
        message: `The branch feat/login of ${api} had commits on no remote. It was deleted; its last commit was ${commit}.`,
        hint: `To restore it, run \`git -C "${api}" branch feat/login ${commit}\`.`,
      },
    ]);
    expect(branches("api")).toEqual(["main"]);
    git(api, "branch", "feat/login", commit);
  });

  test("the level merge: codebase merged wins over user all", async () => {
    writeFile(userFile(), "project:\n  delete-branch: all\n");
    writeConfig("project:\n  delete-branch: merged\n");
    commitIn("api");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("branches-not-merged");
  });

  test("the saved profile wins over project.delete-branch", async () => {
    writeConfig(
      "project:\n  delete-branch: none\nprofiles:\n  spike:\n    delete-branch: all\n",
    );
    appendFileSync(
      join(login, ".crossrepo", "project.yaml"),
      "profile: spike\n",
    );
    commitIn("api");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(branches("api")).toEqual(["main"]);
    expect(branches("web")).toEqual(["main"]);
  });

  test("a bad value: invalid-config names the file and the key", async () => {
    deleteBranch("yes");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("invalid-config");
    expect(result.data.error.message).toContain(localFile());
    expect(result.data.error.message).toContain("project.delete-branch");
    expect(existsSync(login)).toBe(true);
  });

  test("the old --delete-branch flag: a usage error, exit 2", async () => {
    const before = state();
    const result = await json([...REMOVE, "feat--login", "--delete-branch"]);
    expect(result.code).toBe(2);
    expect(result.data.error.code).toBe("usage");
    expect(state()).toEqual(before);
  });
});

describe("xr project remove: refused, nothing changes", () => {
  test("an unknown name: project-not-found", async () => {
    const before = state();
    const result = await json([...REMOVE, "nope"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("project-not-found");
    expect(state()).toEqual(before);
  });

  test("a project gone before the lock is taken: project-not-found, no lock left", async () => {
    spies.push(
      spyOn(promptAdapter, "createPrompt").mockImplementation(() => ({
        pick: () => {
          rmSync(join(login, ".crossrepo"), { recursive: true });
          return Promise.resolve("feat--login");
        },
      })),
    );
    const result = await run(REMOVE, { tty: true });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("The project feat--login is gone.");
    expect(existsSync(lockFile)).toBe(false);
  });

  test("outside a codebase: not-a-codebase", async () => {
    const result = await json([...REMOVE, "feat--login"], { cwd: iso.root });
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("not-a-codebase");
    expect(existsSync(login)).toBe(true);
  });

  for (const [kind, make] of [
    [
      "changed",
      (dir: string) => {
        writeFile(join(dir, "a.txt"), "1\n");
        git(dir, "add", "a.txt");
        git(dir, "commit", "--quiet", "-m", "a");
        writeFile(join(dir, "a.txt"), "2\n");
      },
    ],
    [
      "staged",
      (dir: string) => {
        writeFile(join(dir, "a.txt"), "1\n");
        git(dir, "add", "a.txt");
      },
    ],
    ["untracked", (dir: string) => writeFile(join(dir, "a.txt"), "1\n")],
  ] as const) {
    test(`a ${kind} file: uncommitted-changes, the hint names --force`, async () => {
      make(join(login, "api"));
      const before = state();
      const result = await json([...REMOVE, "feat--login"]);
      expect(result.code).toBe(1);
      const { error } = result.data;
      expect(error.code).toBe("uncommitted-changes");
      expect(error.hint).toContain("--force");
      expect(error.details).toEqual({
        worktrees: [
          { repo: "api", path: join(login, "api"), files: ["a.txt"] },
        ],
      });
      expect(state()).toEqual(before);
      expect(existsSync(lockFile)).toBe(false);
    });
  }

  test("the message lists each worktree with at most 5 files", async () => {
    for (const n of [1, 2, 3, 4, 5, 6, 7]) {
      writeFile(join(login, "api", `f${n}.txt`), "x\n");
    }
    writeFile(join(login, "web", "w.txt"), "x\n");
    const result = await json([...REMOVE, "feat--login"]);
    const { error } = result.data;
    expect(error.message).toContain(
      `api (${join(login, "api")}): 7 uncommitted files (f1.txt, f2.txt, f3.txt, f4.txt, f5.txt and 2 more)`,
    );
    expect(error.message).toContain(
      `web (${join(login, "web")}): 1 uncommitted file (w.txt)`,
    );
    expect(error.details.worktrees[0].files).toHaveLength(7);
  });

  test("a worktree on another branch is still checked for changes", async () => {
    git(join(login, "api"), "switch", "--quiet", "-c", "other");
    writeFile(join(login, "api", "a.txt"), "1\n");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.data.error.code).toBe("uncommitted-changes");
  });

  for (const force of [false, true]) {
    test(`an extra folder: project-drift${force ? ", also with --force" : ""}`, async () => {
      mkdirSync(join(login, "notes"));
      const before = state();
      const result = await json([
        ...REMOVE,
        "feat--login",
        ...(force ? ["--force"] : []),
      ]);
      expect(result.code).toBe(1);
      const { error } = result.data;
      expect(error.code).toBe("project-drift");
      expect(error.message).toContain("notes");
      expect(error.hint).toContain("Move");
      expect(error.details).toEqual({ path: login, folders: ["notes"] });
      expect(state()).toEqual(before);
    });
  }

  test("drift is checked before uncommitted changes", async () => {
    mkdirSync(join(login, "notes"));
    writeFile(join(login, "api", "a.txt"), "1\n");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.data.error.code).toBe("project-drift");
  });

  test("a held lock: lock-held, nothing changes", async () => {
    writeFile(lockFile, `${process.ppid}\n`);
    const before = state();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("lock-held");
    expect(state()).toEqual(before);
  });
});

/**
 * Makes `createProcesses` give `list()` for the rest of the test; `null` acts
 * as Windows or no `lsof`. Returns how many times `cwds` ran.
 */
function fakeProcesses(
  list: (self: number) => processesAdapter.ProcessCwd[] | null,
): { calls: number } {
  const counter = { calls: 0 };
  const real = processesAdapter.createProcesses;
  spies.push(
    spyOn(processesAdapter, "createProcesses").mockImplementation((options) => {
      const { self } = real(options);
      return {
        self,
        cwds: async () => {
          counter.calls += 1;
          return list(self);
        },
      };
    }),
  );
  return counter;
}

describe("xr project remove: programs running in the worktrees", () => {
  const real = (...parts: string[]) => join(realpathSync(login), ...parts);
  const vite = () => ({
    pid: 4242,
    ppid: 1,
    command: "node",
    cwd: real("web", "app"),
  });
  const codes = (result: { data: { warnings: { code: string }[] } }) =>
    result.data.warnings.map((w) => w.code);

  test("a program in a worktree: removed, a programs-still-running warning lists it", async () => {
    fakeProcesses(() => [vite()]);
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(state()).toEqual(removedState());
    expect(codes(result)).toEqual(["programs-still-running"]);
    const [warning] = result.data.warnings;
    expect(warning.message).toContain("feat--login");
    expect(warning.lines).toEqual([`4242 node  ${join("web", "app")}`]);
    expect(warning.hint).toContain("Stop");
  });

  test("--force: the same warning, the project is removed", async () => {
    const counter = fakeProcesses(() => [vite()]);
    writeFile(join(login, "api", "dirty.txt"), "x\n");
    const result = await json([...REMOVE, "feat--login", "--force"]);
    expect(result.code).toBe(0);
    expect(counter.calls).toBe(1);
    expect(state()).toEqual(removedState());
    expect(codes(result)).toEqual(["programs-still-running"]);
  });

  test("xr cannot tell (Windows, no lsof): removed, no warning", async () => {
    const counter = fakeProcesses(() => null);
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(counter.calls).toBe(1);
    expect(state()).toEqual(removedState());
    expect(result.data.warnings).toEqual([]);
  });

  test("processes at the project root or in a sibling folder do not count", async () => {
    fakeProcesses(() => [
      { pid: 7, ppid: 1, command: "Code", cwd: realpathSync(login) },
      { pid: 8, ppid: 1, command: "node", cwd: `${real("web")}-old` },
    ]);
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([]);
  });

  test("xr and its ancestors in a worktree do not count", async () => {
    fakeProcesses((self) => [
      { pid: 500, ppid: 1, command: "zsh", cwd: real("api") },
      { pid: self, ppid: 500, command: "xr", cwd: real("api") },
    ]);
    const result = await json(
      ["--codebase-path", codebase, ...REMOVE, "feat--login"],
      { cwd: join(login, "api") },
    );
    expect(result.code).toBe(0);
    expect(existsSync(login)).toBe(false);
    expect(result.data.warnings).toEqual([]);
  });

  test("a missing worktree folder is not checked", async () => {
    const cwd = real("api");
    rmSync(join(login, "api"), { recursive: true });
    fakeProcesses(() => [{ pid: 9, ppid: 1, command: "node", cwd }]);
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([]);
  });

  test("a failed check (uncommitted changes): no scan, no warning", async () => {
    const counter = fakeProcesses(() => [vite()]);
    writeFile(join(login, "api", "a.txt"), "1\n");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.data.error.code).toBe("uncommitted-changes");
    expect(counter.calls).toBe(0);
  });

  test("text mode: the warning shows one line for each program", async () => {
    fakeProcesses(() => [vite()]);
    const result = await run([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(`4242 node  ${join("web", "app")}`);
  });

  test.skipIf(process.platform === "win32" || !Bun.which("lsof"))(
    "a real program in a worktree: removed, the warning has its pid",
    async () => {
      const child = spawn("sleep", ["30"], {
        cwd: join(login, "web"),
        stdio: "ignore",
      });
      try {
        const result = await json([...REMOVE, "feat--login"]);
        expect(result.code).toBe(0);
        expect(existsSync(login)).toBe(false);
        expect(result.data.warnings[0].lines).toContain(
          `${child.pid} sleep  web`,
        );
      } finally {
        child.kill();
      }
    },
  );
});

describe("xr project remove: a program writes while git deletes", () => {
  /** Acts like git when a program writes a file during the delete. */
  function racingGit(g: gitAdapter.Git): gitAdapter.Git {
    return {
      ...g,
      async worktreeRemove(dir, path, options) {
        await g.worktreeRemove(dir, path, options);
        writeFile(join(path, "node_modules", ".vite", "x.json"), "{}\n");
        throw new GitError({
          args: ["-C", dir, "worktree", "remove", "--force", path],
          exitCode: 255,
          stderr: `error: failed to delete '${path}': Directory not empty\n`,
        });
      },
    };
  }

  test("Directory not empty: xr deletes the rest and prunes, the remove succeeds", async () => {
    fakeGit(racingGit);
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(state()).toEqual(removedState());
    expect(worktreePaths("web")).toEqual([join(codebase, "web")]);
  });

  test("another git failure still stops the remove", async () => {
    fakeGit((g) =>
      withFault(
        g,
        "worktreeRemove",
        1,
        new GitError({
          args: ["worktree"],
          exitCode: 128,
          stderr: "fatal: locked\n",
        }),
      ),
    );
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.message).toContain("locked");
  });
});

describe("xr project remove: pre-remove", () => {
  test("runs in the project folder with CROSSREPO_HOOK=pre-remove, before the delete", async () => {
    const out = join(iso.root, "hook.txt");
    preRemove([
      `{ basename "$PWD"; echo "$CROSSREPO_HOOK"; echo "$CROSSREPO_PROJECT_REPOS"; echo "--"; echo "$CROSSREPO_CHANGED_REPOS"; ls api; } > "${out}"`,
    ]);
    writeFile(join(login, "api", "keep.txt"), "x\n");
    git(join(login, "api"), "add", "keep.txt");
    git(join(login, "api"), "commit", "--quiet", "-m", "keep");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(readFileSync(out, "utf8").trim().split(/\r?\n/)).toEqual([
      "feat--login",
      "pre-remove",
      "api",
      "web",
      "--",
      "api",
      "web",
      "keep.txt",
    ]);
    expect(result.stderr).toContain("pre-remove: {");
  });

  test("a failing line: hook-failed, the project stays whole", async () => {
    preRemove(["echo before; exit 3", "echo never"]);
    const before = state();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    const { error } = result.data;
    expect(error.code).toBe("hook-failed");
    expect(error.message).toBe(
      "The pre-remove hook `echo before; exit 3` failed with exit code 3.",
    );
    expect(error.hint).toContain("project.pre-remove");
    expect(error.details.hookOutput.lines).toBe("before");
    expect(state()).toEqual(before);
    expect(result.stderr).not.toContain("never");
  });

  test("--force never skips the hook", async () => {
    preRemove(["exit 1"]);
    const result = await json([...REMOVE, "feat--login", "--force"]);
    expect(result.data.error.code).toBe("hook-failed");
    expect(existsSync(login)).toBe(true);
  });

  test("the hook runs after the uncommitted check", async () => {
    const out = join(iso.root, "ran.txt");
    preRemove([`touch "${out}"`]);
    writeFile(join(login, "api", "a.txt"), "1\n");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.data.error.code).toBe("uncommitted-changes");
    expect(existsSync(out)).toBe(false);
  });

  test("no sh with pre-remove set: sh-not-found, nothing changes", async () => {
    preRemove(["true"]);
    const real = hooksAdapter.createHooks;
    spies.push(
      spyOn(hooksAdapter, "createHooks").mockImplementation((options) =>
        real({ ...options, platform: "win32", exists: () => false }),
      ),
    );
    const before = state();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("sh-not-found");
    expect(state()).toEqual(before);
  });

  test("Ctrl-C while the hook runs: the hook stops, nothing changes, exit 130", async () => {
    const marker = join(iso.root, "started");
    preRemove([`touch "${marker}"; sleep 30`]);
    const before = state();
    const started = Date.now();
    const pending = json([...REMOVE, "feat--login"]);
    for (let i = 0; i < 200 && !existsSync(marker); i += 1) await sleep(50);
    interrupts.fire();
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.code).toBe(130);
    expect(result.data.error.code).toBe("interrupted");
    expect(state()).toEqual(before);
    expect(existsSync(lockFile)).toBe(false);
  });

  test("a second Ctrl-C while the hook runs: exits at once, the hook line is a leftover", async () => {
    const marker = join(iso.root, "started");
    const line = `touch "${marker}"; sleep 30`;
    preRemove([line]);
    const pending = json([...REMOVE, "feat--login"]);
    for (let i = 0; i < 200 && !existsSync(marker); i += 1) await sleep(50);
    interrupts.fire();
    interrupts.fire();
    const result = await pending;
    expect(result.code).toBe(130);
    expect(result.data.error.code).toBe("interrupted");
    expect(result.data.error.details.leftovers).toEqual([
      {
        what: "pre-remove hook",
        path: login,
        command: `Undo by hand what \`${line}\` did, if anything.`,
      },
    ]);
    expect(existsSync(login)).toBe(true);
  });

  test("an xr write command started by the hook fails with lock-held", async () => {
    const out = join(iso.root, "inner.json");
    const child = join(import.meta.dir, "..", "..", "helpers", "xr-child.ts");
    preRemove([
      `"${process.execPath}" "${child}" --json --codebase-path "${codebase}" project create other --all > "${out}" || true`,
    ]);
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8")).error.code).toBe("lock-held");
    expect(existsSync(join(projects, "other"))).toBe(false);
  });
});

describe("xr project remove: post-remove", () => {
  test("runs each line in the codebase folder with CROSSREPO_HOOK=post-remove, after the project is gone", async () => {
    const out = join(iso.root, "post.txt");
    hooks(
      {
        "post-remove": [
          `{ basename "$PWD"; echo "$CROSSREPO_HOOK"; echo "$CROSSREPO_PROJECT_PATH"; echo "$CROSSREPO_PROJECT_BRANCH"; echo "$CROSSREPO_PROJECT_REPOS"; echo "$PORT"; if [ -e "$CROSSREPO_PROJECT_PATH" ]; then echo exists; else echo gone; fi; git -C api worktree list | wc -l | tr -d ' '; } > "${out}"`,
          `echo second >> "${out}"`,
        ],
      },
      "  vars:\n    PORT: 5432\n  delete-branch: merged",
    );
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([]);
    expect(readFileSync(out, "utf8").trim().split(/\r?\n/)).toEqual([
      "shop",
      "post-remove",
      login,
      "feat/login",
      "api",
      "web",
      "5432",
      "gone",
      "1",
      "second",
    ]);
    expect(result.stderr).toContain("post-remove: {");
    expect(branches("api")).toEqual(["main"]);
  });

  test("a failing line: exit 0 with a hook-failed warning and its output, the lines after it do not run", async () => {
    const never = join(iso.root, "never.txt");
    hooks({
      "post-remove": ["echo out-1; echo out-2 >&2; exit 4", `touch "${never}"`],
    });
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.ok).toBe(true);
    expect(result.data.warnings).toEqual([
      {
        code: "hook-failed",
        message:
          "The post-remove hook `echo out-1; echo out-2 >&2; exit 4` failed with exit code 4.",
        hint: `The project is removed. Fix the line in \`project.post-remove\`, then run by hand the lines that did not run: \`echo out-1; echo out-2 >&2; exit 4\`, \`touch "${never}"\`.`,
        lines: ["out-1", "out-2"],
      },
    ]);
    expect(existsSync(never)).toBe(false);
    expect(state()).toEqual(removedState());
    expect(existsSync(lockFile)).toBe(false);
  });

  test("a failing line in text mode: the warning, the hint and the output lines on stderr", async () => {
    hooks({ "post-remove": ["echo out-1; exit 1"] });
    const result = await run([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(
      "! The post-remove hook `echo out-1; exit 1` failed with exit code 1.\n  The project is removed. Fix the line in `project.post-remove`, then run by hand the lines that did not run: `echo out-1; exit 1`.\n    out-1\n",
    );
    expect(existsSync(login)).toBe(false);
  });

  test("Ctrl-C while a line runs: the line stops, the rest do not run, a warning, exit 0", async () => {
    const marker = join(iso.root, "started");
    const never = join(iso.root, "never.txt");
    hooks({
      "post-remove": [`touch "${marker}"; sleep 30`, `touch "${never}"`],
    });
    const started = Date.now();
    const pending = json([...REMOVE, "feat--login"]);
    for (let i = 0; i < 200 && !existsSync(marker); i += 1) await sleep(50);
    interrupts.fire();
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.code).toBe(0);
    expect(result.data.ok).toBe(true);
    expect(result.data.warnings).toHaveLength(1);
    expect(result.data.warnings[0].code).toBe("hook-failed");
    expect(result.data.warnings[0].message).toBe(
      `The post-remove hook \`touch "${marker}"; sleep 30\` was stopped by Ctrl-C.`,
    );
    expect(result.data.warnings[0].hint).toBe(
      `The project is removed. Run by hand the lines that did not run, if they are needed: \`touch "${marker}"; sleep 30\`, \`touch "${never}"\`.`,
    );
    expect(existsSync(never)).toBe(false);
    expect(state()).toEqual(removedState());
    expect(existsSync(lockFile)).toBe(false);
  });

  test("Ctrl-C between two lines: the rest do not run, the warning names them, exit 0", async () => {
    hooks({ "post-remove": ["first", "second", "third"] });
    const ran: string[] = [];
    const real = hooksAdapter.createHooks;
    spies.push(
      spyOn(hooksAdapter, "createHooks").mockImplementation((options) => {
        const hooksPort = real(options);
        return {
          ...hooksPort,
          run: async ({ command }) => {
            ran.push(command);
            if (command === "first") interrupts.fire();
            return { ok: true };
          },
        };
      }),
    );
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(ran).toEqual(["first"]);
    expect(result.data.warnings).toEqual([
      {
        code: "hook-failed",
        message:
          "The post-remove hook was stopped by Ctrl-C before `second`, `third` ran.",
        hint: "The project is removed. Run by hand the lines that did not run, if they are needed: `second`, `third`.",
      },
    ]);
    expect(state()).toEqual(removedState());
  });

  test("a failed delete step: post-remove does not run", async () => {
    const marker = join(iso.root, "ran.txt");
    hooks({ "post-remove": [`touch "${marker}"`] });
    fakeGit((g) => withFault(g, "worktreeRemove", 2));
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.details.leftovers.length).toBeGreaterThan(0);
    expect(existsSync(marker)).toBe(false);
  });

  test("a failed pre-remove: nothing is removed, post-remove does not run", async () => {
    const marker = join(iso.root, "ran.txt");
    hooks({ "pre-remove": ["exit 1"], "post-remove": [`touch "${marker}"`] });
    const before = state();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.data.error.code).toBe("hook-failed");
    expect(result.data.error.message).toContain("pre-remove");
    expect(existsSync(marker)).toBe(false);
    expect(state()).toEqual(before);
  });

  test("no sh with only post-remove set: sh-not-found, nothing changes", async () => {
    hooks({ "post-remove": ["true"] });
    const real = hooksAdapter.createHooks;
    spies.push(
      spyOn(hooksAdapter, "createHooks").mockImplementation((options) =>
        real({ ...options, platform: "win32", exists: () => false }),
      ),
    );
    const before = state();
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("sh-not-found");
    expect(state()).toEqual(before);
  });
});

describe("xr project remove: delete phase stops", () => {
  test("a failed worktree remove: stop, the failed step and the rest are leftovers", async () => {
    writeConfig("project:\n  delete-branch: merged\n");
    fakeGit((g) => withFault(g, "worktreeRemove", 2));
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.message).toContain("fault in worktreeRemove");
    const web = join(codebase, "web");
    const api = join(codebase, "api");
    expect(result.data.error.details.leftovers).toEqual([
      {
        what: "worktree of web",
        path: join(login, "web"),
        command: `git -C "${web}" worktree remove --force "${join(login, "web")}"`,
      },
      {
        what: "branch feat/login of api",
        path: api,
        command: `git -C "${api}" branch -D feat/login`,
      },
      {
        what: "branch feat/login of web",
        path: web,
        command: `git -C "${web}" branch -D feat/login`,
      },
      { what: "project folder", path: login, command: `rm -rf "${login}"` },
    ]);
    // The first worktree is gone; the rest stays.
    expect(worktreePaths("api")).toEqual([api]);
    expect(worktreePaths("web")).toEqual([web, join(login, "web")]);
    expect(existsSync(lockFile)).toBe(false);
  });

  test("a failed branch delete: stop with leftovers", async () => {
    writeConfig("project:\n  delete-branch: all\n");
    fakeGit((g) =>
      withFault(
        g,
        "branchDelete",
        1,
        new GitError({
          args: ["branch", "-D", "--", "feat/login"],
          exitCode: 1,
          stderr: "error: something else",
        }),
      ),
    );
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("git-failed");
    expect(
      result.data.error.details.leftovers.map(
        (leftover: { what: string }) => leftover.what,
      ),
    ).toEqual([
      "branch feat/login of api",
      "branch feat/login of web",
      "project folder",
    ]);
    expect(existsSync(login)).toBe(true);
  });

  test("Ctrl-C in the delete phase: the step ends, the rest are leftovers, exit 130", async () => {
    fakeGit((g) => afterCall(g, "worktreeRemove", 1, () => interrupts.fire()));
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(130);
    expect(result.data.error.code).toBe("interrupted");
    const web = join(codebase, "web");
    expect(result.data.error.details.leftovers).toEqual([
      {
        what: "worktree of web",
        path: join(login, "web"),
        command: `git -C "${web}" worktree remove --force "${join(login, "web")}"`,
      },
      { what: "project folder", path: login, command: `rm -rf "${login}"` },
    ]);
    expect(worktreePaths("api")).toEqual([join(codebase, "api")]);
    expect(existsSync(login)).toBe(true);
    expect(existsSync(lockFile)).toBe(false);
  });

  test("a missing worktree folder leftover uses git worktree prune", async () => {
    rmSync(join(login, "api"), { recursive: true });
    fakeGit((g) => withFault(g, "worktreePrune", 1));
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.details.leftovers[0]).toEqual({
      what: "worktree of api",
      path: join(login, "api"),
      command: `git -C "${join(codebase, "api")}" worktree prune`,
    });
  });
});

describe("xr project remove of the current folder", () => {
  for (const sub of ["", "api"]) {
    test(`cwd ${sub ? "in a worktree of" : "is"} the project: xr moves to the codebase first, then a note`, async () => {
      const cwd = join(login, sub);
      // Discovery never looks at a parent folder, so a worktree needs `--codebase-path`.
      const where = sub ? ["--codebase-path", codebase] : [];
      const result = await json([...where, ...REMOVE, "feat--login"], { cwd });
      expect(result.code).toBe(0);
      expect(chdirs).toEqual([codebase]);
      expect(result.data.notes).toEqual([
        `Your shell is in a deleted folder. Run \`cd ${codebase}\`.`,
      ]);
      expect(existsSync(login)).toBe(false);
    });
  }

  test("text mode: the note is the last line", async () => {
    const result = await run([...REMOVE, "feat--login"], { cwd: login });
    expect(result.code).toBe(0);
    expect(result.stdout.trimEnd().split("\n").at(-1)).toBe(
      `Your shell is in a deleted folder. Run \`cd ${codebase}\`.`,
    );
  });

  test("the codebase through a symlink: the project folder still counts as the current folder", async () => {
    const link = join(iso.root, "shop-link");
    symlinkSync(codebase, link, "junction");
    const result = await json(
      ["--codebase-path", link, ...REMOVE, "feat--login"],
      { cwd: login },
    );
    expect(result.code).toBe(0);
    expect(chdirs).toEqual([link]);
    expect(result.data.notes).toEqual([
      `Your shell is in a deleted folder. Run \`cd ${link}\`.`,
    ]);
    expect(existsSync(login)).toBe(false);
  });

  test("a refused remove never moves", async () => {
    mkdirSync(join(login, "notes"));
    const result = await json([...REMOVE, "feat--login"], { cwd: login });
    expect(result.data.error.code).toBe("project-drift");
    expect(chdirs).toEqual([]);
  });
});

describe("xr project remove with no project", () => {
  beforeEach(async () => {
    const made = await run(["project", "create", "fix/bug", "api"]);
    if (made.code !== 0) throw new Error(made.stderr);
  });

  test("in a terminal: picks from the folder names with the branches as hints, then removes", async () => {
    const requests = fakePick(spies, "fix--bug");
    const questions = fakeConfirm(spies, false);
    const result = await run(REMOVE, { tty: true });
    expect(result.code).toBe(0);
    expect(questions).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      argument: "project",
      choices: ["feat--login", "fix--bug"],
      hints: { "feat--login": "feat/login", "fix--bug": "fix/bug" },
    });
    expect(existsSync(join(projects, "fix--bug"))).toBe(false);
    expect(existsSync(login)).toBe(true);
  });

  test("the picker runs before the lock", async () => {
    const lockAtPick: boolean[] = [];
    spies.push(
      spyOn(promptAdapter, "createPrompt").mockImplementation(() => ({
        pick: () => {
          lockAtPick.push(existsSync(lockFile));
          return Promise.resolve("fix--bug");
        },
      })),
    );
    const result = await run(REMOVE, { tty: true });
    expect(result.code).toBe(0);
    expect(lockAtPick).toEqual([false]);
  });

  test("Escape in the picker: interrupted, exit 130, nothing changes", async () => {
    fakeKeys(spies, [ESCAPE]);
    const before = state();
    const result = await run(REMOVE, { tty: true });
    expect(result.code).toBe(130);
    expect(state()).toEqual(before);
  });

  for (const [mode, argv, tty] of [
    ["no TTY", ["--json", ...REMOVE], false],
    ["--no-interactive", ["--no-interactive", "--json", ...REMOVE], true],
  ] as const) {
    test(`${mode}: missing-argument with the project names, exit 2`, async () => {
      const before = state();
      const result = await run([...argv], { tty });
      expect(result.code).toBe(2);
      const { error } = JSON.parse(result.stdout);
      expect(error.code).toBe("missing-argument");
      expect(error.details).toEqual({
        argument: "project",
        choices: ["feat--login", "fix--bug"],
      });
      expect(state()).toEqual(before);
    });
  }

  test("a broken record is a warning; the choices are the valid projects", async () => {
    writeFile(join(projects, "broken", ".crossrepo", "project.yaml"), "x: [\n");
    const result = await run(["--json", ...REMOVE]);
    expect(result.code).toBe(2);
    const data = JSON.parse(result.stdout);
    expect(data.error.code).toBe("missing-argument");
    expect(data.error.details.choices).toEqual(["feat--login", "fix--bug"]);
    expect(data.warnings.map((w: { code: string }) => w.code)).toEqual([
      "invalid-project-record",
    ]);
  });

  for (const [mode, argv, tty] of [
    ["--json", ["--json", ...REMOVE], false],
    ["--no-interactive", ["--no-interactive", "--json", ...REMOVE], true],
  ] as const) {
    test(`in a project folder, ${mode}: removes the current project with no question`, async () => {
      const questions = fakeConfirm(spies, false);
      const requests = fakePick(spies, "fix--bug");
      const result = await run([...argv], { cwd: login, tty });
      expect(result.code).toBe(0);
      const data = JSON.parse(result.stdout);
      expect(data.project).toBe(login);
      expect(data.branch).toBe("feat/login");
      expect(data.notes).toEqual([
        `Your shell is in a deleted folder. Run \`cd ${codebase}\`.`,
      ]);
      expect(questions).toEqual([]);
      expect(requests).toHaveLength(0);
      expect(chdirs).toEqual([codebase]);
      expect(existsSync(login)).toBe(false);
      expect(existsSync(join(projects, "fix--bug"))).toBe(true);
    });
  }

  test("in a project folder, in a terminal: Yes removes the current project, no picker", async () => {
    const questions = fakeConfirm(spies, true);
    const requests = fakePick(spies, "fix--bug");
    const result = await run(REMOVE, { cwd: login, tty: true });
    expect(result.code).toBe(0);
    expect(questions).toEqual(["Remove the project feat--login?"]);
    expect(requests).toHaveLength(0);
    expect(existsSync(login)).toBe(false);
    expect(existsSync(join(projects, "fix--bug"))).toBe(true);
  });

  test("in a project folder, in a terminal: No is interrupted, exit 130, nothing changes", async () => {
    const questions = fakeConfirm(spies, false);
    const before = state();
    const result = await run(REMOVE, { cwd: login, tty: true });
    expect(result.code).toBe(130);
    expect(result.stderr).toContain("The project feat--login was not removed.");
    expect(questions).toEqual(["Remove the project feat--login?"]);
    expect(state()).toEqual(before);
    expect(existsSync(lockFile)).toBe(false);
    expect(chdirs).toEqual([]);
  });

  test("in a project folder, in a terminal: Escape is interrupted, exit 130, nothing changes", async () => {
    fakeKeys(spies, [ESCAPE]);
    const before = state();
    const result = await run(REMOVE, { cwd: login, tty: true });
    expect(result.code).toBe(130);
    expect(result.stderr).toContain("Stopped by Ctrl-C.");
    expect(state()).toEqual(before);
    expect(existsSync(lockFile)).toBe(false);
  });

  for (const [name, removed] of [
    ["fix/bug", "fix--bug"],
    ["feat--login", "feat--login"],
  ] as const) {
    test(`in a project folder, in a terminal, named ${name}: no question, removes it`, async () => {
      const questions = fakeConfirm(spies, false);
      const result = await run([...REMOVE, name], { cwd: login, tty: true });
      expect(result.code).toBe(0);
      expect(questions).toEqual([]);
      expect(existsSync(join(projects, removed))).toBe(false);
    });
  }

  test("in a project folder: the question runs before the lock", async () => {
    const lockAtQuestion: boolean[] = [];
    spies.push(
      spyOn(promptAdapter, "createConfirm").mockImplementation(() => ({
        confirm: () => {
          lockAtQuestion.push(existsSync(lockFile));
          return Promise.resolve(true);
        },
      })),
    );
    const result = await run(REMOVE, { cwd: login, tty: true });
    expect(result.code).toBe(0);
    expect(lockAtQuestion).toEqual([false]);
  });

  test("in a project folder whose record has no branch: invalid-project-record, nothing changes", async () => {
    const record = join(login, ".crossrepo", "project.yaml");
    writeFile(record, `codebase: ${codebase}\nrepos:\n  - api\n  - web\n`);
    const before = state();
    const result = await json(REMOVE, { cwd: login });
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("invalid-project-record");
    expect(result.data.error.message).toContain(record);
    expect(state()).toEqual(before);
    expect(existsSync(lockFile)).toBe(false);
  });

  test("in a terminal, in a project folder whose record has no branch: invalid-project-record before the question", async () => {
    const questions = fakeConfirm(spies, true);
    const record = join(login, ".crossrepo", "project.yaml");
    writeFile(record, `codebase: ${codebase}\nrepos:\n  - api\n  - web\n`);
    const before = state();
    const result = await run(REMOVE, { cwd: login, tty: true });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `The project record ${record} is not valid: it has no \`branch\`.`,
    );
    expect(questions).toEqual([]);
    expect(state()).toEqual(before);
    expect(existsSync(lockFile)).toBe(false);
  });

  test("in a project folder, by name: removes the other project", async () => {
    const result = await json([...REMOVE, "fix/bug"], { cwd: login });
    expect(result.code).toBe(0);
    expect(existsSync(join(projects, "fix--bug"))).toBe(false);
    expect(chdirs).toEqual([]);
  });
});

describe("xr project remove with a reserved var name", () => {
  test("fails with reserved-var-name before the picker: no lock, no change", async () => {
    const requests = fakePick(spies, "feat--login");
    writeConfig("project:\n  vars:\n    crossrepo_x: 1\n");
    const before = state();
    const result = await json(REMOVE, { tty: true });
    expect(result.code).toBe(1);
    expect(result.data.error).toEqual({
      code: "reserved-var-name",
      message: `Reserved var names in \`project.vars\`: \`crossrepo_x\` (${configFile}).`,
      hint: "xr codebase doctor",
    });
    expect(requests).toHaveLength(0);
    expect(state()).toEqual(before);
    expect(existsSync(lockFile)).toBe(false);
  });

  test("in the project folder: still fails first", async () => {
    writeConfig("project:\n  vars:\n    CROSSREPO_X: 1\n");
    const before = state();
    const result = await json(REMOVE, { cwd: login });
    expect(result.data.error.code).toBe("reserved-var-name");
    expect(state()).toEqual(before);
  });
});

describe("xr project remove with a saved profile", () => {
  const out = () => join(iso.root, "post.txt");
  const saveProfile = (name: string) =>
    appendFileSync(
      join(login, ".crossrepo", "project.yaml"),
      `profile: ${name}\n`,
    );

  test("runs the post-remove of the profile with the profile vars", async () => {
    writeConfig(
      [
        "project:",
        "  post-remove:",
        `    - echo normal >> "${out()}"`,
        "  vars:",
        "    A: 1",
        "    B: 1",
        "profiles:",
        "  p:",
        "    post-remove:",
        `      - echo "z $A $B" >> "${out()}"`,
        "    vars:",
        "      B: 2",
        "",
      ].join("\n"),
    );
    saveProfile("p");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([]);
    expect(readFileSync(out(), "utf8").trim()).toBe("z 1 2");
  });

  test("a reserved name in the saved profile: reserved-var-name, nothing removed", async () => {
    writeConfig("profiles:\n  p:\n    vars:\n      CROSSREPO_X: 1\n");
    saveProfile("p");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("reserved-var-name");
    expect(existsSync(login)).toBe(true);
  });

  test("a reserved name in a profile the project does not use: the remove runs", async () => {
    writeConfig("profiles:\n  q:\n    vars:\n      CROSSREPO_X: 1\n");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(existsSync(login)).toBe(false);
  });

  test("a profile the config no longer has: a profile-not-found warning, the normal hooks run", async () => {
    writeConfig(
      [
        "project:",
        "  post-remove:",
        `    - echo normal >> "${out()}"`,
        "profiles:",
        "  q: {}",
        "",
      ].join("\n"),
    );
    saveProfile("p");
    const result = await json([...REMOVE, "feat--login"]);
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([
      {
        code: "profile-not-found",
        message: "The config has no profile named `p`. Profiles: `q`.",
        hint: "The remove uses the hooks, vars and `delete-branch` of `project`.",
      },
    ]);
    expect(readFileSync(out(), "utf8").trim()).toBe("normal");
    expect(existsSync(login)).toBe(false);
  });
});
