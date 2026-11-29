---
"crossrepo": minor
---

Add project profiles. A `profiles.<name>` key in the config holds the same keys as `project`: the 4 hook lists and `vars`. `xr project create --profile <name>` puts that profile on top of `project`: profile `vars` merge over `project.vars`, and a hook list that the profile sets replaces the `project` list. The project record saves the name as `profile:`, and `xr project remove` uses that profile. An unknown name is the new error `profile-not-found`; in `xr project remove` it is a warning, and the `project` hooks run. A `CROSSREPO_` name in the `vars` of the profile in use is `reserved-var-name`; a bad name in another profile blocks nothing, and `xr codebase doctor` reports every profile.
