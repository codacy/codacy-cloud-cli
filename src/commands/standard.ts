import { Command } from "commander";
import ora from "ora";
import ansis from "ansis";
import pluralize from "pluralize";
import { repositoryTokenOption, resolveAccountAuth } from "../utils/auth";
import { handleError } from "../utils/error";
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
import { ToolCatalog } from "../utils/ignore-rules";
import {
  ACCOUNT_TOKEN_REASON,
  StandardTool,
  draftsOf,
  fetchEnabledPatterns,
  fetchStandardRepositories,
  fetchStandardTools,
  fetchStandards,
  formatNameList,
  resolveStandard,
  standardJson,
} from "../utils/coding-standards";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { ApiError } from "../api/client/core/ApiError";
import type { CodingStandard } from "../api/client/models/CodingStandard";

export function registerStandardCommand(program: Command) {
  program
    .command("standard")
    .alias("std")
    .description("Show a coding standard with its tools, patterns and linked repositories")
    .argument("<provider>", "git provider (gh, gl, or bb)")
    .argument("<organization>", "organization name")
    .argument("<standard>", "coding standard name or ID")
    .option("-t, --tool <tool>", "list the patterns this tool has enabled in the coding standard (tool name or UUID)")
    .addOption(repositoryTokenOption())
    .addHelpText(
      "after",
      `
Examples:
  $ codacy standard gh my-org "Backend"
  $ codacy standard gh my-org 12345
  $ codacy standard gh my-org "Backend" --tool bandit
  $ codacy standard gh my-org "Backend" --output json`,
    )
    .action(async function (
      this: Command,
      provider: string,
      organization: string,
      nameOrId: string,
      options: { tool?: string },
    ) {
      try {
        resolveAccountAuth(this, ACCOUNT_TOKEN_REASON);
        const json = getOutputFormat(this) === "json";
        const org = { provider, organization };
        if (options.tool !== undefined) {
          await showToolPatterns(org, nameOrId, options.tool, json);
        } else {
          await showStandard(org, nameOrId, json);
        }
      } catch (err) {
        handleError(err);
      }
    });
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

  printHeader(standard);
  printAbout(standard, draftsOf(standard, standards), repositories);
  if (tools) printTools(tools);
  else printToolCounts(standard);
  if (unavailable.length > 0) {
    console.log(
      ansis.dim(`\nYour account doesn't have permissions to see the names of the ${unavailable.join(" and ")} in this coding standard.`),
    );
  }
}

function printHeader(standard: CodingStandard): void {
  const tags = [
    ...(standard.isDraft ? [ansis.yellow("Draft")] : []),
    ...(standard.isDefault ? [ansis.green("Default")] : []),
  ];
  console.log(
    `\n${[`${ansis.bold(sanitizeText(standard.name))} ${ansis.dim(`(ID ${standard.id})`)}`, ...tags].join(" | ")}\n`,
  );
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

const withCount = (names: string[]): string =>
  names.length === 0
    ? formatNameList(names)
    : `${exact(names.length)}: ${formatNameList(names)}`;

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
      ? await fetchEnabledPatterns(provider, organization, standard.id, uuid)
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

  printHeader(standard);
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
