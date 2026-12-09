---
"@codacy/codacy-cloud-cli": minor
---

New `ignore-rules` and `ignore-rule` commands manage a repository's ignore rules. `ignore-rules` lists them with their tools, source, matched files, reason and who added them, filtered by `--search`, `--sources` and `--tools`. `--add <pattern>` adds rules, for every tool or the `--tools` given, with an optional `--reason`, `--source` and `--dry-run`. `--delete` deletes the stored rules that match the filters, after a confirmation. With `--tools`, it removes those tools from each rule instead, deleting rules left with none. `ignore-rule <id>` shows one rule, changes its tools or reason, or deletes it. Both commands work with an account token or a repository token.
