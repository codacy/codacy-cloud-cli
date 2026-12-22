---
"@codacy/codacy-cloud-cli": minor
---

New `standards` and `standard` commands show an organization's coding standards. `standards` lists the live ones with their languages, tools, patterns, linked repositories and open drafts, and `--drafts` lists the drafts. `standard <name or ID>` shows one coding standard with its languages, linked repositories, and enabled tools with their pattern counts. `standard <name or ID> --tool <tool>` lists the patterns a tool has enabled. Both commands need an account token. Pattern cards, also in `patterns` and `pattern`, now neutralize terminal control characters.
