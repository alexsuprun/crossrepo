---
"crossrepo": patch
---

`xr project remove` and `xr project repo remove` with `project.delete-branch: merged` now fetch the default branch from `origin` before the merged check, so a branch merged on the remote (also a squash merge) no longer fails with `branches-not-merged` when the local `origin/<default branch>` is out of date. Only the default branch is fetched, and only with `merged`. When the fetch fails, for example with no network, the remove goes on with the local ref and gives the new warning `merged-check-not-fetched`. The `branches-not-merged` hint no longer says to run `git fetch`, unless the fetch failed in a listed repo.
