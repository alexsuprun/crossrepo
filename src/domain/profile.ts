import { XrError } from "../errors/index.ts";
import type { ConfigView } from "./ctx.ts";

/** `config` has a profile named `name`. */
export function hasProfile(config: ConfigView, name: string): boolean {
  return Object.hasOwn(config.profiles, name);
}

/**
 * The config with profile `name` on top of `project`: profile vars merge key by
 * key over `project.vars`, and a hook list the profile sets replaces the whole
 * `project` list, and so does a `deleteBranch` the profile sets. `name` must be
 * a profile of `config`.
 */
export function withProfile(config: ConfigView, name: string): ConfigView {
  const profile = config.profiles[name];
  return {
    ...config,
    preCreate: profile.preCreate ?? config.preCreate,
    postCreate: profile.postCreate ?? config.postCreate,
    preRemove: profile.preRemove ?? config.preRemove,
    postRemove: profile.postRemove ?? config.postRemove,
    vars: { ...config.vars, ...profile.vars },
    deleteBranch: profile.deleteBranch ?? config.deleteBranch,
  };
}

/** The `profile-not-found` error for `name`; its message lists the profiles of `config`. */
export function profileNotFound(config: ConfigView, name: string): XrError {
  const names = Object.keys(config.profiles);
  const list = names.length
    ? `Profiles: ${names.map((known) => `\`${known}\``).join(", ")}.`
    : "It has no profiles.";
  return new XrError({
    code: "profile-not-found",
    message: `The config has no profile named \`${name}\`. ${list}`,
    hint: `Use a profile of the config, or add \`profiles.${name}\` to it.`,
  });
}
