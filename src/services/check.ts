import type { Ctx } from "../domain/ctx.ts";

/** Runs `run` between a `step-start` and a `step-end` line, and gives its result. */
export async function check<T>(
  ctx: Pick<Ctx, "out">,
  label: string,
  run: () => Promise<T>,
): Promise<T> {
  ctx.out.emit({ type: "step-start", text: label });
  let result: T;
  try {
    result = await run();
  } catch (error) {
    ctx.out.emit({ type: "step-end", text: label, ok: false });
    throw error;
  }
  ctx.out.emit({ type: "step-end", text: label, ok: true });
  return result;
}
