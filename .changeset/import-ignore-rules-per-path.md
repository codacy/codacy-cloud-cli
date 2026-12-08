---
"@codacy/codacy-cloud-cli": minor
---

`tools --import` now lists every ignore rule path under its count: the rules added, the rules already on Codacy with their tools and who added them, and the patterns Codacy's defaults cover. It reads the repository's stored rules first, so a path that already has a rule for other tools is reported as not imported instead of as already on Codacy. With `--source autoconfig` it also lists the rules an earlier auto-configuration added that the config no longer has. A path that a broader `dir/**` rule already covers gets no rule and is listed as covered. New `--ignore-rules-report <file>` writes the same ignore rules result as a JSON file, in a dry run and a real run.
