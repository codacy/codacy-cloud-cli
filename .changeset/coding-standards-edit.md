---
"@codacy/codacy-cloud-cli": minor
---

`standard` can now edit the tools and patterns of a coding standard. `--enable-tool`, `--disable-tool`, `--enable-pattern` and `--disable-pattern` turn them on and off, and `--parameter` sets a pattern's parameters. The command shows what will change, including the repositories that Codacy unlinks, and asks before it does it. An edited coding standard gets a new ID, which the command prints. Codacy deletes the coding standard's other drafts in an edit, so the command stops if it finds one, unless you add `--discard-drafts`.
