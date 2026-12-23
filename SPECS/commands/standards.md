# `standards` / `standard`

Status: ✅ List, show, create, link, set default, edit, and delete done — [OD-1563](https://linear.app/codacy/issue/OD-1563)

An organization's coding standards. Until these commands, the CLI could only link
a standard to a repository or unlink it (`repository --link-standard <id>`), and
nothing could list the IDs. `standards` is read-only. `standard` can create a
standard, link and unlink repositories, change the default setting, edit tools,
patterns, the name and languages, and delete a standard.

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
| `listTools` | `standard`, for tool names. In an edit also for languages, prefixes and what is on by default |
| `listOrganizationRepositories` | `standard --link-repos` / `--unlink-repos`, with `filter=AllSynced`, one search per name (10 at a time). An edit: with the languages of the standard, until every linked repository is found |
| `applyCodingStandardToRepositories` | `standard --link-repos` / `--unlink-repos`, one request for both lists |
| `setDefaultCodingStandard` | `standard --set-default` / `--unset-default` |
| `getPattern` | an edit, for a pattern that is newer than the standard |
| `createCodingStandard` | an edit, with `sourceCodingStandard`: copies the standard to a draft. `--create` with `--languages` or `--from-repository`: makes the draft of the new standard |
| `duplicateCodingStandard` | `standard --create --from-standard` |
| `getRepository`, `listRepositoryTools` | `standard --create --from-repository` |
| `updateCodingStandardToolConfiguration` | an edit, once per changed tool. Drafts only |
| `promoteDraftCodingStandard` | an edit and `--create`: publishes the draft |
| `getCodingStandard`, `deleteCodingStandard` | an edit or `--create` that failed: checks if the draft is live, and deletes it if not. `--delete` uses both too |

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

## `standard <provider> <organization> [standard]` (alias `std`)

`[standard]` is a name or an ID. Every use needs it, except `--create`.

| Option | Description |
|---|---|
| `-t, --tool <tool>` | list the patterns this tool has enabled (tool name or UUID) |
| `-e, --enable-tools <tools>` | turn on these tools (comma-separated names or UUIDs, repeatable) |
| `-d, --disable-tools <tools>` | turn off these tools |
| `-E, --enable-patterns <patterns>` | turn on these patterns (comma-separated IDs, repeatable) |
| `-D, --disable-patterns <patterns>` | turn off these patterns |
| `-p, --parameter <name=value>` | set a parameter of the one pattern in `--enable-patterns` (repeatable) |
| `-c, --create <name>` | create a standard (1 to 128 characters). Needs exactly one of the next two flags or `--languages` |
| `-r, --from-repository <repository>` | with `--create`: copy the languages, tools and patterns of this repository |
| `-f, --from-standard <standard>` | with `--create`: copy this standard (name or ID) |
| `-n, --rename <name>` | change the name (1 to 128 characters) |
| `-l, --languages <languages>` | set the languages, replacing the current ones (comma-separated, repeatable). With `--create`: start with Codacy's defaults for them |
| `-L, --link-repos <repositories>` | link these repositories (comma-separated names, repeatable) |
| `-K, --unlink-repos <repositories>` | unlink these repositories (comma-separated names, repeatable) |
| `-S, --set-default` | apply the standard to repositories added from now on |
| `-U, --unset-default` | stop applying it to repositories added from now on |
| `-x, --delete` | delete the standard permanently, and its drafts. A draft can be deleted too |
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

### Linking repositories and the default setting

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

### Editing

Codacy can't change a live standard. `applyEdit` copies it to a draft, changes the
draft, reads it back and publishes it. **Publishing replaces the live standard, so
the ID changes.** The command prints the new one.

The flags can be combined, and all of them go into one publish. They can't be
combined with the repository and default flags, which keep the ID.

**The preview is made without a draft**, so `--dry-run` writes nothing. It shows
two things that Codacy does by itself in every draft:

- **It adds the tools that are newer than the standard, and turns on the ones that
  are on by default.** The edit turns them off again, unless the user asked for
  them, and lists them as "New tools that stay off". The standard now has an entry
  for them. Before, it had none.
- **It drops the repositories that have none of the standard's languages.** They
  are listed under "Unlink". The CLI doesn't link them again: the app links only
  repositories with one of the languages too.

Both predictions were compared with an existing draft in a production organization
and were equal (58 to 63 tools, 160 to 158 repositories).

**Codacy answers 204 to a change that it ignores.** So the plan checks these first,
and `checkDraft` reads the draft back before the publish:

- An unknown pattern, parameter or tool is an error.
- So is a tool that supports none of the standard's languages.
- A pattern change needs its tool to be on, before or in the same command. The
  patterns of a tool that is off don't run. The app has the same rule.
- A pattern or a whole tool can be newer than the standard. Only the draft has it,
  and the app edits the draft. The plan has no draft, so it reads the pattern from
  the platform (`getPattern`). It starts off in a tool that the standard has, and in
  its default state in a new tool.

The user doesn't have to name the tool of a pattern. Pattern IDs are unique across
tools (25,713 checked), and most start with the tool's `prefix`. Tools without a
prefix are searched one by one.

There is no command that lists every pattern of a standard. The help shows
the commands that print pattern IDs (`standard --tool`, `patterns` and `issue`), and
the "not found" error points to the help.

**The name and languages are set when the draft is made**, so they need no request of
their own.

- **`--languages` replaces the list.** Most standards made in the app cover 57 or 58
  languages, so to add one to those the user has to name them all.
- **Adding a language turns on its default tools**, as in the app. They are listed
  under "Add tools". `--disable-tools` in the same command keeps one off. Other tools
  that are newer than the standard still stay off.
- **Removing a language removes the tools that support none of the others**, with
  their settings, and unlinks the repositories that have none of them. Both are
  listed.
- Languages match without case. The valid ones are those of the tool catalog (the
  same 43 as `/languages/tools`), and those the standard already has. Older standards
  have languages that no tool supports now, such as HTML.
- The API refuses a name that another live standard has, and doesn't look at case.
  The plan checks it first, so a dry run finds it too.
- The languages of a compliance standard can't change. Its name can.

**Someone else can change the standard during the edit.** Codacy copies the links
when it makes the draft, and publishing doesn't merge later ones. `checkDraft`
compares the draft with the live standard just before the publish, and stops if a
repository would be unlinked or linked again without the preview showing it. The app doesn't check this. A change
in the moment between the check and the publish is still lost: only the API can
prevent that.

**Open drafts get a warning before the question.** Publishing deletes every draft
made from the same standard, also other people's. The app doesn't mention this. The
API doesn't say which standard a draft came from, so the warning goes by name: a
renamed draft is missed. It says "will delete" because Codacy refuses a new draft
with the name of a live standard, unless the draft comes from that standard. A
draft made before the standard was published is the rare exception. With
`-y` the warning is printed and the edit continues. JSON has the IDs in `draftIds`.

**A compliance standard (the AI policy) only takes parameters.** Codacy decides what
is on. The request must leave out every `enabled` field, or the API answers 500.

**After an error:**

| When | What happens |
|---|---|
| Making the draft answers 409 | The name is in use. With `--rename`, the API's reason is printed. Without it, someone else just published an update, or two live standards share the name, and the error says so |
| Making the draft answers 5xx, or nothing | Codacy may have left a draft. The error says how to check |
| Before the publish | The draft is deleted. The live standard wasn't touched |
| The publish answers with an error, or nothing | The standard is read again. If it is live, the publish worked and the command succeeds |
| It is still a draft after a 4xx | The draft is deleted |
| It is still a draft after a 5xx or nothing, or it can't be read | Nothing is deleted, because the publish can still be running. The error says how to check |
| The draft is gone (404) | Someone else published another draft of the same standard, which deletes this one. The error says to run the command again |

### Creating

`--create` takes the new name and one starting point. It can be combined with
`--link-repos`, `--set-default`, `--dry-run` and `-y`. Every other change is an edit
of the new standard, in a second command. The preview lists the languages and the
tools that will be on, and writes nothing.

| Starting point | What the standard gets | How |
|---|---|---|
| `--languages` | Codacy's default tools and patterns for the languages | draft, publish |
| `--from-repository` | The repository's languages, tools and patterns | draft with `sourceRepository`, publish |
| `--from-standard` | The languages, tools and patterns of the standard. No repositories, not default | duplicate, then rename through an edit |

There are no preset levels like in the app. A standard made that way has an entry
for every tool in every language, so it controls tools that the user never chose.

- **`--from-repository` refuses a repository that follows a standard.** Codacy copies
  the repository's own settings and ignores what comes from its standards
  (`getToolStatusFromProjectSettings` in the engine). The copy would differ from what
  the repository uses. The error names the standards that can be copied instead.
- **The repository is looked up first.** The API answers an unknown one with a
  standard that has the defaults, and no error.
- **A tool's configuration file isn't copied.** The preview lists the tools that use one.
- **`--from-standard` can't use `sourceCodingStandard`.** Publishing that draft would
  replace the original. `duplicateCodingStandard` makes a live copy named "Copy of ...",
  and `applyEdit` renames it. The edit also keeps off the tools that are newer than the
  original. So the copy is live under the other name for a moment, without repositories.
- A compliance standard can't be copied: an organization has one of each type.
- A name in use is refused in a dry run too. The limit of standards isn't in the API,
  so only the real command finds it. Nor does a dry run with `--languages` find out that
  a member may not create standards, because everything it reads needs only Read.

Repositories and the default setting are sent after the publish, to the live standard,
so Codacy reports the repositories that it couldn't link.

**After an error:**

| When | What happens |
|---|---|
| Codacy refuses to make the draft or the copy (4xx) | Nothing was made. The API's reason is printed |
| Making the draft or the copy answers 5xx, or nothing | Codacy may have left one. The error says how to check |
| The publish fails | As in an edit (`publishDraft`) |
| The rename of a copy fails | The copy stays under the name Codacy gave it, as in the app. The error gives its name and ID, and the command that finishes the rename |
| A failure after Codacy made something, with `--link-repos` or `--set-default` | Those steps are skipped. The error ends with "Not done either" and lists them |
| Linking or the default setting fails | The standard stays. The error gives its ID and says what is missing |

### Deleting

`--delete` works on a live standard or a draft, and only with `--dry-run` and `-y`.
The short flag is `-x`, because `-D` turns off patterns here.

- The preview lists the linked repositories. They go back to their own settings for
  the tools that no other standard covers. The app says the same.
- **Deleting a live standard deletes the drafts made from it**, also other people's
  (`ON DELETE CASCADE` on `source_standard_id`). The app doesn't mention this. The
  command warns as in an edit, and matches the drafts by name for the same reason. It can miss
  a renamed draft, so the preview always says that the drafts go too.
- **A draft is read again just before the delete.** Publishing keeps the ID, so it can be
  a live standard by the time the user says yes. The command then stops.
- Deleting a draft changes nothing else. The app doesn't show drafts, so this is the
  way to remove one.
- The repositories are read before the question. That call needs Write, so a member
  gets the API's message first.
- A 4xx passes on the API's reason. After a 5xx or no answer, the standard can be gone,
  so the error says how to check.

### Finding a standard

1. A number that is the ID of a standard, live or draft.
2. The full name, ignoring case. A live standard wins over drafts.
3. A name that several live standards share, or only several drafts share, is an
   error that lists the IDs.

Names matter because an edited standard gets a new ID.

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
- `standard` with an edit: `{ standard: { id, name }, dryRun, applied, changes, unchanged, repositories, unlinkedRepositories, keptOff, addedTools, removedTools, draftIds, newId?, aborted? }`.
  `changes` and `unchanged` have `tools` (`{ uuid, name, enabled }`) and `patterns`
  (`{ id, toolUuid, tool, enabled?, parameters? }`), and with those flags `name` and
  `languages` (`{ add, remove }`). `standard.id` is the old ID and
  `newId` the one to use after the update.
- `standard --delete`: `{ standard: { id, name }, dryRun, applied, isDraft, isDefault, repositories, draftIds, aborted? }`.
  For a draft, `repositories` are the ones it would have after a publish.
- `standard --create`: `{ standard: { name }, dryRun, applied, source, languages, tools, repositories, isDefault, newId?, failed?, aborted? }`.
  `source` has `repository` or `standardId`, and is empty with `--languages`. `tools` has
  `{ uuid, name }` for the tools that are on.

## Tests

`standards.test.ts` (10) + `standard.test.ts` (54) + `standard-edit.test.ts` (78) +
`standard-create.test.ts` (45) + `standard-delete.test.ts` (23) +
`coding-standards.test.ts` (11) + 6 refusal cases in
`repository-token-refusals.test.ts` = 227. `standard-edit.test.ts` and
`standard-create.test.ts` run against a fake that keeps state and copies what Codacy
does by itself in a draft.
