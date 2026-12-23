# `standards` / `standard`

Status: ✅ List, show, link and set default done — [OD-1563](https://linear.app/codacy/issue/OD-1563)

An organization's coding standards. Until these commands, the CLI could only link
a standard to a repository or unlink it (`repository --link-standard <id>`), and
nothing could list the IDs. `standards` is read-only. `standard` can link and
unlink repositories and change the default setting. Editing tools and patterns
comes in later pull requests of OD-1563.

## API

All operations are in the generated client. No operation is on the
repository-token whitelist, so both commands call `resolveAccountAuth`.

| operationId | Used by |
|---|---|
| `listCodingStandards` | both commands. One request, no pages, live standards and drafts together |
| `listCodingStandardTools` | `standard`. Returns every tool with `isEnabled`, without names |
| `codingStandardToolPatternsOverview` | `standard`, once per enabled tool (10 at a time) |
| `listCodingStandardRepositories` | `standard` (every page) |
| `listCodingStandardPatterns` | `standard --tool` (every page, `enabled=true`) |
| `listTools` | `standard`, for tool names |
| `listOrganizationRepositories` | `standard --link-repos` / `--unlink-repos`, with `filter=AllSynced`, one search per name (10 at a time) |
| `applyCodingStandardToRepositories` | `standard --link-repos` / `--unlink-repos`, one request for both lists |
| `setDefaultCodingStandard` | `standard --set-default` / `--unset-default` |

## `standards <provider> <organization>` (alias `stds`)

| Option | Description |
|---|---|
| `-d, --drafts` | list the drafts instead of the live standards |

Columns: ID, Name, Default, Languages, Tools, Patterns, Repositories, Drafts.
Default standards come first, then the API order (newest first). With `--drafts`
there is no Drafts column.

**Drafts are left out by default, and the output says how many.** Codacy keeps
every unfinished draft, so an organization can have many more drafts than live
standards (69 and 10 in one test organization).

**The Drafts column matches by name.** The API doesn't say which standard a draft
was copied from. A renamed draft is therefore not counted, and an unrelated draft
with the same name is.

**The Patterns column can be higher than the sum in `standard`.** The list
endpoint counts every enabled pattern stored in the standard, the number the app
shows too. The per-tool overview returns only the patterns it can list. In a test
organization, 8 of 10 standards had equal numbers and two old ones differed
(1,775 against 1,772, and 2,771 against 2,704). Don't "fix" this in the CLI.

## `standard <provider> <organization> <standard>` (alias `std`)

`<standard>` is a name or an ID.

| Option | Description |
|---|---|
| `-t, --tool <tool>` | list the patterns this tool has enabled (tool name or UUID) |
| `-L, --link-repos <repositories>` | link these repositories (comma-separated names, repeatable) |
| `-K, --unlink-repos <repositories>` | unlink these repositories (comma-separated names, repeatable) |
| `-S, --set-default` | apply the standard to repositories added from now on |
| `-U, --unset-default` | stop applying it to repositories added from now on |
| `--dry-run` | show what would change, change nothing |
| `-y, --skip-confirmation` | skip the confirmation prompt |

Without options it shows the languages, linked repositories, drafts with the same
name, and the enabled tools with `<enabled> of <total>` patterns. Language and
repository names are cut after 10 on screen. JSON has all of them.

With `--tool` it prints the same pattern cards as `patterns`. A tool that is off
in the standard gets one line and no pattern request.

**An organization member without Write gets a partial view.** Listing the
standards and `codingStandardToolPatternsOverview` need organization Read. The
tools, repositories and patterns of a standard need Write. On a 403, `standard`
shows the counts from the list instead of the names, says so, and exits 0. Any
other error still fails the command. `--tool` has nothing to fall back to, so it
prints the API's message.

### Changing a standard

One command can link, unlink and change the default setting. It works in this
order:

1. Find the standard. A draft is refused: its links do nothing until someone
   publishes it.
2. Look up every repository name. Unknown names are an error that lists all of
   them. Names are case-sensitive, as in the API. The API also refuses unknown
   names, but only on the real update, so a dry run has to check them itself.
   The check uses `listOrganizationRepositories` with `AllSynced`, as the app's
   repository picker does. `getRepository` answers 404 to organization managers
   for repositories they can't open on the Git provider, although they can link
   them. The standard's own repositories are read first: that call answers 403 to
   members, and the search only answers "Resource not found".
3. Compare with what is in place. Only real changes are sent. The rest is shown
   as "Already linked", "Not linked" and so on. If nothing is left, the command
   stops there and exits 0.
4. Print the plan with every repository name, then ask. `--dry-run` stops before
   the question. With `--output json` the plan goes to stderr, next to the
   question. Without a terminal and without `-y`, the answer is no.
5. Send the repositories, then the default setting. If only the second request
   fails, the error says that the repositories were updated, or names the ones
   that failed.

Repositories that the API returns in `failed` are listed, and the command exits 1.

These changes apply to the live standard directly. They make no draft and the ID
stays the same.

`--set-default` doesn't touch existing repositories, and an organization can have
several default standards. `--dry-run` and `-y` are errors without a change flag,
and so are `--tool` with a change flag, and both default flags together.

### Finding a standard

1. A number that is the ID of a standard, live or draft.
2. The full name, ignoring case. A live standard wins over drafts.
3. A name that several live standards share, or only several drafts share, is an
   error that lists the IDs.

Names matter because an edited standard can get a new ID.

## JSON

- `standards`: an array of `{ id, name, isDraft, isDefault, complianceType?, languages, meta, draftIds }`.
  It holds the same standards as the table, so drafts need `--drafts`.
- `standard`: `{ standard, repositories, tools, unavailable? }`, where `standard` has the fields
  above, `repositories` is every name, and `tools` has
  `{ uuid, name, enabledPatterns, totalPatterns }` for the enabled tools.
  `unavailable` names the parts the account can't read. Those are empty arrays.
- `standard --tool`: `{ standard: { id, name }, tool: { uuid, name, isEnabled }, patterns }`,
  with the pattern fields of `patterns`.
- `standard` with a change: `{ standard: { id, name }, dryRun, applied, changes, unchanged, failed?, aborted? }`.
  `changes` and `unchanged` have `{ link, unlink, isDefault? }`. `isDefault` is
  the value asked for. `failed` is there after an update, `aborted` after a no.

## Tests

`standards.test.ts` (10) + `standard.test.ts` (54) + `coding-standards.test.ts`
(11) + 3 refusal cases in `repository-token-refusals.test.ts` = 78.
