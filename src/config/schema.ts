import { z } from "zod";

const text = z.string().nullish();
const list = z.array(z.string()).nullish();
/** A `project.vars` value: numbers and booleans become text. */
const varValue = z
  .union([z.string(), z.number(), z.boolean()])
  .transform(String)
  .nullish();

const repoShape = {
  remote: text,
  "default-branch": text,
  description: text,
  always: z.boolean().nullish(),
};
const projectShape = {
  "pre-create": list,
  "post-create": list,
  "pre-remove": list,
  "post-remove": list,
  "pre-repo-add": list,
  "post-repo-add": list,
  "pre-repo-remove": list,
  "post-repo-remove": list,
  vars: z.record(z.string(), varValue).nullish(),
  "delete-branch": z.enum(["none", "merged", "all"]).nullish(),
};
const rootShape = { name: text, "projects-dir": z.string().min(1).nullish() };

/** One config file. Unknown keys are dropped. `null` means the key is not set. */
export const fileSchema = z.object({
  ...rootShape,
  repos: z.record(z.string(), z.object(repoShape).nullish()).nullish(),
  project: z.object(projectShape).nullish(),
  // A profile with no keys is still a profile, so `--profile <name>` finds it.
  profiles: z
    .record(
      z.string(),
      z
        .object(projectShape)
        .nullish()
        .transform((profile) => profile ?? {}),
    )
    .nullish(),
});

/** The same as `fileSchema`, used only to collect unknown keys (D56). */
export const strictFileSchema = z.strictObject({
  ...rootShape,
  repos: z.record(z.string(), z.strictObject(repoShape).nullish()).nullish(),
  project: z.strictObject(projectShape).nullish(),
  profiles: z
    .record(z.string(), z.strictObject(projectShape).nullish())
    .nullish(),
});

/** The known keys of the map at `path`, for the did-you-mean hint. */
export function knownKeys(path: readonly PropertyKey[]): string[] {
  if (path.length === 0) return Object.keys(fileSchema.shape);
  if (path[0] === "project" || path[0] === "profiles") {
    return Object.keys(projectShape);
  }
  return Object.keys(repoShape);
}

/** Merged config values. Every key is optional at every level. */
export interface ConfigValues {
  name?: string;
  "projects-dir"?: string;
  repos?: Record<
    string,
    {
      remote?: string;
      "default-branch"?: string;
      description?: string;
      always?: boolean;
    }
  >;
  project?: ProjectValues;
  /** Named sets of `project` keys; `xr project create --profile` puts one on top of `project`. */
  profiles?: Record<string, ProjectValues>;
}

/** The keys of `project`, and of each profile. */
export interface ProjectValues {
  "pre-create"?: string[];
  "post-create"?: string[];
  "pre-remove"?: string[];
  "post-remove"?: string[];
  "pre-repo-add"?: string[];
  "post-repo-add"?: string[];
  "pre-repo-remove"?: string[];
  "post-repo-remove"?: string[];
  vars?: Record<string, string>;
  /** What `xr project remove` and `xr project repo remove` do with the project branches. */
  "delete-branch"?: "none" | "merged" | "all";
}
