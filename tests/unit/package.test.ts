import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";

const pkg = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);

describe("package.json publish contract", () => {
  test("name is crossrepo", () => {
    expect(pkg.name).toBe("crossrepo");
  });

  test("license is MIT", () => {
    expect(pkg.license).toBe("MIT");
  });

  test("type is module", () => {
    expect(pkg.type).toBe("module");
  });

  test("engines.node is >=22.13", () => {
    expect(pkg.engines?.node).toBe(">=22.13");
  });

  test("bin.crossrepo points at dist/xr.js", () => {
    expect(pkg.bin?.crossrepo).toBe("dist/xr.js");
  });

  test("bin.xr points at dist/xr.js", () => {
    expect(pkg.bin?.xr).toBe("dist/xr.js");
  });

  test("files ships only dist", () => {
    expect(pkg.files).toEqual(["dist"]);
  });

  // npm provenance fails when this url does not match the GitHub repo exactly.
  test("repository.url is the exact GitHub repo", () => {
    expect(pkg.repository?.url).toBe(
      "git+https://github.com/alexsuprun/crossrepo.git",
    );
  });

  test("homepage is the docs site", () => {
    expect(pkg.homepage).toBe("https://alexsuprun.github.io/crossrepo/");
  });

  test("bugs.url is the GitHub issues page", () => {
    expect(pkg.bugs?.url).toBe(
      "https://github.com/alexsuprun/crossrepo/issues",
    );
  });

  // A publish must rebuild dist/ so a stale bundle or version never ships.
  test("scripts.prepublishOnly builds the bundle", () => {
    expect(pkg.scripts?.prepublishOnly).toBe("bun run build");
  });

  test("scripts.version-packages runs changeset version, then the plugin version sync", () => {
    expect(pkg.scripts?.["version-packages"]).toBe(
      "changeset version && bun scripts/sync-plugin-version.ts",
    );
  });

  test("scripts.release is changeset publish", () => {
    expect(pkg.scripts?.release).toBe("changeset publish");
  });

  test("scripts.test runs the test files in parallel with the coverage floor", () => {
    expect(pkg.scripts?.test).toBe(
      "bun test --coverage --parallel --timeout 30000",
    );
  });

  test("scripts.test:no-coverage is scripts.test without coverage", () => {
    expect(pkg.scripts?.["test:no-coverage"]).toBe(
      pkg.scripts?.test.replace("--coverage ", ""),
    );
  });

  // macOS CI runs serially: under --parallel, Bun can lose the exit of a fast child (oven-sh/bun#45483).
  test("scripts.test:serial is scripts.test:no-coverage without --parallel", () => {
    expect(pkg.scripts?.["test:serial"]).toBe(
      pkg.scripts?.["test:no-coverage"].replace("--parallel ", ""),
    );
  });

  test("description is not empty", () => {
    expect(typeof pkg.description).toBe("string");
    expect(pkg.description.trim()).not.toBe("");
  });

  test("keywords equal the GitHub repo topics", () => {
    expect(pkg.keywords).toEqual([
      "ai-agents",
      "bun",
      "cli",
      "developer-tools",
      "git",
      "git-worktree",
      "multi-repo",
      "typescript",
      "worktree",
    ]);
  });

  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "bundleDependencies",
  ]) {
    test(`${field} is empty or absent`, () => {
      const value = pkg[field];
      if (value === undefined) return;
      const size = Array.isArray(value)
        ? value.length
        : Object.keys(value).length;
      expect(size).toBe(0);
    });
  }
});

// These files break publishing only on master, so PR checks must catch drift.
describe(".changeset/config.json", () => {
  const config = JSON.parse(
    readFileSync(
      new URL("../../.changeset/config.json", import.meta.url),
      "utf8",
    ),
  );

  test("baseBranch is master", () => {
    expect(config.baseBranch).toBe("master");
  });

  test("access is public", () => {
    expect(config.access).toBe("public");
  });

  test("the changelog module is a devDependency", () => {
    expect(pkg.devDependencies?.[config.changelog[0]]).toBeDefined();
  });

  test("changelog uses changelog-github for alexsuprun/crossrepo", () => {
    expect(config.changelog).toEqual([
      "@changesets/changelog-github",
      { repo: "alexsuprun/crossrepo" },
    ]);
  });
});

// Coverage is the same on every OS, so only the fast Linux runner pays for it.
describe(".github/workflows/ci.yml", () => {
  const workflow = parse(
    readFileSync(
      new URL("../../.github/workflows/ci.yml", import.meta.url),
      "utf8",
    ),
  );
  const steps: { run?: string; if?: string; shell?: string }[] =
    workflow.jobs?.checks?.steps ?? [];

  test("jobs.checks runs the coverage floor on Linux, serial tests on macOS and parallel tests on Windows", () => {
    expect(
      steps
        .filter((step) => step.run?.startsWith("bun run test"))
        .map((step) => ({ run: step.run, if: step.if })),
    ).toEqual([
      { run: "bun run test", if: "runner.os == 'Linux'" },
      { run: "bun run test:serial", if: "runner.os == 'macOS'" },
      { run: "bun run test:no-coverage", if: "runner.os == 'Windows'" },
    ]);
  });

  // Defender scans each git process the tests start, which slows Windows the most.
  test("jobs.checks turns off Defender real-time scanning on Windows before the tests", () => {
    const defender = steps.findIndex((step) =>
      step.run?.includes("Set-MpPreference -DisableRealtimeMonitoring $true"),
    );
    const firstTest = steps.findIndex((step) =>
      step.run?.startsWith("bun run test"),
    );
    expect(defender).toBeGreaterThanOrEqual(0);
    expect(steps[defender]).toMatchObject({
      if: "runner.os == 'Windows'",
      shell: "pwsh",
    });
    expect(defender).toBeLessThan(firstTest);
  });

  interface Step {
    uses?: string;
    run?: string;
    with?: Record<string, unknown>;
  }
  interface Job {
    name?: string;
    if?: string;
    "runs-on"?: string;
    "timeout-minutes"?: number;
    strategy?: { "fail-fast"?: boolean; matrix?: Record<string, unknown> };
    steps?: Step[];
  }
  const jobs: Record<string, Job> = workflow.jobs ?? {};
  const OSES = ["ubuntu-latest", "macos-latest", "windows-latest"];
  const runs = (job: Job | undefined) =>
    (job?.steps ?? []).flatMap((step) => (step.run ? [step.run] : []));
  const indexOfRun = (job: Job | undefined, text: string) =>
    runs(job).findIndex((run) => run.includes(text));

  test("every job sets timeout-minutes, and every matrix job sets fail-fast: false", () => {
    for (const [name, job] of Object.entries(jobs)) {
      expect({ name, timeout: typeof job["timeout-minutes"] }).toEqual({
        name,
        timeout: "number",
      });
      if (job.strategy?.matrix) {
        expect({ name, failFast: job.strategy["fail-fast"] }).toEqual({
          name,
          failFast: false,
        });
      }
    }
  });

  // A draft cannot merge; ready_for_review starts the real run on the same commit.
  test("on.pull_request runs on opened, synchronize, reopened and ready_for_review", () => {
    expect(workflow.on?.pull_request?.types).toEqual([
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
    ]);
  });

  test("on.push still runs on master only", () => {
    expect(workflow.on?.push?.branches).toEqual(["master"]);
  });

  test("every job skips on a draft pull request", () => {
    expect(Object.keys(jobs).length).toBeGreaterThan(0);
    for (const [name, job] of Object.entries(jobs)) {
      expect({ name, if: job.if }).toEqual({
        name,
        if: "github.event_name != 'pull_request' || !github.event.pull_request.draft",
      });
    }
  });

  // Node 26 is LTS from 2026-10-28; 22.13 is the floor in engines.node.
  test("jobs.smoke runs Node 22.13, 24 and 26 on 3 OS", () => {
    expect(jobs.smoke?.strategy?.matrix).toEqual({
      os: OSES,
      node: ["22.13", "24", "26"],
    });
  });

  // NFR12: the real tarball, installed with npm, does the round trip.
  describe("jobs.e2e", () => {
    const job = jobs.e2e;

    test("is named e2e (<os>) and runs on 3 OS", () => {
      // A GitHub expression, not a JS template.
      const os = ["$", "{{ matrix.os }}"].join("");
      expect(job?.name).toBe(`e2e (${os})`);
      expect(job?.["runs-on"]).toBe(os);
      expect(job?.strategy?.matrix).toEqual({ os: OSES });
    });

    test("runs under Node 22.13", () => {
      const setups = (job?.steps ?? []).filter((step) =>
        step.uses?.startsWith("actions/setup-node@"),
      );
      expect(setups.map((step) => step.with?.["node-version"])).toEqual([
        "22.13",
      ]);
    });

    test("builds, packs, installs the tarball with npm i -g, then runs the round-trip script, in this order", () => {
      const order = [
        "bun run build",
        "npm pack",
        "npm i -g ./crossrepo-",
        "tests/e2e/round-trip.ts",
      ].map((text) => indexOfRun(job, text));
      expect(order.every((index) => index >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    });

    test("runs the script with Node and the installed xr, not with --xr", () => {
      const script = runs(job).find((run) =>
        run.includes("tests/e2e/round-trip.ts"),
      );
      expect(script).toStartWith("node --experimental-strip-types ");
      expect(script).not.toContain("--xr");
    });
  });

  // The git floor is 2.27 (MIN_VERSION in the git adapter).
  describe("jobs.git-floor", () => {
    const job = jobs["git-floor"];

    test("is named git-floor and runs on ubuntu-latest", () => {
      expect(job?.name).toBe("git-floor");
      expect(job?.["runs-on"]).toBe("ubuntu-latest");
    });

    // A source build of git 2.27.0 does not compile against the libcurl of newer runners.
    test("installs the Ubuntu git 2.27.0 package, checked by sha256, with no source build", () => {
      const install = runs(job).find((run) =>
        run.includes("git_2.27.0-1ubuntu1.1_amd64.deb"),
      );
      expect(install).toContain(
        "https://old-releases.ubuntu.com/ubuntu/pool/main/g/git/",
      );
      expect(install).toMatch(/sha256sum -c/);
      expect(install).toContain("dpkg -x");
      expect(runs(job).some((run) => run.includes("make "))).toBe(false);
    });

    test("sets GIT_EXEC_PATH to the unpacked git-core before the version check", () => {
      const execPath = indexOfRun(job, "GIT_EXEC_PATH=");
      expect(execPath).toBeGreaterThanOrEqual(0);
      expect(execPath).toBeLessThan(indexOfRun(job, "git version 2.27.0"));
    });

    test("checks git --version is 2.27.0, then runs test:commands and test:smoke", () => {
      const check = indexOfRun(job, "git version 2.27.0");
      const commands = indexOfRun(job, "bun run test:commands");
      const smoke = indexOfRun(job, "bun run test:smoke");
      expect(check).toBeGreaterThanOrEqual(0);
      expect(commands).toBeGreaterThan(check);
      expect(smoke).toBeGreaterThan(check);
    });
  });
});

// The npm Trusted Publisher fixes the file name release.yml and environment npm.
describe(".github/workflows/release.yml", () => {
  const url = new URL("../../.github/workflows/release.yml", import.meta.url);

  test("the file exists", () => {
    expect(existsSync(url)).toBe(true);
  });

  const workflow = existsSync(url) ? parse(readFileSync(url, "utf8")) : {};
  const jobs: Record<string, { environment?: unknown; permissions?: unknown }> =
    workflow.jobs ?? {};

  test("jobs.release uses environment npm", () => {
    expect(jobs.release?.environment).toBe("npm");
  });

  // Tests and dev tools run in "check", away from the job that can mint the OIDC token.
  test("jobs.release needs jobs.check", () => {
    expect(jobs.check).toBeDefined();
    expect((jobs.release as { needs?: unknown } | undefined)?.needs).toBe(
      "check",
    );
  });

  test("top-level permissions are contents: read", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
  });

  // The step name says Node 22.13, the floor in engines.node (D57).
  test("jobs.smoke installs under Node 22.13", () => {
    const steps =
      (jobs.smoke as { steps?: { uses?: string; with?: unknown }[] })?.steps ??
      [];
    expect(
      steps
        .filter((step) => step.uses?.startsWith("actions/setup-node@"))
        .map(
          (step) =>
            (step.with as Record<string, unknown> | undefined)?.[
              "node-version"
            ],
        ),
    ).toEqual(["22.13"]);
  });

  test("id-token: write is set only on jobs.release", () => {
    const withIdToken = Object.entries(jobs)
      .filter(
        ([, job]) =>
          (job.permissions as Record<string, string> | undefined)?.[
            "id-token"
          ] === "write",
      )
      .map(([name]) => name);
    expect(withIdToken).toEqual(["release"]);
  });
});

// The runner cache can hold a Node patch that misses a security fix.
describe(".github/workflows setup-node", () => {
  const dir = new URL("../../.github/workflows/", import.meta.url);
  const setups = readdirSync(dir)
    .filter((file) => file.endsWith(".yml"))
    .flatMap((file) => {
      const workflow = parse(readFileSync(new URL(file, dir), "utf8"));
      return Object.entries(workflow.jobs ?? {}).flatMap(([job, value]) =>
        ((value as { steps?: { uses?: string; with?: unknown }[] }).steps ?? [])
          .filter((step) => step.uses?.startsWith("actions/setup-node@"))
          .map((step) => ({ where: `${file} ${job}`, with: step.with })),
      );
    });

  test("there are setup-node steps", () => {
    expect(setups.length).toBeGreaterThan(0);
  });

  test("each one sets check-latest: true", () => {
    expect(
      setups.filter(
        (setup) =>
          (setup.with as Record<string, unknown> | undefined)?.[
            "check-latest"
          ] !== true,
      ),
    ).toEqual([]);
  });

  test("each one sets package-manager-cache: false", () => {
    expect(
      setups.filter(
        (setup) =>
          (setup.with as Record<string, unknown> | undefined)?.[
            "package-manager-cache"
          ] !== false,
      ),
    ).toEqual([]);
  });
});
