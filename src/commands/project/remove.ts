import { type CommandUnit, codebaseDir } from "../../domain/ctx.ts";
import {
  hasProfile,
  profileNotFound,
  withProfile,
} from "../../domain/profile.ts";
import type { Block } from "../../domain/report.ts";
import { transaction } from "../../runners/transaction.ts";
import { rejectReservedVars } from "../../services/doctor-checks.ts";
import { removeProject, removeTarget } from "../../services/project-remove.ts";

/** `xr project remove [<project>] [--force] [--delete-branch]`: deletes the worktrees and the project folder (D36, AD-17). */
export const projectRemove: CommandUnit = {
  accepts: ["codebase", "project"],
  async run(base, args, options = {}) {
    const codebase = codebaseDir(base.discovery);
    rejectReservedVars(base.config);
    // Before the transaction, so no lock is held while the user picks or answers.
    const project = await removeTarget(base, codebase, args);
    const { profile } = project;
    let ctx = base;
    if (profile !== undefined && hasProfile(base.config, profile)) {
      rejectReservedVars(base.config, profile);
      ctx = { ...base, config: withProfile(base.config, profile) };
    } else if (profile !== undefined) {
      const { code, message } = profileNotFound(base.config, profile);
      base.out.emit({
        type: "warning",
        warning: {
          code,
          message,
          hint: "The remove uses the hooks and vars of `project`.",
        },
      });
    }
    const { projectDir, branch, repos, movedOut } = await transaction(
      ctx,
      (tx) =>
        removeProject(ctx, tx, codebase, project, {
          force: options.force === true,
          deleteBranch: options.deleteBranch === true,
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
          { path: codebase, homeOnly: true },
          "`.",
        ],
      });
    }
    return { blocks };
  },
};
