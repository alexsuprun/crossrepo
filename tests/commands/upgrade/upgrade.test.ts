import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import * as installerAdapter from "../../../src/adapters/installer/index.ts";
import { main } from "../../../src/cli/index.ts";
import { XrError } from "../../../src/errors/index.ts";
import { fakeInterrupts } from "../../helpers/interrupts.ts";
import { type Isolation, isolate, writeFile } from "../../helpers/isolate.ts";
import { makeCodebase, makeProject } from "../../helpers/projects.ts";

type Manager = installerAdapter.PackageManager;

interface FakeSetup {
  /** The raw script path; default: the npm global script. */
  script?: string | null;
  /** The bun root the installer gives; default `~/.bun`. */
  bunRoot?: string;
  npmRoot?: string | XrError;
  latest?: string | XrError;
  installError?: XrError;
  /** Fire Ctrl-C when this call starts; the call then waits for the abort. */
  ctrlCAt?: "latestVersion" | "install";
  /** Fire Ctrl-C twice during the install, which never ends and ignores the abort. */
  twoCtrlCAtInstall?: boolean;
}

interface Calls {
  npmRoot: number;
  latestVersion: Manager[];
  install: [Manager, string][];
  created: number;
}

let iso: Isolation;
let npmRoot: string;
let npmScript: string;
let bunRoot: string;
let bunScript: string;
let spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  iso = isolate();
  npmRoot = join(iso.root, "npm-global", "lib", "node_modules");
  npmScript = writeFile(join(npmRoot, "crossrepo", "dist", "xr.js"), "");
  bunRoot = join(iso.home, ".bun");
  const real = writeFile(
    join(
      bunRoot,
      "install",
      "global",
      "node_modules",
      "crossrepo",
      "dist",
      "xr.js",
    ),
    "",
  );
  // `~/.bun/bin/xr` is a symlink; Windows may not allow one without admin rights.
  bunScript = real;
  if (process.platform !== "win32") {
    bunScript = join(bunRoot, "bin", "xr");
    mkdirSync(dirname(bunScript), { recursive: true });
    symlinkSync(real, bunScript);
  }
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  spies = [];
  iso.restore();
});

const interrupts = fakeInterrupts();

function fake(setup: FakeSetup = {}): Calls {
  const calls: Calls = {
    npmRoot: 0,
    latestVersion: [],
    install: [],
    created: 0,
  };
  const waitForAbort = (signal?: AbortSignal) => {
    interrupts.fire();
    return new Promise<never>((_, reject) => {
      const stop = () =>
        reject(new XrError({ code: "upgrade-failed", message: "was stopped" }));
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    });
  };
  spies.push(
    spyOn(installerAdapter, "createInstaller").mockImplementation(() => {
      calls.created += 1;
      return {
        script: setup.script === null ? undefined : (setup.script ?? npmScript),
        bunRoot: setup.bunRoot ?? bunRoot,
        async npmRoot() {
          calls.npmRoot += 1;
          const root = setup.npmRoot ?? npmRoot;
          if (root instanceof XrError) throw root;
          return root;
        },
        async latestVersion(manager, signal) {
          calls.latestVersion.push(manager);
          if (setup.ctrlCAt === "latestVersion") return waitForAbort(signal);
          const latest = setup.latest ?? "0.6.0";
          if (latest instanceof XrError) throw latest;
          return latest;
        },
        async install(manager, version, signal) {
          calls.install.push([manager, version]);
          if (setup.ctrlCAt === "install") return waitForAbort(signal);
          if (setup.twoCtrlCAtInstall) {
            interrupts.fire();
            interrupts.fire();
            return new Promise<never>(() => {});
          }
          if (setup.installError) throw setup.installError;
        },
      };
    }),
  );
  return calls;
}

async function run(
  argv: string[],
  {
    version = "0.5.0",
    cwd = iso.root,
  }: { version?: string; cwd?: string } = {},
) {
  let stdout = "";
  let stderr = "";
  const env = { ...process.env };
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  const code = await main({
    version,
    argv,
    env,
    isTTY: { stdin: false, stdout: false, stderr: false },
    cwd,
    home: iso.home,
    interrupts,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

async function json(argv: string[], options?: Parameters<typeof run>[1]) {
  const result = await run(["--json", ...argv], options);
  return { ...result, data: JSON.parse(result.stdout) };
}

describe("xr upgrade with an upgrade available", () => {
  test("npm: installs the exact latest version with npm and reports previous, version and manager", async () => {
    const calls = fake();
    const result = await json(["upgrade"]);
    expect(result.code).toBe(0);
    expect(result.data).toEqual({
      ok: true,
      warnings: [],
      previous: "0.5.0",
      version: "0.6.0",
      manager: "npm",
      upgraded: true,
      notes: ["Upgraded crossrepo 0.5.0 -> 0.6.0 (npm)"],
    });
    expect(calls.npmRoot).toBe(1);
    expect(calls.latestVersion).toEqual(["npm"]);
    expect(calls.install).toEqual([["npm", "0.6.0"]]);
  });

  test("npm in text: one line on stdout, the steps on stderr", async () => {
    fake();
    const result = await run(["upgrade"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("Upgraded crossrepo 0.5.0 -> 0.6.0 (npm)\n");
    expect(result.stderr).toContain("Looking up the latest crossrepo with npm");
    expect(result.stderr).toContain("Installing crossrepo@0.6.0 with npm");
  });

  test("bun: a symlinked ~/.bun/bin/xr installs with bun and never asks npm", async () => {
    const calls = fake({ script: bunScript });
    const result = await json(["upgrade"]);
    expect(result.code).toBe(0);
    expect(result.data.manager).toBe("bun");
    expect(result.data.previous).toBe("0.5.0");
    expect(result.data.version).toBe("0.6.0");
    expect(calls.npmRoot).toBe(0);
    expect(calls.latestVersion).toEqual(["bun"]);
    expect(calls.install).toEqual([["bun", "0.6.0"]]);
    const text = await run(["upgrade"]);
    expect(text.stdout).toBe("Upgraded crossrepo 0.5.0 -> 0.6.0 (bun)\n");
  });
});

describe.skipIf(process.platform === "win32")(
  "xr upgrade with symlinked roots",
  () => {
    test("a symlinked bun root still finds the bun install", async () => {
      const link = join(iso.root, "bun-link");
      symlinkSync(bunRoot, link);
      const calls = fake({ script: bunScript, bunRoot: link });
      const result = await json(["upgrade", "--check"]);
      expect(result.code).toBe(0);
      expect(result.data.manager).toBe("bun");
      expect(calls.npmRoot).toBe(0);
    });

    test("a symlinked npm root still finds the npm install", async () => {
      const link = join(iso.root, "npm-link");
      symlinkSync(npmRoot, link);
      fake({ npmRoot: link });
      const result = await json(["upgrade", "--check"]);
      expect(result.code).toBe(0);
      expect(result.data.manager).toBe("npm");
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "xr upgrade with the real installer",
  () => {
    test("main wires script, home, env and stderr: fake bun on PATH installs, stdout is only the Report", async () => {
      const bin = join(iso.root, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "bun"),
        `#!/bin/sh
case "$1" in
  info) echo 0.6.0 ;;
  add) echo "installed crossrepo@0.6.0 via fake bun" ; echo "fake bun warn" >&2 ;;
esac
`,
      );
      chmodSync(join(bin, "bun"), 0o755);
      const script = join(
        bunRoot,
        "install",
        "global",
        "node_modules",
        "crossrepo",
        "dist",
        "xr.js",
      );
      let stdout = "";
      let stderr = "";
      const env: Record<string, string | undefined> = {
        ...process.env,
        PATH: [bin, "/usr/bin", "/bin"].join(delimiter),
      };
      delete env.BUN_INSTALL;
      const code = await main({
        version: "0.5.0",
        argv: ["--json", "upgrade"],
        env,
        isTTY: { stdin: false, stdout: false, stderr: false },
        cwd: iso.root,
        home: iso.home,
        script,
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      });
      expect(code).toBe(0);
      const data = JSON.parse(stdout);
      expect(stdout).toBe(`${JSON.stringify(data)}\n`);
      expect(data.manager).toBe("bun");
      expect(data.version).toBe("0.6.0");
      expect(stderr).toContain("installed crossrepo@0.6.0 via fake bun");
      expect(stderr).toContain("fake bun warn");
    });
  },
);

describe("xr upgrade with nothing to do", () => {
  test("already latest: reports it and installs nothing", async () => {
    const calls = fake({ latest: "0.6.0" });
    const result = await json(["upgrade"], { version: "0.6.0" });
    expect(result.code).toBe(0);
    expect(result.data).toEqual({
      ok: true,
      warnings: [],
      version: "0.6.0",
      latest: "0.6.0",
      manager: "npm",
      upgraded: false,
      notes: ["Already on the latest version (0.6.0)."],
    });
    expect(calls.install).toEqual([]);
    const text = await run(["upgrade"], { version: "0.6.0" });
    expect(text.stdout).toBe("Already on the latest version (0.6.0).\n");
  });

  test("current is newer than the registry: the same, never a downgrade", async () => {
    const calls = fake({ latest: "0.6.0" });
    const result = await json(["upgrade"], { version: "0.7.0" });
    expect(result.code).toBe(0);
    expect(result.data.upgraded).toBe(false);
    expect(result.data.version).toBe("0.7.0");
    expect(result.data.latest).toBe("0.6.0");
    expect(calls.install).toEqual([]);
  });
});

describe("xr upgrade --check", () => {
  test("an update available: current, latest, upgrade-available true, manager; no install", async () => {
    const calls = fake();
    const result = await json(["upgrade", "--check"]);
    expect(result.code).toBe(0);
    expect(result.data).toEqual({
      ok: true,
      warnings: [],
      current: "0.5.0",
      latest: "0.6.0",
      "upgrade-available": true,
      manager: "npm",
      notes: [
        "crossrepo 0.6.0 is available (now 0.5.0, npm). Run `xr upgrade` to install it.",
      ],
    });
    expect(calls.install).toEqual([]);
    const text = await run(["upgrade", "--check"]);
    expect(text.stdout).toBe(
      "crossrepo 0.6.0 is available (now 0.5.0, npm). Run `xr upgrade` to install it.\n",
    );
  });

  test("up to date: the same keys, upgrade-available false", async () => {
    const calls = fake({ script: bunScript });
    const result = await json(["upgrade", "--check"], { version: "0.6.0" });
    expect(result.code).toBe(0);
    expect(result.data.current).toBe("0.6.0");
    expect(result.data.latest).toBe("0.6.0");
    expect(result.data["upgrade-available"]).toBe(false);
    expect(result.data.manager).toBe("bun");
    expect(result.data.notes).toEqual([
      "crossrepo 0.6.0 is the latest version (bun).",
    ]);
    expect(calls.install).toEqual([]);
  });

  test("runs in a codebase, a project and a broken project folder too", async () => {
    const codebase = join(iso.root, "shop");
    makeCodebase(codebase);
    const project = makeProject(
      join(codebase, ".projects"),
      "feat",
      "feat",
      ["api"],
      {
        codebase,
      },
    );
    const broken = writeFile(
      join(iso.root, "broken", ".crossrepo", "project.yaml"),
      "a: [\n",
    );
    for (const cwd of [codebase, project, dirname(dirname(broken))]) {
      fake();
      const result = await json(["upgrade", "--check"], { cwd });
      expect(result.code).toBe(0);
      expect(result.data["upgrade-available"]).toBe(true);
    }
  });
});

describe("xr upgrade on an install it cannot upgrade", () => {
  test("bunx: upgrade-unsupported-install with the bunx hint; nothing runs", async () => {
    const script = writeFile(
      join(
        iso.root,
        "T",
        "bunx-501-crossrepo@latest",
        "node_modules",
        "crossrepo",
        "dist",
        "xr.js",
      ),
      "",
    );
    const calls = fake({ script });
    const result = await json(["upgrade"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("upgrade-unsupported-install");
    expect(result.data.error.hint).toContain("bunx crossrepo@latest");
    expect(result.data.error.hint).toContain("npm i -g crossrepo@latest");
    expect(result.data.error.hint).toContain("bun add -g crossrepo@latest");
    expect(result.data.error.details).toEqual({ install: "bunx", script });
    expect(calls.npmRoot).toBe(0);
    expect(calls.latestVersion).toEqual([]);
  });

  test("a local node_modules, npx or a source checkout: the hint lists both global installs", async () => {
    const local = writeFile(
      join(iso.root, "app", "node_modules", "crossrepo", "dist", "xr.js"),
      "",
    );
    const checkout = writeFile(
      join(iso.root, "crossrepo", "dist", "xr.js"),
      "",
    );
    for (const [script, npmCalls] of [
      [local, 1],
      [checkout, 0],
    ] as const) {
      const calls = fake({ script });
      const result = await json(["upgrade", "--check"]);
      expect(result.code).toBe(1);
      expect(result.data.error.code).toBe("upgrade-unsupported-install");
      expect(result.data.error.hint).toContain("npm i -g crossrepo@latest");
      expect(result.data.error.hint).toContain("bun add -g crossrepo@latest");
      expect(result.data.error.hint).not.toContain("bunx");
      expect(calls.npmRoot).toBe(npmCalls);
      expect(calls.latestVersion).toEqual([]);
    }
  });

  test("no script path at all is unsupported too", async () => {
    fake({ script: null });
    const result = await json(["upgrade"]);
    expect(result.data.error.code).toBe("upgrade-unsupported-install");
    expect(result.data.error.details).toEqual({
      install: "unknown",
      script: null,
    });
  });

  test("text mode: stdout stays empty, the error and hint go to stderr", async () => {
    fake({ script: join(iso.root, "nowhere", "xr.js") });
    const result = await run(["upgrade"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error:");
    expect(result.stderr).toContain("npm i -g crossrepo@latest");
  });
});

describe("xr upgrade failures", () => {
  const notFound = (manager: Manager) =>
    new XrError({
      code: "package-manager-not-found",
      message: `\`${manager}\` was not found on PATH.`,
      details: { manager },
    });

  test("the detected package manager is not on PATH: package-manager-not-found", async () => {
    const calls = fake({ script: bunScript, latest: notFound("bun") });
    const result = await json(["upgrade"]);
    expect(result.code).toBe(1);
    expect(result.data.error.code).toBe("package-manager-not-found");
    expect(result.data.error.message).toContain("bun");
    expect(calls.install).toEqual([]);
  });

  test("npm not on PATH for an install in node_modules: package-manager-not-found", async () => {
    const calls = fake({ npmRoot: notFound("npm") });
    const result = await json(["upgrade"]);
    expect(result.data.error.code).toBe("package-manager-not-found");
    expect(result.data.error.message).toContain("npm");
    expect(calls.latestVersion).toEqual([]);
  });

  test("the registry lookup fails: upgrade-failed as the package manager gave it; no install", async () => {
    const calls = fake({
      latest: new XrError({
        code: "upgrade-failed",
        message:
          "`npm view crossrepo version` failed: npm error code ENOTFOUND",
        hint: "Check the network, or install by hand: `npm i -g crossrepo@latest`.",
      }),
    });
    const result = await json(["upgrade"]);
    expect(result.code).toBe(1);
    expect(result.data.error).toEqual({
      code: "upgrade-failed",
      message: "`npm view crossrepo version` failed: npm error code ENOTFOUND",
      hint: "Check the network, or install by hand: `npm i -g crossrepo@latest`.",
    });
    expect(calls.install).toEqual([]);
  });

  test("the install fails: upgrade-failed, the failed command in the Report, stderr in details", async () => {
    fake({
      installError: new XrError({
        code: "upgrade-failed",
        message: "`npm i -g crossrepo@0.6.0` failed: npm error code EACCES",
        hint: "Run `npm i -g crossrepo@0.6.0` by hand to see the full error and fix it.",
        details: {
          command: "npm i -g crossrepo@0.6.0",
          exitCode: 243,
          stderr: "npm error code EACCES\n",
        },
      }),
    });
    const result = await json(["upgrade"]);
    expect(result.code).toBe(1);
    expect(result.data.command).toBe("npm i -g crossrepo@0.6.0");
    expect(result.data.error.code).toBe("upgrade-failed");
    expect(result.data.error.details.stderr).toBe("npm error code EACCES\n");
    expect(result.data.error.hint).toContain("npm i -g crossrepo@0.6.0");
    const text = await run(["upgrade"]);
    expect(text.stdout).toBe("");
    expect(text.stderr).toContain("npm i -g crossrepo@0.6.0\n\nerror:");
  });

  test("Ctrl-C during the lookup: interrupted, exit 130, no install", async () => {
    const calls = fake({ ctrlCAt: "latestVersion" });
    const result = await json(["upgrade"]);
    expect(result.code).toBe(130);
    expect(result.data.error.code).toBe("interrupted");
    expect(calls.install).toEqual([]);
    expect(interrupts.listening).toBe(0);
  });

  test("Ctrl-C during the install: interrupted, exit 130", async () => {
    fake({ ctrlCAt: "install" });
    const result = await json(["upgrade"]);
    expect(result.code).toBe(130);
    expect(result.data.error.code).toBe("interrupted");
    expect(interrupts.listening).toBe(0);
  });

  test("a second Ctrl-C during a stuck install: interrupted at once, exit 130", async () => {
    fake({ twoCtrlCAtInstall: true });
    const result = await json(["upgrade"]);
    expect(result.code).toBe(130);
    expect(result.data.error.code).toBe("interrupted");
    expect(interrupts.listening).toBe(0);
  });

  test("an extra argument is a usage error with exit 2, and nothing runs", async () => {
    const calls = fake();
    const result = await json(["upgrade", "0.6.0"]);
    expect(result.code).toBe(2);
    expect(result.data.error.code).toBe("usage");
    expect(calls.created).toBe(0);
  });
});
