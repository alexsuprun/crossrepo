import type { ConfigView, Ctx } from "../domain/ctx.ts";
import { hasProfile, profileNotFound, withProfile } from "../domain/profile.ts";

/**
 * The config with the saved profile of a project on top of `project`. A
 * profile the config no longer has gives a `profile-not-found` warning with
 * `hint`, and the config stays as it is.
 */
export function withSavedProfile(
  ctx: Pick<Ctx, "config" | "out">,
  profile: string | undefined,
  hint: string,
): ConfigView {
  if (profile === undefined) return ctx.config;
  if (hasProfile(ctx.config, profile)) return withProfile(ctx.config, profile);
  const { code, message } = profileNotFound(ctx.config, profile);
  ctx.out.emit({ type: "warning", warning: { code, message, hint } });
  return ctx.config;
}
