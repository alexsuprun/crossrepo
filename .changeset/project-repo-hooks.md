---
"crossrepo": minor
---

`xr project repo add` and `xr project repo remove` run the new `pre-repo-add`, `post-repo-add`, `pre-repo-remove` and `post-repo-remove` hooks, and every hook gets `CROSSREPO_CHANGED_REPOS`, the repos the command adds or removes.

`xr project repo add` and `xr project repo remove` now fail with `reserved-var-name` when `project.vars` has a name that starts with `CROSSREPO_`. Before, these two commands did not check the names, so a config that worked with them can now fail. Run `xr codebase doctor` to find such a name.
