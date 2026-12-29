---
"@codacy/codacy-cloud-cli": minor
---

`ignore-rules` shows whether each rule is set on the repository or on the organization, with a Scope column, a `scope` field in the JSON and a `--scope` filter. `--add` says when an organization rule already ignores the path. `tools --import` no longer treats organization rules as the repository's own: it adds a path when the organization rule for it doesn't cover every tool, and names the organization when it does.
