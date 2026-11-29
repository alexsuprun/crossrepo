---
"crossrepo": patch
---

`xr project sync` and `xr project create` no longer print git's fetch output. `xr project sync` now gets one short line per repo, as `xr codebase pull` does. An ok repo that got new commits now shows the count, such as `✓ web: fast-forwarded to origin/main, 3 new commits` or `✓ api: merged origin/main, 1 new commit`; the JSON `message` changes the same way. Use the global `--verbose` flag to see git's fetch output as before; with `--json`, git's output is never shown.
