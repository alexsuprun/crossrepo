import { describe, expect, test } from "bun:test";
import {
  detectInstall,
  inNodeModules,
  installCommand,
  isNewer,
} from "../../src/domain/upgrade.ts";

const BUN_ROOT = "/home/me/.bun";
const NPM_ROOT = "/home/me/.nvm/versions/node/v22.23.4/lib/node_modules";
const SCRIPT = "crossrepo/dist/xr.js";

describe("detectInstall", () => {
  test("a script in the bun global folder is bun", () => {
    expect(
      detectInstall(`${BUN_ROOT}/install/global/node_modules/${SCRIPT}`, {
        bunRoot: BUN_ROOT,
        platform: "darwin",
      }),
    ).toBe("bun");
  });

  test("a bun root with a trailing slash still matches", () => {
    expect(
      detectInstall(`${BUN_ROOT}/install/global/node_modules/${SCRIPT}`, {
        bunRoot: `${BUN_ROOT}/`,
        platform: "linux",
      }),
    ).toBe("bun");
  });

  test("a script in the npm global root is npm", () => {
    expect(
      detectInstall(`${NPM_ROOT}/${SCRIPT}`, {
        bunRoot: BUN_ROOT,
        npmRoot: NPM_ROOT,
        platform: "linux",
      }),
    ).toBe("npm");
  });

  test("without the npm root, an npm global script is unknown", () => {
    expect(
      detectInstall(`${NPM_ROOT}/${SCRIPT}`, {
        bunRoot: BUN_ROOT,
        platform: "linux",
      }),
    ).toBe("unknown");
  });

  test("bun wins over npm when both roots match", () => {
    const root = `${BUN_ROOT}/install/global/node_modules`;
    expect(
      detectInstall(`${root}/${SCRIPT}`, {
        bunRoot: BUN_ROOT,
        npmRoot: root,
        platform: "linux",
      }),
    ).toBe("bun");
  });

  test("a script in a temp bunx- folder is bunx", () => {
    expect(
      detectInstall(
        `/private/var/folders/x/T/bunx-501-crossrepo@latest/node_modules/${SCRIPT}`,
        { bunRoot: BUN_ROOT, npmRoot: NPM_ROOT, platform: "darwin" },
      ),
    ).toBe("bunx");
  });

  test("npx, a local node_modules and a source checkout are unknown", () => {
    for (const path of [
      `/home/me/.npm/_npx/1a2b/node_modules/${SCRIPT}`,
      `/work/app/node_modules/${SCRIPT}`,
      "/work/crossrepo/dist/xr.js",
      "/work/crossrepo/src/cli/bin.ts",
    ]) {
      expect(
        detectInstall(path, {
          bunRoot: BUN_ROOT,
          npmRoot: NPM_ROOT,
          platform: "linux",
        }),
      ).toBe("unknown");
    }
  });

  test("a folder that only starts like the package name does not match", () => {
    expect(
      detectInstall(`${NPM_ROOT}/crossrepo-fork/dist/xr.js`, {
        bunRoot: BUN_ROOT,
        npmRoot: NPM_ROOT,
        platform: "linux",
      }),
    ).toBe("unknown");
  });

  test("on Windows, separators and case do not matter", () => {
    expect(
      detectInstall(
        "C:\\Users\\Me\\.bun\\install\\global\\node_modules\\crossrepo\\dist\\xr.js",
        { bunRoot: "c:\\users\\me\\.bun", platform: "win32" },
      ),
    ).toBe("bun");
    expect(
      detectInstall(
        "C:\\Users\\Me\\AppData\\Roaming\\npm\\node_modules\\crossrepo\\dist\\xr.js",
        {
          bunRoot: "C:\\Users\\Me\\.bun",
          npmRoot: "c:\\users\\me\\appdata\\roaming\\npm\\node_modules",
          platform: "win32",
        },
      ),
    ).toBe("npm");
  });

  test("on POSIX, case matters", () => {
    expect(
      detectInstall(`${NPM_ROOT.toUpperCase()}/${SCRIPT}`, {
        bunRoot: BUN_ROOT,
        npmRoot: NPM_ROOT,
        platform: "linux",
      }),
    ).toBe("unknown");
  });
});

describe("isNewer", () => {
  test("a higher patch, minor or major is newer", () => {
    expect(isNewer("0.5.1", "0.5.0")).toBe(true);
    expect(isNewer("0.6.0", "0.5.9")).toBe(true);
    expect(isNewer("1.0.0", "0.99.99")).toBe(true);
  });

  test("numbers compare as numbers, not text", () => {
    expect(isNewer("0.10.0", "0.9.0")).toBe(true);
    expect(isNewer("0.9.0", "0.10.0")).toBe(false);
  });

  test("the same version is not newer", () => {
    expect(isNewer("0.6.0", "0.6.0")).toBe(false);
  });

  test("a lower version is not newer, so xr never downgrades", () => {
    expect(isNewer("0.6.0", "0.7.0")).toBe(false);
    expect(isNewer("0.6.9", "1.0.0")).toBe(false);
  });

  test("a release is newer than a prerelease of the same version", () => {
    expect(isNewer("0.6.0", "0.6.0-rc.1")).toBe(true);
    expect(isNewer("0.5.9", "0.6.0-rc.1")).toBe(false);
  });

  test("a version that is not x.y.z is never newer, and never makes the other side newer", () => {
    expect(isNewer("latest", "0.5.0")).toBe(false);
    expect(isNewer("0.6.0", "dev")).toBe(false);
    expect(isNewer("0.6.0-rc.1", "0.5.0")).toBe(false);
  });
});

describe("installCommand", () => {
  test("gives the global install command of each manager", () => {
    expect(installCommand("npm", "0.6.0")).toBe("npm i -g crossrepo@0.6.0");
    expect(installCommand("bun", "latest")).toBe("bun add -g crossrepo@latest");
  });
});

describe("inNodeModules", () => {
  test("a script in some node_modules/crossrepo folder is true", () => {
    expect(inNodeModules(`${NPM_ROOT}/${SCRIPT}`, "linux")).toBe(true);
    expect(inNodeModules(`/work/app/node_modules/${SCRIPT}`, "linux")).toBe(
      true,
    );
    expect(
      inNodeModules("C:\\npm\\node_modules\\crossrepo\\dist\\xr.js", "win32"),
    ).toBe(true);
  });

  test("a source checkout is false", () => {
    expect(inNodeModules("/work/crossrepo/dist/xr.js", "linux")).toBe(false);
  });
});
