import { Command, InvalidArgumentError } from "commander";
import ora from "ora";
import ansis from "ansis";
import pluralize from "pluralize";
import { repositoryTokenOption, resolveAccountAuth } from "../utils/auth";
import { errorReason, handleError } from "../utils/error";
import {
  createTable,
  getOutputFormat,
  pickDeep,
  printJson,
} from "../utils/output";
import { sanitizeText } from "../utils/sanitize";
import {
  PATTERN_JSON_FIELDS,
  formatExactCount as exact,
  printPatternCards,
} from "../utils/formatting";
import { ToolCatalog, splitList } from "../utils/ignore-rules";
import { parseNameValue } from "../utils/options";
import { mapWithConcurrency } from "../utils/repo-tree";
import {
  ACCOUNT_TOKEN_REASON,
  StandardTool,
  confirmPlan,
  draftsOf,
  fetchStandardPatterns,
  fetchStandardRepositories,
  fetchStandardTools,
  fetchStandards,
  planReporter,
  allNames,
  formatNameList,
  printStandardHeader,
  refuseDraft,
  resolveStandard,
  standardJson,
  withCount,
} from "../utils/coding-standards";
import { editStandard } from "./standard-edit";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { OrganizationService } from "../api/client/services/OrganizationService";
import { ApiError } from "../api/client/core/ApiError";
import type { ConfiguredParameter } from "../api/client/models/ConfiguredParameter";
import type { CodingStandard } from "../api/client/models/CodingStandard";

// Cap on concurrent repository lookups, one per name given.
const LOOKUP_CONCURRENCY = 10;

interface Options {
  tool?: string;
  rename?: string;
  languages?: string[];
  enableTools?: string[];
  disableTools?: string[];
  enablePatterns?: string[];
  disablePatterns?: string[];
  parameter?: ConfiguredParameter[];
  linkRepos?: string[];
  unlinkRepos?: string[];
  setDefault?: boolean;
  unsetDefault?: boolean;
  dryRun?: boolean;
  skipConfirmation?: boolean;
}

/** Commander passes the earlier value when a flag is repeated. */
const listOption =
  (item: string) =>
  (value: string, previous: string[] = []): string[] => {
    const names = splitList(value);
    if (names.length === 0) {
      throw new InvalidArgumentError(`Name at least one ${item}.`);
    }
    return [...previous, ...names];
  };

/** The same limits as Codacy. */
function parseName(value: string): string {
  const name = value.trim();
  if (name.length < 1 || name.length > 128) {
    throw new InvalidArgumentError("A name has 1 to 128 characters.");
  }
  return name;
}

export function registerStandardCommand(program: Command) {
  program
    .command("standard")
    .alias("std")
    .description("Show or edit a coding standard, link or unlink repositories, or set it as default")
    .argument("<provider>", "git provider (gh, gl, or bb)")
    .argument("<organization>", "organization name")
    .argument("<standard>", "coding standard name or ID")
    .option("-t, --tool <tool>", "list the patterns this tool has enabled in the coding standard (tool name or UUID)")
    .option("-e, --enable-tools <tools>", "turn on these tools (comma-separated names or UUIDs)", listOption("tool"))
    .option("-d, --disable-tools <tools>", "turn off these tools (comma-separated names or UUIDs)", listOption("tool"))
    .option("-E, --enable-patterns <patterns>", "turn on these patterns (comma-separated IDs)", listOption("pattern"))
    .option("-D, --disable-patterns <patterns>", "turn off these patterns (comma-separated IDs)", listOption("pattern"))
    .option(
      "-p, --parameter <name=value>",
      "set a parameter of the pattern in --enable-patterns (repeatable)",
      (value: string, previous: ConfiguredParameter[] = []) => [...previous, parseNameValue(value)],
    )
    .option("-n, --rename <name>", "change the name of the coding standard", parseName)
    .option("-l, --languages <languages>", "set the languages, replacing the current ones (comma-separated)", listOption("language"))
    .option("-L, --link-repos <repositories>", "link these repositories to the coding standard (comma-separated names)", listOption("repository"))
    .option("-K, --unlink-repos <repositories>", "unlink these repositories from the coding standard (comma-separated names)", listOption("repository"))
    .option("-S, --set-default", "apply the coding standard to repositories added from now on")
    .option("-U, --unset-default", "stop applying the coding standard to repositories added from now on")
    .option("--dry-run", "show what would change, change nothing")
    .option("-y, --skip-confirmation", "skip the confirmation prompt")
    .addOption(repositoryTokenOption())
    .addHelpText(
      "after",
      `
Examples:
  $ codacy standard gh my-org "Backend"
  $ codacy standard gh my-org 12345
  $ codacy standard gh my-org "Backend" --tool bandit
  $ codacy standard gh my-org "Backend" --output json
  $ codacy standard gh my-org "Backend" --disable-tools pylint --enable-patterns Bandit_B101 --dry-run
  $ codacy standard gh my-org "Backend" --enable-patterns Lizard_nloc-medium --parameter threshold=80
  $ codacy standard gh my-org "Backend" --rename "Services" --languages Python,Go --dry-run
  $ codacy standard gh my-org "Backend" --link-repos api,billing --dry-run
  $ codacy standard gh my-org "Backend" --link-repos api --unlink-repos web
  $ codacy standard gh my-org "Backend" --set-default -y

Find pattern IDs:
  $ codacy standard gh my-org "Backend" --tool bandit             # patterns that are on in the coding standard
  $ codacy patterns gh my-org my-repo bandit --search assert      # all patterns of a tool, through a repository
  $ codacy issue gh my-org my-repo 12345                          # the pattern behind an issue`,
    )
    .action(async function (
      this: Command,
      provider: string,
      organization: string,
      nameOrId: string,
      options: Options,
    ) {
      try {
        rejectIncoherentOptions(options);
        resolveAccountAuth(this, ACCOUNT_TOKEN_REASON);
        const json = getOutputFormat(this) === "json";
        const org = { provider, organization };
        if (isEdit(options)) {
          await editStandard(provider, organization, nameOrId, options, json);
        } else if (isUpdate(options)) {
          await updateStandard(org, nameOrId, options, json);
        } else if (options.tool !== undefined) {
          await showToolPatterns(org, nameOrId, options.tool, json);
        } else {
          await showStandard(org, nameOrId, json);
        }
      } catch (err) {
        handleError(err);
      }
    });
}

const isUpdate = (o: Options): boolean =>
  Boolean(o.linkRepos || o.unlinkRepos || o.setDefault || o.unsetDefault);

const isEdit = (o: Options): boolean =>
  Boolean(
    o.rename || o.languages || o.enableTools || o.disableTools || o.enablePatterns || o.disablePatterns,
  );

function rejectIncoherentEdit(o: Options): void {
  if (o.parameter && new Set(o.enablePatterns).size !== 1) {
    throw new Error("--parameter needs --enable-patterns with one pattern. A pattern that is already on stays on.");
  }
  const names = (o.parameter ?? []).map((p) => p.name);
  const repeated = names.find((name, i) => names.indexOf(name) !== i);
  if (repeated !== undefined) {
    throw new Error(`--parameter sets ${sanitizeText(repeated)} more than once.`);
  }
  // An edit publishes a new version with a new ID. The other changes don't.
  if (isEdit(o) && isUpdate(o)) {
    throw new Error("Change repositories and the default setting in one command, and the rest in another.");
  }
}

function rejectIncoherentOptions(o: Options): void {
  if (o.setDefault && o.unsetDefault) {
    throw new Error("--set-default and --unset-default can't be used together.");
  }
  rejectIncoherentEdit(o);
  const changes = isEdit(o) || isUpdate(o);
  if (changes && o.tool !== undefined) {
    throw new Error("--tool only shows patterns. It can't be combined with a change.");
  }
  if (!changes && (o.dryRun || o.skipConfirmation)) {
    throw new Error(
      `${o.dryRun ? "--dry-run" : "--skip-confirmation"} only applies to a change, such as --enable-tools or --link-repos.`,
    );
  }
}

interface Org {
  provider: string;
  organization: string;
}

/**
 * `undefined` when the account may not read this part. A plain organization
 * member can list the standards, but not their tools and repositories. Any
 * other error still fails the command.
 */
async function unlessForbidden<T>(request: Promise<T>): Promise<T | undefined> {
  try {
    return await request;
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) return undefined;
    throw err;
  }
}

async function showStandard(
  { provider, organization }: Org,
  nameOrId: string,
  json: boolean,
): Promise<void> {
  const spinner = ora("Fetching coding standard...").start();
  const fetchAll = async () => {
    const standards = await fetchStandards(provider, organization);
    const standard = resolveStandard(standards, nameOrId, `codacy standards ${provider} ${organization}`);
    const [tools, repositories] = await Promise.all([
      unlessForbidden(fetchStandardTools(provider, organization, standard.id)),
      unlessForbidden(fetchStandardRepositories(provider, organization, standard.id)),
    ]);
    return { standards, standard, tools, repositories };
  };
  const { standards, standard, tools, repositories } =
    await fetchAll().finally(() => spinner.stop());

  const unavailable = [
    ...(repositories ? [] : ["repositories"]),
    ...(tools ? [] : ["tools"]),
  ];

  if (json) {
    printJson({
      standard: standardJson(standard, standards),
      // Always arrays. `unavailable` tells "none" from "not allowed to look".
      repositories: repositories ?? [],
      tools: tools ?? [],
      unavailable: unavailable.length > 0 ? unavailable : undefined,
    });
    return;
  }

  printStandardHeader(standard);
  printAbout(standard, draftsOf(standard, standards), repositories);
  if (tools) printTools(tools);
  else printToolCounts(standard);
  if (unavailable.length > 0) {
    console.log(
      ansis.dim(`\nYour account doesn't have permissions to see the names of the ${unavailable.join(" and ")} in this coding standard.`),
    );
  }
}

function printAbout(
  standard: CodingStandard,
  drafts: CodingStandard[],
  repositories: string[] | undefined,
): void {
  const table = createTable();
  const languages = [...standard.languages].sort((a, b) => a.localeCompare(b));
  table.push(
    { Languages: withCount(languages) },
    {
      Repositories: repositories
        ? withCount(repositories)
        : exact(standard.meta.linkedRepositoriesCount),
    },
  );
  if (drafts.length > 0) {
    table.push({
      Drafts: `${drafts.length} with the same name (${drafts.length === 1 ? "ID" : "IDs"} ${formatNameList(drafts.map((d) => String(d.id)))})`,
    });
  }
  console.log(table.toString());
}

/** The counts from the list of standards, for an account that can't see the tools. */
function printToolCounts({ meta }: CodingStandard): void {
  const table = createTable();
  table.push(
    { "Enabled tools": exact(meta.enabledToolsCount) },
    { "Enabled patterns": exact(meta.enabledPatternsCount) },
  );
  console.log(`\n${table.toString()}`);
}

function printTools(tools: StandardTool[]): void {
  if (tools.length === 0) {
    console.log(ansis.dim("\nNo tools are enabled in this coding standard."));
    return;
  }
  const table = createTable({ head: ["Enabled tools", "Patterns"] });
  for (const tool of tools) {
    table.push([
      sanitizeText(tool.name),
      `${exact(tool.enabledPatterns)} of ${exact(tool.totalPatterns)}`,
    ]);
  }
  console.log(`\n${table.toString()}`);
  console.log(ansis.dim("\nUse --tool <tool> to list the enabled patterns of a tool."));
}

async function showToolPatterns(
  { provider, organization }: Org,
  nameOrId: string,
  toolInput: string,
  json: boolean,
): Promise<void> {
  const spinner = ora("Fetching patterns...").start();
  const fetchAll = async () => {
    const catalog = new ToolCatalog();
    const [standards, [resolved]] = await Promise.all([
      fetchStandards(provider, organization),
      catalog.resolve([toolInput]),
    ]);
    const standard = resolveStandard(standards, nameOrId, `codacy standards ${provider} ${organization}`);
    const [names, standardTools] = await Promise.all([
      catalog.names(),
      CodingStandardsService.listCodingStandardTools(
        provider,
        organization,
        standard.id,
      ),
    ]);
    // A UUID passes through `resolve` unchecked, so a typo is caught here.
    const uuid = resolved.toLowerCase();
    if (!names.has(uuid) && !standardTools.data.some((t) => t.uuid === uuid)) {
      throw new Error(`Tool "${sanitizeText(toolInput)}" not found.`);
    }
    // A disabled tool keeps its patterns, but none of them run.
    const isEnabled = standardTools.data.some(
      (t) => t.uuid === uuid && t.isEnabled,
    );
    const patterns = isEnabled
      ? await fetchStandardPatterns(provider, organization, standard.id, uuid, { enabled: true })
      : [];
    const tool = { uuid, name: names.get(uuid) ?? uuid, isEnabled };
    return { standard, tool, patterns };
  };
  const { standard, tool, patterns } = await fetchAll().finally(() =>
    spinner.stop(),
  );

  if (json) {
    printJson({
      standard: pickDeep(standard, ["id", "name"]),
      tool,
      patterns: patterns.map((p) => pickDeep(p, PATTERN_JSON_FIELDS)),
    });
    return;
  }

  printStandardHeader(standard);
  const toolName = sanitizeText(tool.name);
  if (!tool.isEnabled) {
    console.log(ansis.dim(`${toolName} is not enabled in this coding standard.`));
    return;
  }
  console.log(
    `${toolName}: ${exact(patterns.length)} enabled ${pluralize("pattern", patterns.length)}\n`,
  );
  printPatternCards(patterns);
}

/** What an update would do, after leaving out what is already in place. */
interface Changes {
  link: string[];
  unlink: string[];
  isDefault?: boolean;
}

async function updateStandard(
  org: Org,
  nameOrId: string,
  options: Options,
  json: boolean,
): Promise<void> {
  const spinner = ora("Checking the changes...").start();
  const { standard, changes, unchanged } = await planUpdate(
    org,
    nameOrId,
    options,
  ).finally(() => spinner.stop());
  const dryRun = Boolean(options.dryRun);
  const isEmpty =
    changes.link.length + changes.unlink.length === 0 &&
    changes.isDefault === undefined;

  const report = planReporter(standard, dryRun, { changes, unchanged });

  const name = sanitizeText(standard.name);
  const confirmed = await confirmPlan({
    json,
    dryRun,
    skipConfirmation: Boolean(options.skipConfirmation),
    isEmpty,
    question: `Update ${name}: ${summarize(changes)}?`,
    print: (print) => printPlan(standard, changes, unchanged, print),
    report,
  });
  if (!confirmed) return;

  const failed = await applyChanges(org, standard.id, changes);
  if (failed.length > 0) process.exitCode = 1;
  if (json) {
    report({ applied: true, failed });
    return;
  }
  if (failed.length > 0) {
    console.log(
      ansis.red(`✗ ${couldNotUpdate(failed)}`),
    );
    return;
  }
  console.log(`${ansis.green("✓")} ${name} updated.`);
}

async function planUpdate(
  { provider, organization }: Org,
  nameOrId: string,
  options: Options,
): Promise<{ standard: CodingStandard; changes: Changes; unchanged: Changes }> {
  const standard = resolveStandard(
    await fetchStandards(provider, organization),
    nameOrId,
    `codacy standards ${provider} ${organization}`,
  );
  refuseDraft(standard);

  const linkRequested = options.linkRepos ?? [];
  const unlinkRequested = options.unlinkRepos ?? [];
  const changesRepositories = linkRequested.length + unlinkRequested.length > 0;
  // First, because it tells members that they need Write. The name check would
  // only answer "Resource not found".
  const linkedNow = changesRepositories
    ? await fetchStandardRepositories(provider, organization, standard.id)
    : [];
  const [link, unlink] = await Promise.all([
    resolveRepositories(provider, organization, linkRequested),
    resolveRepositories(provider, organization, unlinkRequested),
  ]);
  const inBoth = link.filter((r) => unlink.includes(r));
  if (inBoth.length > 0) {
    throw new Error(
      `--link-repos and --unlink-repos both name ${allNames(inBoth)}.`,
    );
  }

  const linked = new Set(linkedNow);
  const isDefault = options.setDefault
    ? true
    : options.unsetDefault
      ? false
      : undefined;
  const defaultChanges = isDefault !== standard.isDefault;
  return {
    standard,
    changes: {
      link: link.filter((r) => !linked.has(r)),
      unlink: unlink.filter((r) => linked.has(r)),
      isDefault: defaultChanges ? isDefault : undefined,
    },
    unchanged: {
      link: link.filter((r) => linked.has(r)),
      unlink: unlink.filter((r) => !linked.has(r)),
      isDefault: defaultChanges ? undefined : isDefault,
    },
  };
}

/**
 * The names without repeats, after checking that they all exist. Codacy refuses
 * unknown names too, but only on the real update: a dry run has to check them
 * itself.
 *
 * `AllSynced` lists every repository added to Codacy. `getRepository` would
 * answer 404 to organization managers for repositories they can't open on the
 * Git provider, although Codacy lets them link those.
 */
async function resolveRepositories(
  provider: string,
  organization: string,
  requested: string[],
): Promise<string[]> {
  const names = [...new Set(requested)];
  const found = new Set<string>();
  await mapWithConcurrency(names, LOOKUP_CONCURRENCY, async (name) => {
    if (await repositoryExists(provider, organization, name)) found.add(name);
  });
  const missing = names.filter((name) => !found.has(name));
  if (missing.length > 0) {
    throw new Error(
      `${pluralize("Repository", missing.length)} not found in ${sanitizeText(organization)}: ${allNames(missing)}. Names are case-sensitive. Nothing was changed.`,
    );
  }
  return names.sort((a, b) => a.localeCompare(b));
}

/**
 * The search matches any part of a name, so look for the exact one. It refuses
 * characters such as `/` and spaces, so search for the longest part without them.
 */
async function repositoryExists(
  provider: string,
  organization: string,
  name: string,
): Promise<boolean> {
  const [search] = (name.match(/[A-Za-z0-9._-]+/g) ?? []).sort(
    (a, b) => b.length - a.length,
  );
  let cursor: string | undefined;
  do {
    const { data, pagination } =
      await OrganizationService.listOrganizationRepositories(
        provider,
        organization,
        cursor,
        100,
        search,
        "AllSynced",
      );
    if (data.some((repository) => repository.name === name)) return true;
    cursor = pagination?.cursor;
  } while (cursor);
  return false;
}

function printPlan(
  standard: CodingStandard,
  changes: Changes,
  unchanged: Changes,
  print: (text: string) => void,
): void {
  printStandardHeader(standard, print);
  // Every name: these are the repositories the command is about to change.
  const names = (repositories: string[]) => withCount(repositories, Infinity);

  const table = createTable();
  if (changes.link.length > 0) table.push({ Link: names(changes.link) });
  if (changes.unlink.length > 0) table.push({ Unlink: names(changes.unlink) });
  if (changes.isDefault !== undefined) {
    table.push({
      Default: changes.isDefault
        ? "On. Repositories added from now on will use this coding standard"
        : "Off. Repositories added from now on won't use this coding standard",
    });
  }
  if (table.length > 0) print(`${table.toString()}\n`);

  const notes = [
    ...(unchanged.link.length > 0 ? [`Already linked: ${allNames(unchanged.link)}`] : []),
    ...(unchanged.unlink.length > 0 ? [`Not linked: ${allNames(unchanged.unlink)}`] : []),
    ...(unchanged.isDefault === true ? ["Already a default coding standard"] : []),
    ...(unchanged.isDefault === false ? ["Not a default coding standard"] : []),
  ];
  if (notes.length > 0) print(ansis.dim(`${notes.join("\n")}\n`));
}

/** The changes in one line, for the confirmation. */
function summarize({ link, unlink, isDefault }: Changes): string {
  const count = (n: number) => `${n} ${pluralize("repository", n)}`;
  return [
    ...(link.length > 0 ? [`link ${count(link.length)}`] : []),
    ...(unlink.length > 0 ? [`unlink ${count(unlink.length)}`] : []),
    ...(isDefault === true ? ["set as default"] : []),
    ...(isDefault === false ? ["unset as default"] : []),
  ].join(", ");
}

const couldNotUpdate = (repositories: string[]): string =>
  `Codacy couldn't update these repositories: ${allNames(repositories)}.`;

/** Apply the changes and return the repositories Codacy couldn't update. */
async function applyChanges(
  { provider, organization }: Org,
  standardId: number,
  { link, unlink, isDefault }: Changes,
): Promise<string[]> {
  const spinner = ora("Updating coding standard...").start();
  const changesRepositories = link.length + unlink.length > 0;
  try {
    let failed: string[] = [];
    if (changesRepositories) {
      const { data } =
        await CodingStandardsService.applyCodingStandardToRepositories(
          provider,
          organization,
          standardId,
          { link, unlink },
        );
      failed = data.failed;
    }
    if (isDefault !== undefined) {
      try {
        await CodingStandardsService.setDefaultCodingStandard(
          provider,
          organization,
          standardId,
          { isDefault },
        );
      } catch (err) {
        if (!changesRepositories) throw err;
        // The first request went through, so say what is left to do.
        const repositories =
          failed.length > 0
            ? `${couldNotUpdate(failed)} The default setting wasn't changed either`
            : "The repositories were updated, but the default setting wasn't";
        throw new Error(`${repositories}: ${sanitizeText(errorReason(err))}`);
      }
    }
    return failed;
  } finally {
    spinner.stop();
  }
}
