# `tools`, `tool`, `patterns`, `pattern` Commands Spec

**Status:** ✅ Done (2026-02-25)

---

# `tools` Command

## Purpose

List all tools available for a repository and their status (enabled/disabled, configuration file usage).

## Usage

```
codacy tools <provider> <organization> <repository>
codacy tools gh my-org my-repo --output json
```

## API Endpoints

- [`listRepositoryTools`](https://api.codacy.com/api/api-docs#listrepositorytools) — `AnalysisService.listRepositoryTools(provider, org, repo)`

## Output

Two groups separated by headers: "✅ Enabled tools (N)" and "❌ Disabled tools (N)".

Each group is a columnar table with columns:

| Column | Notes |
|---|---|
| Tool | Tool name |
| Config File | `Applied` / `Available` / `—` |
| Via Standard | Coding standard name(s), or `Overwritten by file` if config file is used, or `—` |
| Notes | `Client-side tool` if applicable, otherwise `—` |

## Import (`--import [path]`)

Applies a `codacy.config.json` (default `.codacy/codacy.config.json`) to the repository: its tools and patterns, and,
since OD-1268, its `exclude` patterns as ignore rules. `-y` skips the confirmation, `--force` unlinks coding standards
first, and `--dry-run` prints the whole preview (tools and ignore rules) and exits without asking or writing, and
`--source <user|autoconfig>` says who the ignore rules are recorded as added by, and `--ignore-rules-report <file>`
also writes the ignore rules result as JSON. All three are refused without `--import`.

### `exclude` becomes ignore rules

Code in `src/utils/import-ignore-rules.ts`.

- The global `exclude` becomes rules for every tool. A tool's `exclude` becomes rules for that tool. The same pattern on
  several tools becomes one rule with all of them, because the API refuses a second rule with the same path and type
  whatever its tools. A tool pattern that is also global stays global only.
- A literal path with a `/` (no unescaped glob character, no leading `!`, `#` or `/`, no empty, `.` or `..` segment) is
  sent as a `file` rule with its backslash escapes removed, so `pages/\[id\].tsx` becomes `pages/[id].tsx`, the way
  stored single-file rules look. Everything else is sent as a `glob`, as written. A literal without `/`, like
  `README.md`, stays a `glob`, because the Analysis CLI matches it in every folder.
- Rules go 100 per request, global rules first, in file order. By default they are recorded with source `user` and
  reason "Imported from <config file name>". With `--source autoconfig` they get source `autoconfig` and reason
  "Auto-configuration". The auto-configuration skill passes it wherever it runs, and the source says who picked the
  paths, not where the command ran.
- Patterns that Codacy's default ignores already cover aren't sent, because defaults aren't stored and the API would
  add them as duplicates. `init --auto` writes the defaults into `exclude` as ordinary globs (`node_modules/**`,
  `**/dist/**`, `*.min.js`, escaped literal paths), so the check is on what a pattern matches, not on its text. A
  pattern is covered when a literal folder segment ends with a default folder name, or its basename (`*S` or a literal
  `S`) ends with a default file ending. The lists mirror foundation's `CodacyDefaultIgnores`. They're counted in one
  dim line, "N already ignored by Codacy's defaults".
- The CLI skips two kinds of pattern itself. Patterns of a tool that isn't on Codacy, and patterns with a leading `/`,
  which the API would strip (so `/vendor/**` would ignore the root `vendor` folder in the cloud) while the Analysis CLI
  matches nothing for them.
- Before it sends anything, the import reads the stored rules once (`listRepositoryIgnoreRules`, every page, defaults
  left out) and compares each planned rule with the stored rule of the same path and type, the API's key. A stored rule
  for every tool, or for all the planned tools, covers it: it isn't sent and counts as already on Codacy. Otherwise it
  isn't sent either, and is listed as not imported with the tools left out and the stored rule's tools (code
  `AlreadyIgnored`), because the API would refuse it as `AlreadyExists` whatever its tools. A failed read stops the
  import with an error before any change. With a configuration file the stored rules are inactive, so they aren't
  compared and the 409 below decides.
- That list includes the organization's rules (`scope` `organization`). One that covers the planned rule counts as already
  on Codacy, "added by the organization". One that doesn't cover all its tools is ignored and the rule is sent, because
  the API only answers `AlreadyExists` for the repository's own rules. A path the API refuses as
  `CoveredByOrganizationRule` (for example a file an organization `*.snap` matches) is listed under "N already ignored by
  an organization rule.", not as a conflict, since there is nothing to fix.
- A planned rule that a broader rule covers isn't sent (A1). The broader rule's path is `<dir>/**` with a literal,
  non-empty `<dir>`, the planned path starts with `<dir>/`, and the broader rule is for every tool or for all the
  planned tools. It is a stored rule (defaults keep their own line), or another rule of the same import that the
  `dryRun` request accepted, so a refused rule covers nothing. Listed under "N already covered by a broader rule." as
  `<pattern>   <tools>   covered by <broader path>`, or `covered by the organization rule <broader path>`.
- Everything else is judged by the API. The preview sends every batch with `dryRun=true` and prints how many rules
  would be added, how many are already on Codacy, and a table of every pattern that won't be imported with its reason.
  The import prints the same after the real request.
- Under each count it prints one indented line per rule, columns aligned: the pattern and its tools ("every tool" or
  names) for the added rules; the pattern, the stored rule's tools and who added it for the rules already on Codacy
  (`user`, `auto-configuration` for source `autoconfig` with reason "Auto-configuration", `autoconfig (other)` for
  any other autoconfig reason, `unknown` for a rule the API reports as `AlreadyExists`); each pattern the defaults
  cover. With `--source autoconfig` it also lists the stored auto-configuration rules this import doesn't plan, under
  "N other ignore rules from auto-configuration:", and reads them even for a config without `exclude`.
- A dry run checks each batch against the stored rules only, so with more than 100 patterns a limit can show up one
  batch late.
- A 409 means the repository has a Codacy configuration file, which decides the ignores. The rules step stops with one
  yellow line, still lists the patterns the defaults cover (they apply with the file too) and the skipped ones, and the
  tools are still imported.
- A batch that fails otherwise counts as an import error, and the next batch is still sent.
- The import only adds. It never deletes a cloud rule the config doesn't list, and never changes the tools of an
  existing rule.
- A config without `exclude` makes no ignore rules call and prints nothing about them, except with `--source
  autoconfig`, which reads the stored rules to list the earlier auto-configuration ones.

### `--ignore-rules-report <file>`

Writes the ignore rules outcome as pretty JSON (overwrites, creates no folder), in a dry run after the `dryRun` request
and in a real run after the real request, also when the tools import had errors. Not written when the command fails
before. Keys, always present: `dryRun`; `configurationFile`; `wouldAdd` (dry run only, `{path, tools}`);
`pathChanges` (rules auto-configuration owns now: the real request's added rules, the already-on-Codacy rows added by
auto-configuration, and the other auto-configuration rules with reason "Added by an earlier auto-configuration run.";
`[]` with a configuration file); `conflicts` (`{toolName, conflict, paths, reason}`, one item per conflict, tool and
reason, `toolName` `""` for every tool, conflict `AlreadyExists` / `LimitReached` / `InvalidPattern` /
`ConfigurationFile`); `fixable` (`{pattern, tools, reason}` for a leading `/` or a tool that isn't on Codacy). `tools` are
tool names, `[]` for every tool. Rows already on Codacy by someone else, covered by defaults, by a broader rule or by an
organization rule are text only.

API: [`listRepositoryIgnoreRules`](https://api.codacy.com/api/api-docs#listrepositoryignorerules) for the stored
rules, and [`addRepositoryIgnoreRules`](https://api.codacy.com/api/api-docs#addrepositoryignorerules), with `dryRun`
for the preview.

## Tests

File: `src/commands/tools.test.ts` — 6 tests.

---

# `tool` Command

## Purpose

Enable, disable, or configure a specific tool for a repository.

## Usage

```
codacy tool <provider> <organization> <repository> <toolName> --enable
codacy tool <provider> <organization> <repository> <toolName> --disable
codacy tool <provider> <organization> <repository> <toolName> --configuration-file true
```

## Options

| Option | Short | Description |
|---|---|---|
| `--enable` | `-e` | Enable the tool |
| `--disable` | `-d` | Disable the tool |
| `--configuration-file <true/false>` | `-c` | Use or stop using the tool's configuration file |

## API Endpoints

1. [`listRepositoryTools`](https://api.codacy.com/api/api-docs#listrepositorytools) — to resolve tool name to UUID
2. [`configureTool`](https://api.codacy.com/api/api-docs#configuretool) — `AnalysisService.configureTool(provider, org, repo, toolUuid, body)`

## Tool name matching

The API requires a tool UUID. Tool name matching uses best-match logic (implemented in `findToolByName` in `utils/formatting.ts`):
1. Exact match (case-insensitive, hyphens treated as spaces)
2. Tool name starts with input + space (e.g. `jackson` → "Jackson Linter")
3. Any prefix match — shortest wins

To match a tool with spaces in the name, replace spaces with hyphens (e.g. `eslint-(deprecated)` → "ESLint (deprecated)").

## Output

On success: confirmation message per action taken (e.g. "✓ ESLint enabled."). On failure: error from API.

## Tests

File: `src/commands/tool.test.ts` — 9 tests.

---

# `patterns` Command

## Purpose

List patterns for a specific tool in a repository, with optional filters. Also supports bulk enabling/disabling matching patterns.

## Configuration file guard

Before listing or bulk-updating, the tool's `settings.usesConfigurationFile` is
checked. When the tool is driven by a local configuration file its patterns are
overwritten and the API can't list or change them:

- **List mode**: prints `<tool> is using a local configuration file.` and skips
  the pattern fetch (exit 0). With `--output json` it emits
  `{ "tool": "<name>", "usesConfigurationFile": true, "patterns": [] }`.
- **Bulk mode** (`--enable-all` / `--disable-all`): fails with `Tool uses a
  local configuration file, can't be updated.` and exits 1.

## Usage

```
codacy patterns <provider> <organization> <repository> <toolName>
codacy patterns gh my-org my-repo eslint --severities Critical,High --enabled
codacy patterns gh my-org my-repo eslint --output json
codacy patterns gh my-org my-repo eslint --matches-stack
codacy patterns gh my-org my-repo eslint --matches-stack false
codacy patterns gh my-org my-repo eslint --enable-all --categories Security
codacy patterns gh my-org my-repo eslint --disable-all --severities Minor
```

## Options

| Option | Short | Description |
|---|---|---|
| `--languages <languages>` | `-l` | Comma-separated language names |
| `--categories <categories>` | `-C` | Comma-separated category names |
| `--severities <severities>` | `-s` | Comma-separated severity levels |
| `--tags <tags>` | `-t` | Comma-separated tag names |
| `--search <term>` | `-q` | Search term |
| `--enabled` | `-e` | Show only enabled patterns (list mode only) |
| `--disabled` | `-D` | Show only disabled patterns (list mode only) |
| `--recommended` | `-r` | Show only recommended patterns |
| `--matches-stack [value]` | `-k` | Filter by whether patterns match the repository stack. Tri-state: the bare flag or `true` sends `matchesStack=true`, `false` sends `matchesStack=false`, omitting it sends nothing. Any other value is **rejected** — see below |
| `--enable-all` | `-E` | Bulk enable matching patterns |
| `--disable-all` | `-X` | Bulk disable matching patterns |

## API Endpoints

1. [`listRepositoryTools`](https://api.codacy.com/api/api-docs#listrepositorytools) — to resolve tool name to UUID
2. [`listRepositoryToolPatterns`](https://api.codacy.com/api/api-docs#listrepositorytoolpatterns) — list mode
3. [`updateRepositoryToolPatterns`](https://api.codacy.com/api/api-docs#updaterepositorytoolpatterns) — bulk update mode (`--enable-all` / `--disable-all`)
4. [`toolPatternsOverview`](https://api.codacy.com/api/api-docs#toolpatternsoverview) — fetched after bulk update to show summary counts

## Modes

### List mode (default)

Card-style format, sorted by severity (Critical > High > Medium > Minor), then recommended (true first), then title alphabetically:

```
────────────────────────────────────────
{✅/❌} {Title} ({id dimmed}) | {Recommended? in purple}
   {Severity colored} | {Category} {SubCategory?} | {Languages} | {Tags}
   {Description}

   Why? {Rationale}
   How to fix? {Solution}

   Parameters:        ← only when enabled and parameters are set
     - {name} = {value}
────────────────────────────────────────
```

Shows pagination warning if more than 100 results exist.

### Bulk update mode (`--enable-all` / `--disable-all`)

Enables or disables all patterns matching the applied filters (languages, categories, severities, tags, search, recommended, matches-stack). The `--enabled`/`--disabled` filter is not used in bulk update mode since it would be redundant. `--enable-all` and `--disable-all` are mutually exclusive.

After the update, fetches the tool patterns overview and shows a summary. The
overview call deliberately carries **no** filters — including `--matches-stack`
— because the counts describe the whole tool, not the updated subset:
```
✔ Enabled matching ESLint patterns. 120/200 patterns now enabled.
```

## Tests

### Why `--matches-stack` parses strictly

Commander's optional-value syntax (`[value]`) greedily consumes the next token,
including one meant as a positional. With a lax parser,

```
codacy patterns gh my-org my-repo --matches-stack eslint
```

sets `matchesStack=true` and silently swallows `eslint`, so the command then
fails with `Ambiguous arguments for 'patterns'. Expected 1 or 4 positional
arguments, got 3.` — which never mentions the flag that ate the tool name.

`strictBooleanOption()` (`utils/options.ts`) therefore accepts only `true` or
`false` and rejects anything else up front:

```
error: option '-k, --matches-stack [value]' argument 'eslint' is invalid.
expected "true" or "false". If "eslint" was meant as an argument, place it
before --matches-stack, or pass --matches-stack on its own to mean true.
```

> ⚠️ `issues --false-positives [value]` still uses the lax `parseBooleanOption`
> and has the same swallow hazard. Left as-is to keep this change in scope —
> worth switching to `strictBooleanOption` in a follow-up.

File: `src/commands/patterns.test.ts` — 36 tests.

---

# `pattern` Command

## Purpose

Show a single pattern's information, or enable, disable, or set parameters for it.

## Usage

```
codacy pattern <provider> <organization> <repository> <toolName> <patternId>            # show info
codacy pattern <provider> <organization> <repository> <toolName> <patternId> --enable
codacy pattern <provider> <organization> <repository> <toolName> <patternId> --disable
codacy pattern <provider> <organization> <repository> <toolName> <patternId> --parameter maxParams=3
```

## Options

| Option | Short | Description |
|---|---|---|
| `--enable` | `-e` | Enable the pattern |
| `--disable` | `-d` | Disable the pattern |
| `--parameter <name=value>` | `-p` | Set a parameter (repeatable) |

## Modes

- **Info mode** (default — no action flag): renders the pattern using the same
  card format as the `patterns` command (`printPatternCard`). Supports
  `--output json` (single object via `PATTERN_JSON_FIELDS`).
- **Modify mode** (`--enable` / `--disable` / `--parameter`): updates the pattern.

There is **no endpoint to fetch a single pattern at repository level**, so both
modes call `listRepositoryToolPatterns` with `search=<patternId>` and keep only
the **exact** ID match (the search is fuzzy and can return near-matches).

## Guards (modify mode)

Before changing a pattern, two conditions are checked. Either one prints the
reason and exits 1 without calling `configureTool`:

- **Local configuration file** (`tool.settings.usesConfigurationFile`): `Tool
  uses a local configuration file, can't be updated.` (In info mode this prints
  `<tool> is using a local configuration file.` and exits 0 — patterns aren't
  fetched.)
- **Coding-standard enforcement** (the matched pattern's `enabledBy` is
  non-empty): `Pattern enforced by <names> coding standard(s), can't be
  modified.`

## API Endpoints

1. [`listRepositoryTools`](https://api.codacy.com/api/api-docs#listrepositorytools) — to resolve tool name to UUID (and read `usesConfigurationFile`)
2. [`listRepositoryToolPatterns`](https://api.codacy.com/api/api-docs#listrepositorytoolpatterns) — `search=<patternId>`, to fetch the pattern's current state and `enabledBy` (skipped only when the tool uses a configuration file)
3. [`configureTool`](https://api.codacy.com/api/api-docs#configuretool) — with a single-pattern `patterns` array in the body (modify mode only)

## Output

Info mode: the pattern card (or JSON). Modify mode: confirmation message per
action taken. On failure or refusal: a reason message.

## Tests

File: `src/commands/pattern.test.ts` — 15 tests.
