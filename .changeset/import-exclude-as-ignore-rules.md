---
"@codacy/codacy-cloud-cli": minor
---

`tools --import` now imports the config's `exclude` patterns, global and per tool, as ignore rules on Codacy, and lists every pattern it doesn't import with the reason. New `--dry-run` flag shows the whole import without changing anything.
