import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as hooksAdapter from "../../../../src/adapters/hooks/index.ts";
import * as promptAdapter from "../../../../src/adapters/prompt/index.ts";
import { afterCall, withFault } from "../../../helpers/faults.ts";
import { git } from "../../../helpers/git.ts";
import { writeFile } from "../../../helpers/isolate.ts";
import {
  outsideSections,
  useProjectRepoEnv,
} from "../../../helpers/project-repo.ts";
import { fakeKeys, fakePickMany } from "../../../helpers/prompt.ts";

const t = useProjectRepoEnv();
const { env } = t;
const REMOVE = ["project", "repo", "remove"];

// The project has api, web and docs.
beforeEach(async () => {
  const result = await t.run(["project", "repo", "add", "web", "docs"], {
    cwd: env.login,
  });
  if (result.code !== 0) throw new Error(result.stderr);
});

/** Sets `project.delete-branch` in the local config. */
const deleteBranch = (mode: string) =>
  writeFile(
    join(env.codebase, ".crossrepo", "config.local.yaml"),
    `project:\n  delete-branch: ${mode}\n`,
  );

const kept = (repo: string) => ({
  repo,
  status: "ok",
  message: "worktree removed, branch kept",
  branchDeleted: false,
});

describe("xr project repo remove: success", () => {
  test("one repo in the project folder: worktree gone, branch kept, record and AGENTS.md without it", async () => {
    const created = t
      .record()
      .split("\n")
      .find((line) => line.startsWith("created:"));
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(result.data).toEqual({
      ok: true,
      warnings: [],
      project: env.login,
      branch: "feat/login",
      repos: [kept("web")],
    });
    expect(t.worktreePaths("web")).toEqual([join(env.codebase, "web")]);
    expect(t.branches("web")).toEqual(["feat/login", "main"]);
    expect(existsSync(join(env.login, "web"))).toBe(false);
    expect(t.recordRepos()).toEqual(["api", "docs"]);
    expect(t.record()).toContain(created as string);
    expect(t.agents()).not.toContain("Web notes.");
    expect(t.agents()).not.toContain("`web`");
    expect(t.agents()).toContain("Docs notes.");
    expect(existsSync(env.lockFile)).toBe(false);
    expect(env.chdirs).toEqual([]);
  });

  test("the profile of the record stays", async () => {
    writeFile(
      join(env.login, ".crossrepo", "project.yaml"),
      `${t.record()}profile: p\n`,
    );
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(t.record()).toEndWith("profile: p\n");
    expect(t.recordRepos()).toEqual(["api", "docs"]);
  });

  test("several repos in a codebase folder with --project: record order, once each", async () => {
    const result = await t.json([
      ...REMOVE,
      "docs",
      "web",
      "docs",
      "--project",
      "feat/login",
    ]);
    expect(result.code).toBe(0);
    expect(result.data.repos).toEqual([kept("web"), kept("docs")]);
    expect(t.recordRepos()).toEqual(["api"]);
  });

  test("--project wins over the current project folder", async () => {
    expect(
      (await t.run(["project", "create", "fix/bug", "api", "web"])).code,
    ).toBe(0);
    const bug = join(env.projects, "fix--bug");
    const result = await t.json([...REMOVE, "web", "--project", "fix--bug"], {
      cwd: env.login,
    });
    expect(result.code).toBe(0);
    expect(result.data.project).toBe(bug);
    expect(t.recordRepos(bug)).toEqual(["api"]);
    expect(t.recordRepos()).toEqual(["api", "web", "docs"]);
  });

  test("text mode: the steps in delete order, then the Report", async () => {
    deleteBranch("merged");
    const result = await t.run([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    const order = [
      "✓ Remove worktree web",
      "✓ Delete branch web",
      "✓ Write project record",
      "✓ Write AGENTS.md",
    ].map((line) => result.stderr.indexOf(line));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(result.stdout).toBe(
      [
        join(".projects", "feat--login"),
        "",
        "feat/login",
        "",
        "✓ web: worktree removed, branch deleted",
        "",
      ].join("\n"),
    );
  });

  test("AGENTS.md: only the two sections change", async () => {
    writeFile(
      join(env.login, "AGENTS.md"),
      t.agents().replace("Mine.", "Mine.\n\nMy own line."),
    );
    const before = t.agents();
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    const after = t.agents();
    expect(after).not.toBe(before);
    expect(outsideSections(after)).toBe(outsideSections(before));
  });

  test("--force with changes: the worktree goes with its changes", async () => {
    writeFile(join(env.login, "web", "new.txt"), "x\n");
    const result = await t.json([...REMOVE, "web", "--force"], {
      cwd: env.login,
    });
    expect(result.code).toBe(0);
    expect(existsSync(join(env.login, "web"))).toBe(false);
  });

  test("an extra folder elsewhere in the project is not checked", async () => {
    rmSync(join(env.login, "docs"), { recursive: true });
    writeFile(join(env.login, "notes", "a.txt"), "x\n");
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
  });

  test("a missing worktree folder: git worktree prune, the step line says so, the record is updated", async () => {
    rmSync(join(env.login, "web"), { recursive: true });
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(result.data.repos).toEqual([
      {
        repo: "web",
        status: "ok",
        message: "worktree folder missing, git entry pruned",
        branchDeleted: false,
      },
    ]);
    expect(result.stderr).toContain(
      "✓ Remove worktree web (worktree folder missing)",
    );
    expect(t.worktreePaths("web")).toEqual([join(env.codebase, "web")]);
    expect(t.recordRepos()).toEqual(["api", "docs"]);
  });

  test("runs no hook", async () => {
    const out = join(env.iso.root, "hook.txt");
    writeFile(
      env.configFile,
      `${t.configText()}project:\n  pre-remove:\n    - ${JSON.stringify(`touch "${out}"`)}\n`,
    );
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(existsSync(out)).toBe(false);
  });
});

describe("xr project repo remove with project.delete-branch", () => {
  /** Commits a new file in the worktree of `repo`. */
  const commitIn = (repo: string) => {
    const dir = join(env.login, repo);
    writeFile(join(dir, "x.txt"), "x\n");
    git(dir, "add", "x.txt");
    git(dir, "commit", "--quiet", "-m", "x");
  };

  test("merged, a merged branch: deleted", async () => {
    deleteBranch("merged");
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(result.data.repos).toEqual([
      {
        repo: "web",
        status: "ok",
        message: "worktree removed, branch deleted",
        branchDeleted: true,
      },
    ]);
    expect(t.branches("web")).toEqual(["main"]);
  });

  test("merged, an unmerged branch: branches-not-merged, nothing changed", async () => {
    deleteBranch("merged");
    commitIn("web");
    const before = t.state();
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("branches-not-merged");
    expect(result.data.error.details).toEqual({
      branches: [{ repo: "web", branch: "feat/login" }],
    });
    expect(t.state()).toEqual(before);
    expect(t.branches("web")).toEqual(["feat/login", "main"]);
  });

  /** Puts the change of `commitIn("web")` on origin main as a squash merge, with no local fetch. */
  const squashWebToOrigin = () => {
    const work = join(env.iso.root, "squash-web");
    git(env.iso.root, "clone", "--quiet", env.remotes.web as string, work);
    writeFile(join(work, "other.txt"), "other\n");
    git(work, "add", "other.txt");
    git(work, "commit", "--quiet", "-m", "other");
    writeFile(join(work, "x.txt"), "x\n");
    git(work, "add", "x.txt");
    git(work, "commit", "--quiet", "-m", "squash");
    git(work, "push", "--quiet", "origin", "main");
  };

  for (const mode of ["all", "none"]) {
    test(`${mode}: no fetch`, async () => {
      deleteBranch(mode);
      const calls: string[] = [];
      t.fakeGit((g) => ({
        ...g,
        fetchBranch: (dir, branch, options) => {
          calls.push(dir);
          return g.fetchBranch(dir, branch, options);
        },
      }));
      const result = await t.json([...REMOVE, "web"], { cwd: env.login });
      expect(result.code).toBe(0);
      expect(calls).toEqual([]);
    });
  }

  test("merged, the fetch fails and the local ref is stale: branches-not-merged with a git fetch hint, a warning, nothing changed", async () => {
    deleteBranch("merged");
    commitIn("web");
    squashWebToOrigin();
    const dir = join(env.codebase, "web");
    git(dir, "remote", "set-url", "origin", join(env.iso.root, "gone"));
    const before = t.state();
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("branches-not-merged");
    expect(result.data.error.details).toEqual({
      branches: [{ repo: "web", branch: "feat/login" }],
    });
    expect(result.data.error.hint).toContain("git fetch");
    expect(result.data.warnings.map((w: { code: string }) => w.code)).toEqual([
      "merged-check-not-fetched",
    ]);
    expect(t.state()).toEqual(before);
    expect(t.branches("web")).toEqual(["feat/login", "main"]);
  });

  test("merged, a branch squash-merged on origin that the local origin/main does not have yet: fetched, deleted", async () => {
    deleteBranch("merged");
    commitIn("web");
    squashWebToOrigin();
    expect(git(join(env.codebase, "web"), "rev-parse", "origin/main")).not.toBe(
      git(env.remotes.web as string, "rev-parse", "main"),
    );
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([]);
    expect(t.branches("web")).toEqual(["main"]);
  });

  test("merged, the fetch fails: the local ref is used, a merged-check-not-fetched warning, exit 0", async () => {
    deleteBranch("merged");
    const dir = join(env.codebase, "web");
    git(dir, "remote", "set-url", "origin", join(env.iso.root, "gone"));
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([
      {
        code: "merged-check-not-fetched",
        message:
          "Could not fetch main from origin in web, so the merged check used the local origin/main, which can be out of date.",
        hint: `Run \`git -C "${dir}" fetch origin main\` to see the error.`,
      },
    ]);
    expect(t.branches("web")).toEqual(["main"]);
  });

  test("merged, an unmerged branch of a repo that stays does not count", async () => {
    deleteBranch("merged");
    commitIn("api");
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(t.branches("api")).toContain("feat/login");
  });

  test("all, an unpushed branch: deleted, a branch-not-pushed warning, exit 0", async () => {
    deleteBranch("all");
    commitIn("web");
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(result.data.warnings.map((w: { code: string }) => w.code)).toEqual([
      "branch-not-pushed",
    ]);
    expect(t.branches("web")).toEqual(["main"]);
    expect(t.recordRepos()).toEqual(["api", "docs"]);
  });

  test("the saved profile wins over project.delete-branch", async () => {
    writeFile(
      env.configFile,
      `${t.configText()}project:\n  delete-branch: merged\nprofiles:\n  spike:\n    delete-branch: all\n`,
    );
    writeFile(
      join(env.login, ".crossrepo", "project.yaml"),
      `${t.record()}profile: spike\n`,
    );
    commitIn("web");
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(t.branches("web")).toEqual(["main"]);
  });

  test("a profile the config no longer has: a profile-not-found warning, project.delete-branch applies", async () => {
    deleteBranch("all");
    writeFile(
      join(env.login, ".crossrepo", "project.yaml"),
      `${t.record()}profile: gone\n`,
    );
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([
      {
        code: "profile-not-found",
        message: "The config has no profile named `gone`. It has no profiles.",
        hint: "The remove uses the hooks, vars and `delete-branch` of `project`.",
      },
    ]);
    expect(t.branches("web")).toEqual(["main"]);
  });

  test("the old --delete-branch flag: a usage error, exit 2", async () => {
    const before = t.state();
    const result = await t.json([...REMOVE, "web", "--delete-branch"], {
      cwd: env.login,
    });
    expect(result.code).toBe(2);
    expect(result.data.error.code).toBe("usage");
    expect(t.state()).toEqual(before);
  });
});

describe("xr project repo remove: refused, nothing changes", () => {
  test("a repo not in the project: repo-not-found with the list hint", async () => {
    const before = t.state();
    const result = await t.json([...REMOVE, "web", "nope"], { cwd: env.login });
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("repo-not-found");
    expect(result.data.error.hint).toBe(
      "See the repos of the project with `xr project repo list --project feat--login`.",
    );
    expect(t.state()).toEqual(before);
  });

  test("every repo: last-repo with the project remove hint", async () => {
    const before = t.state();
    const result = await t.json([...REMOVE, "api", "web", "docs"], {
      cwd: env.login,
    });
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("last-repo");
    expect(result.data.error.hint).toContain("xr project remove");
    expect(t.state()).toEqual(before);
  });

  test("the last repo of a one-repo project: last-repo", async () => {
    expect((await t.run(["project", "create", "fix/bug", "api"])).code).toBe(0);
    const result = await t.json([...REMOVE, "api", "--project", "fix--bug"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("last-repo");
    expect(existsSync(join(env.projects, "fix--bug", "api"))).toBe(true);
  });

  test("uncommitted changes: uncommitted-changes, the hint names the repos and --force", async () => {
    writeFile(join(env.login, "web", "a.txt"), "1\n");
    const before = t.state();
    const result = await t.json([...REMOVE, "web", "docs"], { cwd: env.login });
    expect(result.code).toBe(1);
    const { error } = result.data;
    expect(error.code).toBe("uncommitted-changes");
    expect(error.hint).toBe(
      "Commit or stash the changes, or run `xr project repo remove web docs --project feat--login --force` to delete them.",
    );
    expect(error.details).toEqual({
      worktrees: [
        { repo: "web", path: join(env.login, "web"), files: ["a.txt"] },
      ],
    });
    expect(t.state()).toEqual(before);
  });

  test("uncommitted changes with project.delete-branch: the hint names only --force", async () => {
    deleteBranch("merged");
    writeFile(join(env.login, "web", "a.txt"), "1\n");
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.data.error.hint).toBe(
      "Commit or stash the changes, or run `xr project repo remove web --project feat--login --force` to delete them.",
    );
  });

  test("changes in a repo that stays do not count", async () => {
    writeFile(join(env.login, "api", "a.txt"), "1\n");
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
  });
});

describe("xr project repo remove: the pickers", () => {
  test("in a terminal: a multi-select of the record repos", async () => {
    const requests = fakePickMany(env.spies, ["docs"]);
    const result = await t.run(REMOVE, { cwd: env.login, tty: true });
    expect(result.code).toBe(0);
    expect(requests[0]).toMatchObject({
      argument: "repos",
      choices: ["api", "web", "docs"],
    });
    expect(t.recordRepos()).toEqual(["api", "web"]);
  });

  test("not interactive: missing-argument with the record repos, exit 2", async () => {
    const before = t.state();
    const result = await t.json(REMOVE, { cwd: env.login });
    expect(result.code).toBe(2);
    expect(result.data.error.details).toEqual({
      argument: "repos",
      choices: ["api", "web", "docs"],
    });
    expect(t.state()).toEqual(before);
  });

  test("in a codebase folder: the project picker, before the lock", async () => {
    const lockAtPick: boolean[] = [];
    env.spies.push(
      spyOn(promptAdapter, "createPrompt").mockImplementation(() => ({
        pick: () => {
          lockAtPick.push(existsSync(env.lockFile));
          return Promise.resolve("feat--login");
        },
      })),
    );
    const result = await t.run([...REMOVE, "web"], { tty: true });
    expect(result.code).toBe(0);
    expect(lockAtPick).toEqual([false]);
    expect(t.recordRepos()).toEqual(["api", "docs"]);
  });

  test("a project gone before the lock is taken: project-not-found, no lock left", async () => {
    env.spies.push(
      spyOn(promptAdapter, "createPrompt").mockImplementation(() => ({
        pick: () => {
          rmSync(join(env.login, ".crossrepo"), { recursive: true });
          return Promise.resolve("feat--login");
        },
      })),
    );
    // The fake picks also with --json, so the error code is in the JSON.
    const result = await t.json([...REMOVE, "web"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("project-not-found");
    expect(result.data.error.message).toBe("The project feat--login is gone.");
    expect(existsSync(env.lockFile)).toBe(false);
  });

  test("in a codebase folder, not interactive: missing-argument for the project", async () => {
    const result = await t.json([...REMOVE, "web"]);
    expect(result.code).toBe(2);
    expect(result.data.error.details).toEqual({
      argument: "project",
      choices: ["feat--login"],
    });
  });

  test("Escape in the repo picker: interrupted, exit 130", async () => {
    fakeKeys(env.spies, ["\x1b"]);
    const before = t.state();
    const result = await t.run(REMOVE, { cwd: env.login, tty: true });
    expect(result.code).toBe(130);
    expect(t.state()).toEqual(before);
  });
});

describe("xr project repo remove: delete phase stops", () => {
  test("a failed 2nd worktree remove: stop, the rest are leftovers with commands", async () => {
    t.fakeGit((g) => withFault(g, "worktreeRemove", 2));
    const result = await t.json([...REMOVE, "web", "docs"], { cwd: env.login });
    expect(result.code).toBe(1);
    const docs = join(env.codebase, "docs");
    const file = join(env.login, ".crossrepo", "project.yaml");
    const agents = join(env.login, "AGENTS.md");
    expect(result.data.error.details.leftovers).toEqual([
      {
        what: "worktree of docs",
        path: join(env.login, "docs"),
        command: `git -C "${docs}" worktree remove --force "${join(env.login, "docs")}"`,
      },
      {
        what: "project record",
        path: file,
        command: `Remove web, docs from \`repos:\` in ${file} by hand.`,
      },
      {
        what: "AGENTS.md",
        path: agents,
        command:
          "Remove the web, docs lines from the `## Codebase` and `## Repos` sections of AGENTS.md by hand.",
      },
    ]);
    expect(t.recordRepos()).toEqual(["api", "web", "docs"]);
    expect(existsSync(env.lockFile)).toBe(false);
  });

  test("Ctrl-C after the 1st worktree remove: the rest are leftovers, exit 130", async () => {
    t.fakeGit((g) =>
      afterCall(g, "worktreeRemove", 1, () => env.interrupts.fire()),
    );
    const result = await t.json([...REMOVE, "web", "docs"], { cwd: env.login });
    expect(result.code).toBe(130);
    expect(result.data.error.code).toBe("interrupted");
    expect(
      result.data.error.details.leftovers.map((l: { what: string }) => l.what),
    ).toEqual(["worktree of docs", "project record", "AGENTS.md"]);
    expect(existsSync(join(env.login, "web"))).toBe(false);
    expect(t.recordRepos()).toEqual(["api", "web", "docs"]);
  });
});

describe("xr project repo remove of the current folder", () => {
  test("cwd in a removed worktree: xr moves to the project folder, then a note", async () => {
    const cwd = join(env.login, "web");
    // Discovery never looks at a parent folder, so a worktree needs `--codebase-path`.
    const result = await t.json(
      ["--codebase-path", env.login, ...REMOVE, "web"],
      { cwd },
    );
    expect(result.code).toBe(0);
    expect(env.chdirs).toEqual([env.login]);
    expect(result.data.notes).toEqual([
      `Your shell is in a deleted folder. Run \`cd ${env.login}\`.`,
    ]);
  });

  test("cwd in a worktree that stays: no move", async () => {
    const result = await t.json(
      ["--codebase-path", env.login, ...REMOVE, "web"],
      { cwd: join(env.login, "api") },
    );
    expect(result.code).toBe(0);
    expect(env.chdirs).toEqual([]);
    expect(result.data.notes).toBeUndefined();
  });
});

describe("xr project repo remove: hooks", () => {
  const lines = (file: string) =>
    readFileSync(file, "utf8").trim().split(/\r?\n/);

  test("pre-repo-remove sees the repos before with the worktree still there, post-repo-remove after", async () => {
    const pre = join(env.iso.root, "pre.txt");
    const post = join(env.iso.root, "post.txt");
    const show = (out: string) =>
      `{ basename "$PWD"; echo "$CROSSREPO_HOOK"; echo "$CROSSREPO_PROJECT_REPOS"; echo "--"; echo "$CROSSREPO_CHANGED_REPOS"; if [ -e web ]; then echo has-web; else echo no-web; fi; } > "${out}"`;
    t.hooks({
      "pre-repo-remove": [show(pre)],
      "post-repo-remove": [show(post)],
    });
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([]);
    expect(lines(pre)).toEqual([
      "feat--login",
      "pre-repo-remove",
      "api",
      "web",
      "docs",
      "--",
      "web",
      "has-web",
    ]);
    expect(lines(post)).toEqual([
      "feat--login",
      "post-repo-remove",
      "api",
      "docs",
      "--",
      "web",
      "no-web",
    ]);
  });

  test("the 8 built-in vars and project.vars, with 2 repos in record order", async () => {
    const pre = join(env.iso.root, "pre.txt");
    const post = join(env.iso.root, "post.txt");
    const show = (out: string) =>
      `for v in "$CROSSREPO_CODEBASE_PATH" "$CROSSREPO_CODEBASE_NAME" "$CROSSREPO_PROJECT_PATH" "$CROSSREPO_PROJECT_NAME" "$CROSSREPO_PROJECT_BRANCH" "$CROSSREPO_HOOK" "$PORT" "$DEBUG" "--" "$CROSSREPO_PROJECT_REPOS" "--" "$CROSSREPO_CHANGED_REPOS"; do printf "%s\\n" "$v"; done > "${out}"`;
    t.hooks(
      { "pre-repo-remove": [show(pre)], "post-repo-remove": [show(post)] },
      "  vars:\n    PORT: 5432\n    DEBUG: true",
    );
    const result = await t.json([...REMOVE, "docs", "web"], {
      cwd: env.login,
    });
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([]);
    const vars = (hook: string) => [
      env.codebase,
      "shop",
      env.login,
      "feat--login",
      "feat/login",
      hook,
      "5432",
      "true",
      "--",
    ];
    expect(lines(pre)).toEqual([
      ...vars("pre-repo-remove"),
      "api",
      "web",
      "docs",
      "--",
      "web",
      "docs",
    ]);
    expect(lines(post)).toEqual([
      ...vars("post-repo-remove"),
      "api",
      "--",
      "web",
      "docs",
    ]);
  });

  test("pre-repo-remove can save an ignored folder before the worktree goes", async () => {
    writeFile(
      join(env.codebase, "web", ".git", "info", "exclude"),
      "ai-docs/\n",
    );
    writeFile(join(env.login, "web", "ai-docs", "notes.md"), "keep\n");
    const saved = join(env.iso.root, "saved");
    t.hooks({
      "pre-repo-remove": [
        `mv "$CROSSREPO_PROJECT_PATH/web/ai-docs" "${saved}"`,
      ],
    });
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(readFileSync(join(saved, "notes.md"), "utf8")).toBe("keep\n");
    expect(existsSync(join(env.login, "web"))).toBe(false);
  });

  test("a failing pre-repo-remove: hook-failed, nothing changes, also with --force", async () => {
    t.hooks({ "pre-repo-remove": ["exit 3"] });
    const before = t.state();
    for (const extra of [[], ["--force"]]) {
      const result = await t.json([...REMOVE, "web", ...extra], {
        cwd: env.login,
      });
      expect(result.code).toBe(1);
      expect(result.data.error.code).toBe("hook-failed");
      expect(result.data.error.message).toContain("pre-repo-remove");
      expect(t.state()).toEqual(before);
    }
  });

  test("the uncommitted check runs before pre-repo-remove", async () => {
    const marker = join(env.iso.root, "ran.txt");
    t.hooks({ "pre-repo-remove": [`touch "${marker}"`] });
    writeFile(join(env.login, "web", "a.txt"), "1\n");
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.data.error.code).toBe("uncommitted-changes");
    expect(existsSync(marker)).toBe(false);
  });

  test("a failing post-repo-remove: exit 0 with a hook-failed warning, the repos are removed", async () => {
    const never = join(env.iso.root, "never.txt");
    t.hooks({ "post-repo-remove": ["echo out; exit 4", `touch "${never}"`] });
    const result = await t.json([...REMOVE, "web", "docs"], {
      cwd: env.login,
    });
    expect(result.code).toBe(0);
    expect(result.data.warnings).toEqual([
      {
        code: "hook-failed",
        message:
          "The post-repo-remove hook `echo out; exit 4` failed with exit code 4.",
        hint: `The repos web, docs are removed. Fix the line in \`project.post-repo-remove\`, then run by hand the lines that did not run: \`echo out; exit 4\`, \`touch "${never}"\`.`,
        lines: ["out"],
      },
    ]);
    expect(existsSync(never)).toBe(false);
    expect(t.recordRepos()).toEqual(["api"]);
    expect(existsSync(env.lockFile)).toBe(false);
  });

  test("Ctrl-C between post-repo-remove lines: the rest do not run, a warning, exit 0", async () => {
    t.hooks({ "post-repo-remove": ["first", "second"] });
    const ran: string[] = [];
    const real = hooksAdapter.createHooks;
    env.spies.push(
      spyOn(hooksAdapter, "createHooks").mockImplementation((options) => ({
        ...real(options),
        run: async ({ command }) => {
          ran.push(command);
          if (command === "first") env.interrupts.fire();
          return { ok: true };
        },
      })),
    );
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(ran).toEqual(["first"]);
    expect(result.data.warnings).toEqual([
      {
        code: "hook-failed",
        message:
          "The post-repo-remove hook was stopped by Ctrl-C before `second` ran.",
        hint: "The repo web is removed. Run by hand the lines that did not run, if they are needed: `second`.",
      },
    ]);
    expect(t.recordRepos()).toEqual(["api", "docs"]);
  });

  test("a failed remove step: error, post-repo-remove does not run", async () => {
    const marker = join(env.iso.root, "ran.txt");
    t.hooks({ "post-repo-remove": [`touch "${marker}"`] });
    t.fakeGit((g) => withFault(g, "worktreeRemove", 1));
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(1);
    expect(result.data.error.message).toContain("fault in worktreeRemove");
    expect(existsSync(marker)).toBe(false);
  });

  test("no sh with only post-repo-remove set: sh-not-found, nothing changes", async () => {
    t.hooks({ "post-repo-remove": ["true"] });
    t.noSh();
    const before = t.state();
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.data.error.code).toBe("sh-not-found");
    expect(t.state()).toEqual(before);
  });

  test("hooks of the other commands only: no sh lookup, the remove succeeds", async () => {
    t.hooks({ "pre-repo-add": ["exit 1"], "pre-remove": ["exit 1"] });
    t.noSh();
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.code).toBe(0);
    expect(t.recordRepos()).toEqual(["api", "docs"]);
  });

  test("a reserved var name: reserved-var-name before any change", async () => {
    t.hooks({}, "  vars:\n    CROSSREPO_X: 1");
    const before = t.state();
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.data.error.code).toBe("reserved-var-name");
    expect(t.state()).toEqual(before);
    expect(existsSync(env.lockFile)).toBe(false);
  });

  test("a reserved var name in the saved profile: reserved-var-name before any change", async () => {
    writeFile(
      env.configFile,
      `${t.configText()}profiles:\n  p:\n    vars:\n      CROSSREPO_X: 1\n`,
    );
    writeFile(
      join(env.login, ".crossrepo", "project.yaml"),
      `${t.record()}profile: p\n`,
    );
    const before = t.state();
    const result = await t.json([...REMOVE, "web"], { cwd: env.login });
    expect(result.data.error.code).toBe("reserved-var-name");
    expect(t.state()).toEqual(before);
  });
});
