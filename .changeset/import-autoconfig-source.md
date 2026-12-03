---
"@codacy/codacy-cloud-cli": minor
---

`tools --import --source autoconfig` records the imported ignore rules as added by auto-configuration. The import also skips `exclude` patterns that Codacy's default ignores already cover, instead of adding them as duplicate rules.
