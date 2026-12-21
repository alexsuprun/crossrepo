---
title: xr project remove
description: Remove the worktrees and the folder of a project between the pre-remove and post-remove hooks, keep or delete the branches as project.delete-branch says, and never lose uncommitted work by mistake.
---

`xr project remove` deletes a project when its work is done. It removes the git worktree of each repo and then the project folder. Before that, it checks that no uncommitted work would be lost and that no program runs in a worktree, and runs your `pre-remove` hook. After the project is gone, it runs your `post-remove` hook. It keeps the branches, unless the config key [`project.delete-branch`](#delete-the-branches) says to delete them.

```sh
xr project remove <project>
xr project remove <project> --force
xr project remove
```

It works in a codebase folder or in a project folder, or with `--codebase-path <path>`. In any other folder it fails with `not-a-codebase`. `xr` does not look at parent folders, so in a folder inside the project folder, for example a worktree, you must give `--codebase-path <codebase>`.

## Arguments and options

| Argument or option | What it does |
| --- | --- |
| `<project>` | The project to remove: its folder name, such as `feat--login`, or its branch, such as `feat/login`. The folder name is tried first. In a project folder, the default is the current project. |
| `--force` | Remove the worktrees even when they have uncommitted changes. It skips only this check. It never skips the drift check, the merged check or the `pre-remove` hook. |

No option deletes the branches. Set `project.delete-branch` in the config instead, as below. The option that did this in older versions is gone, and passing it now fails with a usage error and exit code 2.

A project record that is not valid is a warning `invalid-project-record`, and that project is skipped. So the remove of another project goes on, and a project whose own record is not valid is not found (`project-not-found`).

## Delete the branches

The config key `project.delete-branch` decides what happens to the branch of the project in each repo:

| Value | What happens |
| --- | --- |
| `none` | The default. The branches stay. |
| `merged` | The remove first fetches the default branch from `origin`, then checks that each branch is merged into `origin/<default branch>` of its repo. When one is not, the remove stops with `branches-not-merged` and changes nothing. Else, after each worktree is removed, its branch is deleted with `git branch -D`. |
| `all` | After each worktree is removed, its branch is deleted with `git branch -D`, also when it is not merged. A branch with commits on no remote gets the warning `branch-not-pushed`, with the command to restore it. |

```yaml
project:
  delete-branch: merged
```

Set it at any config level: in your user config, in the codebase config, or in `.crossrepo/config.local.yaml`. To change it for one run only, set it in `.crossrepo/config.local.yaml`, run the command, then remove that setting again. A profile can set it too, and the saved profile of the project wins over `project.delete-branch`. See [Config](../../guides/config/).

A branch is merged when one of these is true:

- The branch is an ancestor of `origin/<default branch>`, so a normal merge or a fast-forward brought it in. A branch with no own commits counts too.
- The net change of the branch is already on `origin/<default branch>`, as after a squash merge. `xr` makes a commit with the files of the branch on top of the commit where the branch started (`git commit-tree`), and `git cherry` finds the same change on `origin/<default branch>`. A branch whose files are the same as where it started counts too.

Before the check, `xr` fetches only the default branch from `origin` (`git fetch origin <default branch>`) in each repo whose project branch still exists, so a merge on the server counts. With `all` or `none`, `xr` does not fetch. When the fetch fails, for example with no network or no `origin`, the remove does not fail: the check uses the local `origin/<default branch>` as it is, and the warning `merged-check-not-fetched` says that this ref can be out of date. The default branch comes from `default-branch` of the repo in the config, else from `origin/HEAD`, else the remove fails with `no-default-branch`. A squash merge is not found when its change was edited during the merge, for example to fix a conflict. It is also not found when `origin/<default branch>` changed lines next to the change of the branch before the squash, because `git cherry` compares patches with their context lines. Then set `delete-branch: all` in `.crossrepo/config.local.yaml`, run the command again, then remove that setting.

## With no project

The command finds the project in this order:

1. `<project>`, when you give it.
2. Else, in a project folder, the current project, from its own record. Only the current folder counts: `xr` does not look at parent folders. A record that is not valid fails with `invalid-project-record`, and nothing changes.
3. Else, in a codebase folder, the project you pick, as below.

A named or picked project gets no question. In a terminal, the current project with no `<project>` needs a yes first. `xr` asks `Remove the project feat--login?`, and the default answer is No. No stops the command with `interrupted`, the message `The project feat--login was not removed.` and exit code 130. Ctrl-C or Escape stops it with `interrupted` and exit code 130 too. Nothing changes, and the question comes before the lock is taken. With `--json` or `--no-interactive`, or when stdin or stdout is not a terminal, there is no question: the current project is removed. After that, your shell is in a deleted folder, and the output ends with a note to `cd` to the codebase.

### Pick a project

In a codebase folder with no `<project>`, a picker "Pick the project to remove" opens in a terminal. It lists the project folder names of the codebase, in name order, with the branch of each one next to it. Pick one with the arrow keys and Enter. Ctrl-C or Escape in the picker stops the command with `interrupted` (exit code 130), and nothing changes. The picker opens before the lock is taken.

The picker opens only when stdin and stdout are a terminal, and neither `--json` nor `--no-interactive` is given. Otherwise the command fails with `missing-argument` and the message lists the projects. With `--json`, `error.details` is `{ "argument": "project", "choices": ["feat--login", "fix--bug"] }`. With no project in the codebase, the command fails with `missing-argument` and the message `There is no project in this codebase.` in every mode.

## Checks first

The command takes the codebase lock, `.crossrepo/xr.lock`, then runs these checks in this order. None of them changes the project: only the merged check updates `origin/<default branch>` with a fetch. When a check fails, the project stays whole.

1. **Drift.** Each folder in the project folder must be a repo of the project record, or `.crossrepo`. Another folder, such as `notes/`, fails with `project-drift`, also with `--force`. Move that folder out of the project folder, then run the command again. Files, such as `AGENTS.md` or your own notes, are not drift. Folders whose name starts with `.`, such as `.idea`, `.vscode` or `.venv`, are not drift either: they are deleted with the project folder.
2. **Uncommitted changes.** In each worktree folder that exists, `git status` looks for changed, staged and untracked files that git does not ignore. Any such file fails with `uncommitted-changes`. The message lists each worktree with changes and at most 5 of its files. Commits that are not pushed, stashes and ignored files do not count. `--force` skips this check.
3. **Merged branches.** Only with `project.delete-branch: merged`. In each repo whose branch still exists, `xr` fetches the default branch from `origin`; a failed fetch is the warning `merged-check-not-fetched`, and the check uses the local ref. Each branch that still exists must be merged into `origin/<default branch>`, as in [Delete the branches](#delete-the-branches). Else the command fails with `branches-not-merged`, also with `--force`. A repo with no default branch fails with `no-default-branch`.
4. **sh.** When `pre-remove` or `post-remove` is set, `sh` must be found, else `sh-not-found`.
5. **pre-remove.** The `pre-remove` hook runs. A failed line stops the command with `hook-failed`, and the project stays whole.

A worktree folder that is missing, for example one you deleted by hand, is not a failure. A worktree that is on another branch than the project record is not a failure either, and the uncommitted check still runs on it.

Ctrl-C during the checks, also while the hook runs, stops the hook and every process it started, changes nothing, and exits with code 130.

## pre-remove

`project.pre-remove` in the config is a list of shell lines. It works the same as [post-create](../project-create/#post-create): each line runs with its own `sh -c`, in order, in the project folder, with stdin closed, with one step line `pre-remove: <command>` each. It stops at the first line that fails, and a line may run for 10 minutes. Its output goes to stderr, also with `--json`.

```yaml
project:
  pre-remove:
    - docker compose down
```

Each line gets the same variables as `post-create`, with `CROSSREPO_HOOK` set to `pre-remove`. An `xr` command that changes files, started from the hook, fails with `lock-held`, because this command holds the lock.

## Saved profile

When the project record has `profile: <name>`, from [`xr project create --profile`](../project-create/#arguments-and-options), the remove puts `profiles.<name>` on top of `project`, the same way: the profile `vars` merge over `project.vars`, and a hook list or a `delete-branch` that the profile sets replaces the `project` value. It uses the profile as the config has it now. When the config has no such profile any more, stderr gets the warning `profile-not-found`, and the remove goes on with the hooks, vars and `delete-branch` of `project`. `xr project remove` has no `--profile` option.

## post-remove

`project.post-remove` in the config is a list of shell lines that clean up after the project is gone. Use it for cleanup that could stop the remove if it ran in `pre-remove`, for example to close the terminal or the cmux workspace that runs `xr`. It runs the same way as `pre-remove`, with one step line `post-remove: <command>` per line, but in the codebase folder, because the project folder is gone.

```yaml
project:
  post-remove:
    - tmux kill-session -t "$CROSSREPO_PROJECT_NAME" 2>/dev/null || true
```

It runs only after every worktree, every branch (when `project.delete-branch` is `merged` or `all`) and the project folder are removed. When a step fails, or `pre-remove` fails, `post-remove` does not run.

Each line gets the same variables, with `CROSSREPO_HOOK` set to `post-remove`. `CROSSREPO_PROJECT_PATH` is the project folder that was just removed.

A failed line does not fail the command, because the project is gone and nothing can be undone. The lines after it do not run, the command exits with code 0, and stderr gets a warning with the hint and the last 20 lines of the output:

```text
! The post-remove hook `tmux kill-session -t "$CROSSREPO_PROJECT_NAME"` failed with exit code 1.
  The project is removed. Fix the line in `project.post-remove`, then run by hand the lines that did not run: `tmux kill-session -t "$CROSSREPO_PROJECT_NAME"`.
    can't find session: feat--login
```

With `--json`, the same warning is in `warnings`. See [Warning codes](#errors). Ctrl-C during `post-remove` works the same way: the running line stops, the lines after it do not run, and the command prints the `hook-failed` warning and exits with code 0. Its message is "The post-remove hook `<line>` was stopped by Ctrl-C.", and its hint is "The project is removed. Run by hand the lines that did not run, if they are needed:" with the same list of lines. A second Ctrl-C stops `xr` at once.

## Steps

When every check passes, the delete phase runs these steps in this order:

1. **Remove worktree `<repo>`**, one step per repo, in record order: `git worktree remove --force`. This is safe, because the check phase found no uncommitted changes, or you gave `--force`. A program that runs in the worktree, such as a dev server, can write a file while git deletes the folder. Then git fails with `Directory not empty`, and `xr` deletes the rest of the folder and runs `git worktree prune`. When the worktree folder is missing, the step runs `git worktree prune` in that repo instead, and its step line says `(worktree folder missing)`.
2. **Delete branch `<repo>`**, one step per repo, only when `project.delete-branch` is `merged` or `all`: `git branch -D <branch>` in the codebase repo. `-D` is safe here, because with `merged` the check phase found each branch merged. `git branch -d` would compare with the main checkout, not with `origin/<default branch>`, and it refuses squash-merged branches. With `merged`, a branch that changed after the check, for example because `pre-remove` committed to it, is not deleted: the step fails with `branches-not-merged`, and the branch is a leftover. With `all`, a branch with commits on no remote gets the warning `branch-not-pushed`, and the remove goes on. When the repo has no local branch of that name any more, nothing is deleted. A remote branch is never deleted.
3. **Remove project folder**: deletes the project folder with the record and `AGENTS.md`, last.

With `project.delete-branch: none`, no branch is deleted. These steps have no undo. When a step fails, the command stops, and `error.details.leftovers` lists the step that failed and every step that did not run, each with the command to finish it by hand. When you press Ctrl-C during these steps, the running step ends first, then the command stops, lists the leftovers the same way, and exits with code 130. Undo never runs a hook, so `post-remove` does not run then.

### Remove the current folder

When `xr` runs in the project folder, or in a folder inside it, `xr` moves its own current folder to the codebase before the delete phase, so the delete also works on Windows. In a folder inside the project folder, such as a worktree, run the command with `--codebase-path <codebase>`. Your shell stays in the deleted folder, so the output ends with the note ``Your shell is in a deleted folder. Run `cd <codebase>`.`` In text, the codebase path is relative to `~` when it is in your home folder, else absolute. In JSON it is absolute.

## Output

stderr gets one line for each step, the hook output, and the warnings. stdout gets the project path (relative to the codebase or `~`), the branch, and one line per repo:

```text
.projects/feat--login

feat/login

✓ api: worktree removed, branch deleted
✓ web: worktree removed, branch deleted
```

The message of each repo is one of:

- `worktree removed, branch kept`
- `worktree removed, branch deleted`
- `worktree removed, branch already gone`
- `worktree folder missing, git entry pruned`, with `, branch deleted` or `, branch already gone` added when `project.delete-branch` is `merged` or `all`

## JSON

With `--json`, stdout is one JSON object. `project` is the absolute path. Each repo has `branchDeleted`, which is `true` only when the branch was deleted. `notes` is there only when `xr` ran in the removed folder.

```json
{
  "ok": true,
  "warnings": [
    {
      "code": "branch-not-pushed",
      "message": "The branch feat/login of /home/me/shop/web had commits on no remote. It was deleted; its last commit was 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b.",
      "hint": "To restore it, run `git -C \"/home/me/shop/web\" branch feat/login 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b`."
    }
  ],
  "project": "/home/me/shop/.projects/feat--login",
  "branch": "feat/login",
  "repos": [
    { "repo": "api", "status": "ok", "message": "worktree removed, branch deleted", "branchDeleted": true },
    { "repo": "web", "status": "ok", "message": "worktree removed, branch deleted", "branchDeleted": true }
  ]
}
```

## Errors

| Code | When |
| --- | --- |
| `missing-argument` | No `<project>` in a codebase folder, and no picker can open, or the codebase has no project. `error.details` is `{ "argument": "project", "choices": [<name>] }`. The exit code is 2. |
| `not-a-codebase` | The folder is not a codebase or a project folder. |
| `reserved-var-name` | A `project.vars` name, or a name in the `vars` of the profile saved in the project record, starts with `CROSSREPO_`, in any case. The message names each such name and the config file that sets it. The hint is `xr codebase doctor`. The `project.vars` check comes first, before the picker; the profile check comes after the picker. Both run before the lock: no change. |
| `project-not-found` | No project of this codebase has that folder name or branch. `error.details.project` is the name. The hint is `xr project list`. It also comes when the project record is gone by the time the lock is taken, for example when another program deleted it while you picked. Nothing changes. |
| `project-drift` | A folder in the project folder is not a repo of the project. `error.details` is `{ "path", "folders" }`. Also with `--force`. Nothing changes. |
| `uncommitted-changes` | A worktree has changed, staged or untracked files. `error.details.worktrees` lists each worktree as `{ "repo", "path", "files" }`. The hint names `--force`. Nothing changes. |
| `branches-not-merged` | `project.delete-branch` is `merged`, and a branch is not merged into `origin/<default branch>` of its repo. The message lists each repo and branch with the ref it was checked against, such as `api: feat/login (not in origin/main)`. `error.details.branches` lists them as `{ "repo", "branch" }`. The check ran after a fetch of the default branch, so the hint says to merge the branch, or to set `project.delete-branch: all` in `.crossrepo/config.local.yaml`, run the command again, then remove that setting. When the saved profile of the project sets `delete-branch`, the hint names `profiles.<name>.delete-branch` instead. When the fetch failed in a listed repo, the hint also says to make `git fetch` work there. Also with `--force`. Nothing changes, and `pre-remove` does not run. It also comes in the delete phase when a branch changed after the check, for example because `pre-remove` committed to it: then that branch stays, and `error.details.leftovers` lists what is left. |
| `no-default-branch` | `project.delete-branch` is `merged`, and a repo has no `default-branch` in the config and no `origin/HEAD`. Nothing changes. |
| `invalid-config` | A config value is not valid, for example `delete-branch: yes`. The message names the file and the key. |
| `sh-not-found` | `pre-remove` or `post-remove` is set, and Windows has no Git for Windows `sh.exe`. Nothing changes. |
| `hook-failed` | A `pre-remove` line failed or timed out. The hint names `project.pre-remove`. `error.details` has `command`, `exitCode`, `timedOut` and `hookOutput.lines`. The project stays whole. |
| `git-failed` | A git command failed. In the delete phase, `error.details.leftovers` lists what is left. |
| `git-too-old` | git is older than 2.27. |
| `lock-held` | Another `xr` command holds the lock of this codebase. Nothing changes. |
| `interrupted` | You pressed Ctrl-C, or Ctrl-C or Escape in the picker or the yes/no question, or you answered No to the question for the current project. In the check phase nothing changes. In the delete phase, `error.details.leftovers` lists what is left. The exit code is 130. |

Warning codes, in `warnings`:

| Code | When |
| --- | --- |
| `branch-not-pushed` | `project.delete-branch` is `all`, and a deleted branch had commits on no remote. The message gives its last commit, and the hint has the `git -C "<repo>" branch <branch> <commit>` command to restore it. The exit code stays 0. |
| `merged-check-not-fetched` | `project.delete-branch` is `merged`, and `xr` could not fetch the default branch from `origin` in a repo, for example with no network or no `origin`. The merged check used the local `origin/<default branch>`, which can be out of date. One warning per repo. The hint has the `git -C "<repo>" fetch origin <default branch>` command that shows the git error. The exit code stays 0 when every branch is merged. |
| `programs-still-running` | Programs, such as a dev server, a shell or an editor, had their current folder in a worktree folder. They still run, but their folder is gone. `lines` has one line for each program: the PID, the command and the folder in the project. `xr` sees only the programs of your own user, and only with `lsof` (not on Windows). `xr` itself and the programs that started it do not count, and neither do programs whose folder is the project folder. Stop or restart them. The exit code stays 0. |
| `invalid-project-record` | A project record is not valid. That project is skipped. With no `<project>` in a project folder whose own record is not valid, it is an error instead, and nothing changes. |
| `profile-not-found` | The project record names a profile that the config does not have. The message lists the profiles of the config. The remove uses the hooks, vars and `delete-branch` of `project`. |
| `hook-failed` | A `post-remove` line failed, timed out, or was stopped by Ctrl-C. The project is removed. The hint names the failed or stopped line and every line after it. `lines` has the last 20 lines of the output, when the line printed any. When Ctrl-C comes between two lines, the message names the lines that did not run. The exit code stays 0. |

See [Output and errors](../../output/) for the exit codes.
