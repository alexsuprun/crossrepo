---
"crossrepo": minor
---

Add `xr upgrade`. It finds the package manager that installed the running `xr` (`npm i -g` or `bun add -g`), asks it for the latest published version, and installs exactly that version with it. It never downgrades and never asks. `xr upgrade --check` only prints the current and the latest version. `bunx`, `npx`, a project `node_modules` and a source checkout fail with the new error `upgrade-unsupported-install`; the new errors `package-manager-not-found` and `upgrade-failed` cover a missing package manager and a failed lookup or install.
