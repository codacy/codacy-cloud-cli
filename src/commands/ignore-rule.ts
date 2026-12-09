import { Command } from "commander";
import ora from "ora";
import ansis from "ansis";
import { repositoryTokenOption, resolveAuth } from "../utils/auth";
import { handleError } from "../utils/error";
import { resolveRepoArgs } from "../utils/resolve-repo-args";
import { getOutputFormat, printJson } from "../utils/output";
import { sanitizeText } from "../utils/sanitize";
import { confirmAction } from "../utils/prompt";
import {
  CONFIGURATION_FILE_NOTICE,
  ToolCatalog,
  fetchIgnoreRule,
  fetchRuleToolNames,
  isConfigurationFileConflict,
  parseRuleId,
  parseToolList,
  printRuleCard,
  ruleJson,
} from "../utils/ignore-rules";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { UpdateIgnoreRuleBody } from "../api/client/models/UpdateIgnoreRuleBody";

const ABORT_HINT = "Pass --skip-confirmation (-y) to bypass this prompt in CI or scripts.";

interface Options {
  tools?: string[];
  allTools?: boolean;
  reason?: string;
  delete?: boolean;
  skipConfirmation?: boolean;
}

export function registerIgnoreRuleCommand(program: Command) {
  program
    .command("ignore-rule")
    .alias("igr")
    .description("Show, change or delete a single ignore rule of a repository")
    .argument("[provider]", "git provider (gh, gl, or bb) — auto-detected from git remote if omitted")
    .argument("[organization]", "organization name")
    .argument("[repository]", "repository name")
    .argument("[ruleId]", "ignore rule ID (the ID column of 'codacy ignore-rules')")
    .option("-t, --tools <tools>", "make the rule apply to these tools only (comma-separated names or UUIDs)", parseToolList)
    .option("-A, --all-tools", "make the rule apply to every tool")
    .option("-r, --reason <reason>", "change the reason shown in Codacy")
    .option("-D, --delete", "delete the rule")
    .option("-y, --skip-confirmation", "skip the confirmation prompt of --delete")
    .addOption(repositoryTokenOption())
    .addHelpText(
      "after",
      `
Examples:
  $ codacy ignore-rule 4521                                   # auto-detect from git remote
  $ codacy ignore-rule gh my-org my-repo 4521
  $ codacy ignore-rule gh my-org my-repo 4521 --output json
  $ codacy ignore-rule gh my-org my-repo 4521 --tools eslint,pmd
  $ codacy ignore-rule gh my-org my-repo 4521 --all-tools --reason "Generated code"
  $ codacy ignore-rule gh my-org my-repo 4521 --delete -y`,
    )
    .action(async function (
      this: Command,
      providerArg?: string,
      organizationArg?: string,
      repositoryArg?: string,
      ruleIdArg?: string,
    ) {
      try {
        const opts = this.opts<Options>();
        const update = opts.tools !== undefined || opts.allTools || opts.reason !== undefined;
        if (opts.tools !== undefined && opts.allTools) {
          throw new Error("--tools and --all-tools can't be used together.");
        }
        if (update && opts.delete) {
          throw new Error("--delete can't be combined with --tools, --all-tools or --reason.");
        }
        resolveAuth(this);
        const { provider, organization, repository, trailingArgs } = resolveRepoArgs(
          [providerArg, organizationArg, repositoryArg, ruleIdArg],
          1,
          "ignore-rule",
          ["ruleId"],
        );
        const id = parseRuleId(trailingArgs[0]);
        const repo = { provider, organization, repository };
        const json = getOutputFormat(this) === "json";

        if (opts.delete) {
          await deleteRule(repo, id, Boolean(opts.skipConfirmation), json);
        } else if (update) {
          await updateRule(repo, id, opts, json);
        } else {
          await showRule(repo, id, json);
        }
      } catch (err) {
        handleError(err);
      }
    });
}

interface Repo {
  provider: string;
  organization: string;
  repository: string;
}

async function showRule(repo: Repo, id: number, json: boolean): Promise<void> {
  const spinner = json ? undefined : ora("Fetching ignore rule...").start();
  const [{ rule, hasCodacyConfigurationFile }, names] = await Promise.all([
    fetchIgnoreRule(repo.provider, repo.organization, repo.repository, id),
    fetchRuleToolNames(repo.provider, repo.organization, repo.repository),
  ]).finally(() => spinner?.stop());

  if (json) {
    printJson({ hasCodacyConfigurationFile, rule: ruleJson(rule, names) });
    return;
  }
  if (hasCodacyConfigurationFile) {
    console.log(
      ansis.yellow(`\n⚠ ${sanitizeText(repo.repository)} has a Codacy configuration file. ${CONFIGURATION_FILE_NOTICE}`),
    );
  }
  console.log();
  printRuleCard(rule, names);
}

async function updateRule(repo: Repo, id: number, opts: Options, json: boolean): Promise<void> {
  const catalog = new ToolCatalog();
  const body: UpdateIgnoreRuleBody = {};
  // Empty tools means every tool; absent keeps the rule's tools as they are.
  if (opts.allTools) body.tools = [];
  else if (opts.tools !== undefined) body.tools = await catalog.resolve(opts.tools);
  if (opts.reason !== undefined) body.reason = opts.reason;

  const spinner = json ? undefined : ora("Updating ignore rule...").start();
  let response;
  try {
    response = await RepositoryService.updateRepositoryIgnoreRule(
      repo.provider,
      repo.organization,
      repo.repository,
      id,
      body,
    );
  } catch (err) {
    if (isConfigurationFileConflict(err)) {
      throw new Error(`${sanitizeText(repo.repository)} has a Codacy configuration file. ${CONFIGURATION_FILE_NOTICE}`);
    }
    throw err;
  } finally {
    spinner?.stop();
  }

  const rule = response.data;
  const names = rule.tools.length > 0 ? await catalog.names() : new Map<string, string>();
  if (json) {
    printJson({ rule: ruleJson(rule, names) });
    return;
  }
  console.log(`\n${ansis.green("✓")} Ignore rule ${id} updated.\n`);
  printRuleCard(rule, names);
}

async function deleteRule(repo: Repo, id: number, skipConfirmation: boolean, json: boolean): Promise<void> {
  // The API skips IDs that aren't rules of the repository, so look the rule up
  // first: it turns a silent no-op into an error, and the prompt can name the path.
  const spinner = json ? undefined : ora("Fetching ignore rule...").start();
  const [{ rule }, names] = await Promise.all([
    fetchIgnoreRule(repo.provider, repo.organization, repo.repository, id),
    fetchRuleToolNames(repo.provider, repo.organization, repo.repository),
  ]).finally(() => spinner?.stop());

  const name = sanitizeText(repo.repository);
  const path = sanitizeText(rule.path);
  const confirmed =
    skipConfirmation ||
    (await confirmAction(`Delete ignore rule ${id} (${path}) from ${name}? This cannot be undone.`));
  if (!confirmed) {
    if (json) printJson({ deleted: null, aborted: true });
    else console.log(ansis.dim(`Aborted — nothing was deleted. ${ABORT_HINT}`));
    return;
  }

  await RepositoryService.deleteRepositoryIgnoreRules(repo.provider, repo.organization, repo.repository, {
    ids: [id],
  });
  if (json) printJson({ deleted: ruleJson(rule, names) });
  else console.log(`${ansis.green("✓")} Deleted ignore rule ${id} (${path}) from ${name}.`);
}
