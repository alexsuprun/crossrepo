---
title: xr upgrade
description: Install the latest crossrepo with the package manager that installed xr.
---

`xr upgrade` installs the latest published version of crossrepo. It finds the package manager that installed the running `xr`, asks that package manager for the latest version, and installs exactly that version with it. It does not ask before it installs.

```sh
xr upgrade
xr upgrade --check
```

It runs in any folder: inside or outside a codebase, and in a project folder. It changes nothing in the codebase and takes no lock.

## Options

| Option | What it does |
| --- | --- |
| `--check` | Only print the current and the latest version. Install nothing. |

The [global flags](../../output/#global-flags) work as for every command. `xr upgrade` takes no argument: `xr upgrade 0.6.0` is a usage error (exit code 2). There is no way to pick a version, a prerelease or a tag.

## Which package manager

`xr upgrade` looks at the real path of the running `xr` script, with symlinks resolved.

| Install | How `xr upgrade` finds it | What it runs |
| --- | --- | --- |
| `bun add -g crossrepo` | The script is in `<bun root>/install/global/node_modules/crossrepo/`. The bun root is `$BUN_INSTALL`, else `~/.bun`. | `bun info crossrepo version`, then `bun add -g crossrepo@<version>` |
| `npm i -g crossrepo` | The script is in `<npm root -g>/crossrepo/`. | `npm view crossrepo version`, then `npm i -g crossrepo@<version>` |

It installs only with the package manager that installed `xr`, never with the other one. It never uses `sudo` and never changes the npm or bun config. The package manager does the install; `xr` never replaces a file itself.

`bunx crossrepo`, `npx crossrepo`, a `crossrepo` in the `node_modules` of a project, and a source checkout cannot upgrade. The command fails with `upgrade-unsupported-install`, and the hint gives the command to use instead.

pnpm, yarn and Volta global installs are not supported either and give `upgrade-unsupported-install`; update them with that tool.

Only the package manager uses the network. `xr` itself makes no network call.

## Never a downgrade

When the latest version is the same as the running version, or lower (for example a local build), `xr upgrade` installs nothing and prints that it is already on the latest version. The exit code is 0.

## Output

Progress lines go to stderr, and so does the output of `npm` or `bun` while it installs. stdout gets one line.

After an upgrade:

```text
Upgraded crossrepo 0.5.0 -> 0.6.0 (npm)
```

When there is nothing to do:

```text
Already on the latest version (0.6.0).
```

With `--check`:

```text
crossrepo 0.6.0 is available (now 0.5.0, npm). Run `xr upgrade` to install it.
```

```text
crossrepo 0.6.0 is the latest version (npm).
```

## JSON

With `--json`, stdout is one JSON object. After an upgrade:

```json
{
  "ok": true,
  "warnings": [],
  "previous": "0.5.0",
  "version": "0.6.0",
  "manager": "npm",
  "upgraded": true,
  "notes": ["Upgraded crossrepo 0.5.0 -> 0.6.0 (npm)"]
}
```

When there is nothing to do, `version` is the running version and `latest` is the version of the registry:

```json
{
  "ok": true,
  "warnings": [],
  "version": "0.6.0",
  "latest": "0.6.0",
  "manager": "npm",
  "upgraded": false,
  "notes": ["Already on the latest version (0.6.0)."]
}
```

With `--check`:

```json
{
  "ok": true,
  "warnings": [],
  "current": "0.5.0",
  "latest": "0.6.0",
  "upgrade-available": true,
  "manager": "bun",
  "notes": ["crossrepo 0.6.0 is available (now 0.5.0, bun). Run `xr upgrade` to install it."]
}
```

When the install fails, `command` is the install command that failed, next to `error`.

## Errors

| Code | When |
| --- | --- |
| `upgrade-unsupported-install` | `xr` runs from `bunx`, `npx`, the `node_modules` of a project, or a source checkout. `error.details` is `{ "install", "script" }`. The hint lists `npm i -g crossrepo@latest` and `bun add -g crossrepo@latest`, and for `bunx` also `bunx crossrepo@latest`. Nothing runs. |
| `package-manager-not-found` | The package manager that installed `xr` is not on `PATH`. `error.details.manager` names it. Nothing is installed. |
| `upgrade-failed` | The lookup of the latest version failed, for example with no network, or the install failed, for example with `EACCES`. The message has the first line the package manager printed on stderr. When the package manager exits with an error, `error.details` is `{ "command", "exitCode", "stderr" }`. The hint gives the command to run by hand. |
| `interrupted` | You pressed Ctrl-C. The `npm` or `bun` child stops. The exit code is 130. |
| `usage` | An argument, or an unknown option. The exit code is 2. |

See [Output and errors](../../output/) for the exit codes.
