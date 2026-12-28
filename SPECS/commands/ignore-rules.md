# `ignore-rules` / `ignore-rule`

Status: ✅ Done — [OD-1389](https://linear.app/codacy/issue/OD-1389/cloud-cli-add-crud-ignore-rules-commands). Organization rules: [OD-1476](https://linear.app/codacy/issue/OD-1476).

A repository's ignore rules: the paths and globs Codacy leaves out of analysis,
for every tool or for some. Until these commands, the CLI could only add rules
as a side effect of `tools --import`, and nothing could list, change or delete
them. The skills (OD-1390) need all four to manage what auto-configuration adds.

## API

All five operations are in the generated client from codacy-api 58.24.3
(`RepositoryService`).

| operationId | Method | Used by |
|---|---|---|
| `listRepositoryIgnoreRules` | GET | both commands (every page) |
| `listRepositoryIgnoreRuleTools` | GET | both commands, to name the tools of stored rules |
| `addRepositoryIgnoreRules` | POST | `ignore-rules --add` (1 to 100 rules per request, `dryRun`) |
| `updateRepositoryIgnoreRule` | PATCH | `ignore-rule --tools/--all-tools/--reason` |
| `deleteRepositoryIgnoreRules` | POST | `ignore-rules --delete`, `ignore-rule --delete` (1 to 100 IDs per request) |

`ToolsService.listTools` (unauthenticated) resolves tool names given to
`--tools`, as `issues`, `tool` and `patterns` do.

With `--organization-rules` the same five steps use `IgnoreRulesService`:
`listOrganizationIgnoreRules`, `listOrganizationIgnoreRuleTools`,
`addOrganizationIgnoreRules`, `updateOrganizationIgnoreRule` and
`deleteOrganizationIgnoreRules`.

## Tokens

**On a repository, both token kinds.** All five operations are on the
repository-token whitelist ([repository-tokens.md](../repository-tokens.md)), so
there is no guard. **With `--organization-rules`, account token only.** None of
the organization operations is on the whitelist, so a repository token is refused
before any request and before the git remote is read.

## Organization rules (`-O, --organization-rules`)

Both commands work on the organization's own rules instead of a repository's.
The arguments are then `[provider] [organization]`, plus `<ruleId>` for
`ignore-rule`, and the organization comes from the git remote when left out. A
repository argument is refused, so a command meant for one repository can't
change them all. The flag is explicit because a missing repository already means
"read it from the git remote".

`utils/ignore-rule-target.ts` holds what differs between the two (`RuleTarget`).
Everything below applies to both, except:

- The list has no Scope and Files columns, because every rule has the same scope
  and the API counts files for a repository only. JSON is `{ rules }`, and
  `{ rule }` for `ignore-rule`.
- `--scope`, `--source` and `--sources default` are refused before any request.
  The API takes no source for an organization rule.
- The confirmation says the change affects every repository. After a change, a dim
  line says each repository applies it on its next analysis.
- A configuration file doesn't matter, so there is no warning and no 409.

## `ignore-rules [provider] [organization] [repository]` (alias `igrs`)

| Option | Description |
|---|---|
| `-O, --organization-rules` | work on the organization's rules, see above |
| `-s, --search <text>` | only rules whose path contains this text |
| `-S, --sources <sources>` | comma-separated: `user`, `autoconfig`, `default` |
| `--scope <scope>` | only rules set on the `repository` or on the `organization` |
| `-t, --tools <tools>` | comma-separated tool names or UUIDs. Filters the list (rules for every tool match too), or with `--add` sets the rule's tools |
| `-a, --add <pattern>` | add a rule, repeatable |
| `-T, --type <type>` | with `--add`: `file` or `glob` |
| `-r, --reason <reason>` | with `--add`: the reason Codacy shows |
| `--source <source>` | with `--add`: `user` (default) or `autoconfig` |
| `-D, --delete` | delete the stored rules the filters match. With `--tools`, remove those tools from each rule instead |
| `--dry-run` | with `--add` or `--delete` |
| `-y, --skip-confirmation` | skip the `--delete` prompt |

**List.** Follows the cursor to the last page, since a repository holds a
bounded number of rules, so there is no `--limit` and no pagination warning.
Columns are ID, Path, Type, Tools, Source, Scope, Files, Reason, Added. Tools are named
from `listRepositoryIgnoreRuleTools`, "All" when the rule has none, and the UUID
when Codacy no longer knows the tool. A Files count of 0 is yellow, because the
rule matches nothing. Defaults have no ID and show a dash. A configuration file
gets a yellow warning, since the repository's rules are then inactive.
Organization rules and defaults still apply, except to files in `include_paths`.
`hiddenDefaultsCount` gets a dim line.

The list includes the organization's rules, with `scope` `organization` and no
ID, because they can't be changed from a repository. The API gives Codacy
defaults that scope too, so `--scope organization` returns both. `--sources`
tells them apart. The `ignore-rule <id>` hint shows only when a listed rule has an
ID, and organization rules get a line that points at `--organization-rules`.

JSON is `{ hasCodacyConfigurationFile, hiddenDefaultsCount, rules }`. Each rule
carries `tools: [{ uuid, name }]`, because the API takes UUIDs and people read
names.

**`--add`.** The type is inferred with `toRule` from `import-ignore-rules.ts`,
so a pattern becomes the same rule here as in `tools --import`. A literal path
with a `/` becomes a `file` rule without its escapes, and anything else becomes
a `glob`. `--type` overrides this and sends the pattern as typed. Rules go in
batches of 100. The API answers `AlreadyExists` on path and type alone, whatever
the stored rule's tools, so the CLI then reads the stored rules and compares
tools (`coversTools`). A stored rule that covers every tool asked for leaves the
exit code at 0 and is listed under "N already on Codacy", apart from the refusals. A rule for other tools, or for
some tools when every tool was asked, sets it to 1 and points at
`ignore-rule <id> --tools` or `--all-tools`. So does any other refusal, and an
`AlreadyExists` whose stored rule can't be read. `CoveredByOrganizationRule` (an organization rule already ignores the path for
the same tools) is a refusal like the others: the API's message, exit code 1. A 409 (configuration file) is
an error that points at `exclude_paths`. JSON is `{ dryRun, added, failed }`,
and a failed entry with a stored rule carries `existing` and `covered`.

**`--delete`.** Same split as `issues --ignore` and `image --delete`. The verb is
narrowed by the same filters that narrow the list. Without `--sources` it
fetches only `user` and `autoconfig`, and `--sources default` is refused before
any request, because defaults can't be deleted. It always asks for `scope`
`repository`, and `--scope organization` is refused before any request. Prints the rules, then asks
unless `-y`. A non-TTY stdin declines (`confirmAction`).

With `--tools`, `--delete` stops ignoring the paths for those tools. Each
matching rule loses those tools, and a rule left with none is deleted. A rule
for every tool is left alone and listed, since deleting it would also stop
ignoring the path for the other tools.

Deletes go first in batches of 100, then one update per changed rule. A failure
reports what already changed before the error. JSON is
`{ dryRun, deleted, changed, leftAlone }`, plus `error` on a failure or
`aborted: true` on a declined prompt.

**Empty values.** `--tools` must name at least one tool and `--search` can't be
blank. Either would otherwise drop the filter, and `--delete -y` would take
every stored rule.

**Tool names in output** come from a lookup that falls back to UUIDs when it
fails, so a change that already happened is never reported as a failure.

Refused before any request: `--add` with `--delete`, `--type`/`--reason`/
`--source` without `--add`, `--search`/`--sources`/`--scope` with `--add`, `--dry-run`
without `--add` or `--delete`.

## `ignore-rule [provider] [organization] [repository] <ruleId>` (alias `igr`)

| Option | Description |
|---|---|
| `-O, --organization-rules` | work on a rule of the organization, see above |
| `-t, --tools <tools>` | make the rule apply to these tools only |
| `-A, --all-tools` | make the rule apply to every tool |
| `-r, --reason <reason>` | change the reason |
| `-D, --delete` | delete the rule |
| `-y, --skip-confirmation` | skip the `--delete` prompt |

**Show.** There is no single-rule GET, so it pages the repository's own rules (`user`,
`autoconfig`) and matches the ID. An unknown ID is an error pointing at
`ignore-rules`. JSON is `{ hasCodacyConfigurationFile, rule }`.

**Update.** Any of `--tools`, `--all-tools` and `--reason` makes it an update.
`--all-tools` sends `tools: []`, and an absent field keeps the current value.
A 409 is the configuration file error. JSON is `{ rule }`.

**Delete.** Looks the rule up first. The API silently skips IDs that aren't
rules of the repository, so the lookup turns that into an error, and the prompt
can name the path. JSON is `{ deleted }`, or `{ deleted: null, aborted: true }`.

Refused before any request: `--tools` with `--all-tools`, `--delete` with an
update flag, an ID that isn't a positive integer.

## Tests

`ignore-rules.test.ts` (62), `ignore-rule.test.ts` (21), the token refusals in
`repository-token-refusals.test.ts` (3) and the parsers and
`coversTools` in `utils/ignore-rules.test.ts` (16).
