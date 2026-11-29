import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import {
  commandLine,
  createInstaller,
} from "../../../src/adapters/installer/index.ts";
import { XrError } from "../../../src/errors/index.ts";
import { type Isolation, isolate } from "../../helpers/isolate.ts";

/** The fake `npm` and `bun` are `sh` scripts, which Windows cannot run without a shell. */
const posix = process.platform !== "win32";

/**
 * A fake package manager: logs its arguments, prints `FAKE_OUT` on stdout and
 * `FAKE_ERR` on stderr, sleeps `FAKE_SLEEP` seconds and exits `FAKE_CODE`.
 */
const FAKE = `#!/bin/sh
printf '%s %s\\n' "$(basename "$0")" "$*" >> "$FAKE_LOG"
[ -n "$FAKE_SLEEP" ] && sleep "$FAKE_SLEEP"
[ -n "$FAKE_OUT" ] && printf "$FAKE_OUT"
[ -n "$FAKE_ERR" ] && printf "$FAKE_ERR" >&2
exit "\${FAKE_CODE:-0}"
`;

let iso: Isolation;
let bin: string;
let log: string;

beforeEach(() => {
  iso = isolate();
  bin = join(iso.root, "bin");
  mkdirSync(bin);
  log = join(iso.root, "calls.log");
  writeFileSync(log, "");
  for (const name of ["npm", "bun"]) {
    writeFileSync(join(bin, name), FAKE);
    chmodSync(join(bin, name), 0o755);
  }
});

afterEach(() => iso.restore());

function installer(
  fake: Record<string, string> = {},
  {
    path = bin,
    platform = process.platform,
  }: { path?: string; platform?: NodeJS.Platform } = {},
) {
  let live = "";
  const adapter = createInstaller({
    platform,
    env: {
      PATH: [path, "/usr/bin", "/bin"].join(delimiter),
      FAKE_LOG: log,
      ...fake,
    },
    home: iso.home,
    script: "/x/xr.js",
    stderr: (text) => {
      live += text;
    },
  });
  return { adapter, live: () => live };
}

const calls = () => readFileSync(log, "utf8");

async function failure(promise: Promise<unknown>): Promise<XrError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof XrError) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

describe("createInstaller", () => {
  test("script is the path it got", () => {
    expect(installer().adapter.script).toBe("/x/xr.js");
  });

  test("bunRoot is BUN_INSTALL when set, else ~/.bun", () => {
    expect(installer().adapter.bunRoot).toBe(join(iso.home, ".bun"));
    const custom = createInstaller({
      platform: "linux",
      env: { BUN_INSTALL: "/opt/bun" },
      home: iso.home,
      script: undefined,
      stderr: () => {},
    });
    expect(custom.bunRoot).toBe(resolve("/opt/bun"));
    expect(custom.script).toBeUndefined();
  });

  test("a relative BUN_INSTALL is made absolute", () => {
    const custom = createInstaller({
      platform: "linux",
      env: { BUN_INSTALL: "rel/bun" },
      home: iso.home,
      script: undefined,
      stderr: () => {},
    });
    expect(custom.bunRoot).toBe(resolve("rel/bun"));
  });
});

describe.skipIf(!posix)("installer against a fake npm and bun", () => {
  test("npmRoot runs `npm root -g` and gives its last line", async () => {
    const { adapter } = installer({
      FAKE_OUT: "notice\\n/g/node_modules\\n\\n",
    });
    expect(await adapter.npmRoot()).toBe("/g/node_modules");
    expect(calls()).toBe("npm root -g\n");
  });

  test("latestVersion npm runs `npm view crossrepo version` and reads the last non-empty line", async () => {
    const { adapter } = installer({
      FAKE_OUT: "wrapper says hi\\n0.6.0\\n\\n",
    });
    expect(await adapter.latestVersion("npm")).toBe("0.6.0");
    expect(calls()).toBe("npm view crossrepo version\n");
  });

  test("latestVersion bun runs `bun info crossrepo version`", async () => {
    const { adapter } = installer({ FAKE_OUT: "0.7.1\\n" });
    expect(await adapter.latestVersion("bun")).toBe("0.7.1");
    expect(calls()).toBe("bun info crossrepo version\n");
  });

  test("a lookup that prints no version is upgrade-failed", async () => {
    const { adapter } = installer({ FAKE_OUT: "0.6.0\\nnot a version\\n" });
    const error = await failure(adapter.latestVersion("npm"));
    expect(error.code).toBe("upgrade-failed");
    expect(error.message).toContain("not a version");
    expect(error.hint).toContain("npm i -g crossrepo@latest");
  });

  test("a failed lookup is upgrade-failed with the package manager stderr", async () => {
    const { adapter } = installer({
      FAKE_ERR: "\\nnpm error code ENOTFOUND\\nnpm error network down\\n",
      FAKE_CODE: "1",
    });
    const error = await failure(adapter.latestVersion("npm"));
    expect(error.code).toBe("upgrade-failed");
    expect(error.message).toBe(
      "`npm view crossrepo version` failed: npm error code ENOTFOUND",
    );
    expect(error.hint).toContain("`npm i -g crossrepo@latest`");
    expect(error.details).toEqual({
      command: "npm view crossrepo version",
      exitCode: 1,
      stderr: "\nnpm error code ENOTFOUND\nnpm error network down\n",
    });
  });

  test("a failed lookup with no stderr names the exit code", async () => {
    const { adapter } = installer({ FAKE_CODE: "3" });
    const error = await failure(adapter.latestVersion("bun"));
    expect(error.message).toBe(
      "`bun info crossrepo version` failed with exit code 3.",
    );
    expect(error.hint).toContain("`bun add -g crossrepo@latest`");
  });

  test("a package manager not on PATH is package-manager-not-found", async () => {
    const empty = join(iso.root, "empty");
    mkdirSync(empty);
    const { adapter } = installer({}, { path: empty });
    for (const run of [
      () => adapter.npmRoot(),
      () => adapter.latestVersion("bun"),
      () => adapter.install("npm", "0.6.0"),
    ]) {
      const error = await failure(run());
      expect(error.code).toBe("package-manager-not-found");
    }
    const error = await failure(adapter.latestVersion("bun"));
    expect(error.message).toBe("`bun` was not found on PATH.");
    expect(error.details).toEqual({ manager: "bun" });
  });

  test("install npm runs `npm i -g crossrepo@<version>` and streams its output", async () => {
    const { adapter, live } = installer({
      FAKE_OUT: "added 1 package\\n",
      FAKE_ERR: "npm warn x\\n",
    });
    await adapter.install("npm", "0.6.0");
    expect(calls()).toBe("npm i -g crossrepo@0.6.0\n");
    expect(live()).toContain("added 1 package\n");
    expect(live()).toContain("npm warn x\n");
  });

  test("a child killed by a signal: upgrade-failed that names the signal", async () => {
    writeFileSync(join(bin, "npm"), "#!/bin/sh\nkill -TERM $$\n");
    const { adapter } = installer();
    const error = await failure(adapter.install("npm", "0.6.0"));
    expect(error.code).toBe("upgrade-failed");
    expect(error.message).toBe(
      "`npm i -g crossrepo@0.6.0` was stopped by SIGTERM.",
    );
    expect(error.details).toMatchObject({
      command: "npm i -g crossrepo@0.6.0",
      exitCode: null,
      signal: "SIGTERM",
    });
  });

  test("Windows: cmd.exe that does not know npm.cmd is package-manager-not-found", async () => {
    // A fake cmd.exe on PATH, as Windows prints it when npm.cmd is missing.
    writeFileSync(
      join(bin, "cmd.exe"),
      "#!/bin/sh\necho \"'npm.cmd' is not recognized as an internal or external command,\" >&2\nexit 1\n",
    );
    chmodSync(join(bin, "cmd.exe"), 0o755);
    const { adapter } = installer({}, { platform: "win32" });
    const error = await failure(adapter.latestVersion("npm"));
    expect(error.code).toBe("package-manager-not-found");
    expect(error.details).toEqual({ manager: "npm" });
  });

  test("install bun runs `bun add -g crossrepo@<version>`", async () => {
    const { adapter } = installer();
    await adapter.install("bun", "0.6.0");
    expect(calls()).toBe("bun add -g crossrepo@0.6.0\n");
  });

  test("a failed install is upgrade-failed with stderr in details and the manual command in the hint", async () => {
    const { adapter } = installer({
      FAKE_ERR: "npm error code EACCES\\n",
      FAKE_CODE: "243",
    });
    const error = await failure(adapter.install("npm", "0.6.0"));
    expect(error.code).toBe("upgrade-failed");
    expect(error.message).toBe(
      "`npm i -g crossrepo@0.6.0` failed: npm error code EACCES",
    );
    expect(error.hint).toContain("`npm i -g crossrepo@0.6.0`");
    expect(error.details).toEqual({
      command: "npm i -g crossrepo@0.6.0",
      exitCode: 243,
      stderr: "npm error code EACCES\n",
    });
  });

  test("install refuses a version that is not x.y.z, and runs nothing", async () => {
    const { adapter } = installer();
    const error = await failure(adapter.install("npm", "latest; rm -rf /"));
    expect(error.code).toBe("internal");
    expect(calls()).toBe("");
  });

  test("an abort stops the child and fails", async () => {
    const { adapter } = installer({ FAKE_SLEEP: "5" });
    const controller = new AbortController();
    const started = Date.now();
    const pending = failure(adapter.install("npm", "0.6.0", controller.signal));
    setTimeout(() => controller.abort(), 100);
    const error = await pending;
    expect(error.code).toBe("upgrade-failed");
    expect(error.message).toContain("was stopped");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test("an aborted signal fails before the child starts", async () => {
    const { adapter } = installer();
    const error = await failure(
      adapter.latestVersion("npm", AbortSignal.abort()),
    );
    expect(error.code).toBe("upgrade-failed");
    expect(calls()).toBe("");
  });
});

describe("commandLine", () => {
  test("runs npm and bun directly on POSIX", () => {
    expect(commandLine("npm", ["root", "-g"], "linux")).toEqual({
      file: "npm",
      args: ["root", "-g"],
    });
    expect(commandLine("bun", ["info"], "darwin")).toEqual({
      file: "bun",
      args: ["info"],
    });
  });

  test("on Windows runs npm.cmd through cmd.exe, and bun directly", () => {
    expect(commandLine("npm", ["root", "-g"], "win32")).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", "npm.cmd", "root", "-g"],
    });
    expect(commandLine("bun", ["info"], "win32")).toEqual({
      file: "bun",
      args: ["info"],
    });
  });
});
