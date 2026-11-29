import { type CommandUnit, codebaseDir } from "../../../domain/ctx.ts";
import { hasProfile } from "../../../domain/profile.ts";
import type { Block } from "../../../domain/report.ts";
import { transaction } from "../../../runners/transaction.ts";
import { rejectReservedVars } from "../../../services/doctor-checks.ts";
import {
  removeProjectRepos,
  repoRemoveNames,
} from "../../../services/project-repo-remove.ts";
import { targetProject } from "../../../services/projects.ts";
import { withSavedProfile } from "../../../services/saved-profile.ts";

/** `xr project repo remove [<repo>...] [--project <project>] [--force]`: removes worktrees from a live project, and their branches per `project.delete-branch` (D61). */
export const projectRepoRemove: CommandUnit = {
  accepts: ["codebase", "project"],
  async run(base, args, options = {}) {
    const codebase = codebaseDir(base.discovery);
    rejectReservedVars(base.config);
    // Both pickers run before the transaction, so no lock is held while the user picks.
    const project = await targetProject(
      base,
      codebase,
      options.project as string | undefined,
      {
        message: "Pick the project to remove repos from",
        missing: "Give the project with `--project <project>`.",
        hint: "xr project repo remove <repo>... --project <project>",
      },
    );
    const names = await repoRemoveNames(base, project, args);
    const { profile } = project;
    if (profile !== undefined && hasProfile(base.config, profile)) {
      rejectReservedVars(base.config, profile);
    }
    const ctx = {
      ...base,
      config: withSavedProfile(
        base,
        profile,
        "The remove uses the hooks, vars and `delete-branch` of `project`.",
      ),
    };
    const { projectDir, branch, repos, movedOut } = await transaction(
      ctx,
      (tx) =>
        removeProjectRepos(ctx, tx, codebase, project, names, {
          force: options.force === true,
          deleteBranch: ctx.config.deleteBranch,
        }),
      { lock: "start" },
    );
    const blocks: Block[] = [
      { type: "value", key: "project", value: { path: projectDir } },
      { type: "value", key: "branch", value: branch },
      { type: "repos", items: repos },
    ];
    if (movedOut) {
      blocks.push({
        type: "note",
        tone: "warn",
        text: [
          "Your shell is in a deleted folder. Run `cd ",
          { path: projectDir, homeOnly: true },
          "`.",
        ],
      });
    }
    return { blocks };
  },
};
