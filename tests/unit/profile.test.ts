import { describe, expect, test } from "bun:test";
import type { ConfigView } from "../../src/domain/ctx.ts";
import {
  hasProfile,
  profileNotFound,
  withProfile,
} from "../../src/domain/profile.ts";

function config(over: Partial<ConfigView> = {}): ConfigView {
  return {
    codebase: "/c",
    entries: [],
    projectsDir: {
      value: ".projects",
      source: { kind: "default" },
      resolved: "/c/.projects",
    },
    repos: [],
    preCreate: ["pre-x"],
    postCreate: ["x", "y"],
    preRemove: ["pr"],
    postRemove: ["po"],
    preRepoAdd: [],
    postRepoAdd: [],
    preRepoRemove: [],
    postRepoRemove: [],
    vars: { A: "1", B: "1" },
    deleteBranch: "merged",
    profiles: {},
    unknownKeys: [],
    ...over,
  };
}

describe("withProfile", () => {
  test("profile vars merge key by key over project vars", () => {
    const view = withProfile(
      config({ profiles: { p: { vars: { B: "2", C: "3" } } } }),
      "p",
    );
    expect(view.vars).toEqual({ A: "1", B: "2", C: "3" });
  });

  test("a set hook list replaces the project list; an unset one stays", () => {
    const view = withProfile(
      config({ profiles: { p: { postCreate: ["z"], preRemove: [] } } }),
      "p",
    );
    expect(view.postCreate).toEqual(["z"]);
    expect(view.preRemove).toEqual([]);
    expect(view.preCreate).toEqual(["pre-x"]);
    expect(view.postRemove).toEqual(["po"]);
  });

  test("a profile deleteBranch replaces the project value; an unset one keeps it", () => {
    const view = config({ profiles: { p: { deleteBranch: "all" }, q: {} } });
    expect(withProfile(view, "p").deleteBranch).toBe("all");
    expect(withProfile(view, "q").deleteBranch).toBe("merged");
  });

  test("keeps every other field", () => {
    const base = config({ profiles: { p: {} } });
    expect(withProfile(base, "p")).toEqual(base);
  });
});

describe("profileNotFound", () => {
  test("lists the profiles of the config", () => {
    const error = profileNotFound(
      config({ profiles: { p: {}, q: {} } }),
      "nope",
    );
    expect(error.code).toBe("profile-not-found");
    expect(error.message).toBe(
      "The config has no profile named `nope`. Profiles: `p`, `q`.",
    );
    expect(error.hint).toBe(
      "Use a profile of the config, or add `profiles.nope` to it.",
    );
  });

  test("says when there is no profile", () => {
    expect(profileNotFound(config(), "nope").message).toBe(
      "The config has no profile named `nope`. It has no profiles.",
    );
  });
});

describe("hasProfile", () => {
  test("is true only for an own profile name", () => {
    const view = config({ profiles: { p: {} } });
    expect(hasProfile(view, "p")).toBe(true);
    expect(hasProfile(view, "q")).toBe(false);
    expect(hasProfile(view, "toString")).toBe(false);
  });
});
