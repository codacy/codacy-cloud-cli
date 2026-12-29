import { Command } from "commander";
import ora from "ora";
import ansis from "ansis";
import { repositoryTokenOption } from "../utils/auth";
import { handleError } from "../utils/error";
import { getOutputFormat, printJson } from "../utils/output";
import { sanitizeText } from "../utils/sanitize";
import { confirmAction } from "../utils/prompt";
import {
  CONFIGURATION_FILE_NOTICE,
  ToolCatalog,
  parseRuleId,
  parseToolList,
  printRuleCard,
  ruleJson,
} from "../utils/ignore-rules";
import { RuleTarget, resolveRuleTarget } from "../utils/ignore-rule-target";
import { IgnoreRule } from "../api/client/models/IgnoreRule";
import { UpdateIgnoreRuleBody } from "../api/client/models/UpdateIgnoreRuleBody";

const ABORT_HINT = "Pass --skip-confirmation (-y) to bypass this prompt in CI or scripts.";

interface Options {
  organizationRules?: boolean;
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
    .description("Show, change or delete a single ignore rule of a repository or an organization")
    .argument("[provider]", "git provider (gh, gl, or bb) — auto-detected from git remote if omitted")
    .argument("[organization]", "organization name")
    .argument("[repository]", "repository name (leave it out with --organization-rules)")
    .argument("[ruleId]", "ignore rule ID (the ID column of 'codacy ignore-rules')")
    .option("-O, --organization-rules", "work on a rule of the organization, which applies to every repository")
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
  $ codacy ignore-rule gh my-org my-repo 4521 --delete -y
  $ codacy ignore-rule gh my-org 87 --organization-rules --all-tools`,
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
        const { target, trailingArgs } = resolveRuleTarget(
          this,
          Boolean(opts.organizationRules),
          [providerArg, organizationArg, repositoryArg, ruleIdArg],
          ["ruleId"],
        );
        const id = parseRuleId(trailingArgs[0]);
        const json = getOutputFormat(this) === "json";

        if (opts.delete) {
          await deleteRule(target, id, Boolean(opts.skipConfirmation), json);
        } else if (update) {
          await updateRule(target, id, opts, json);
        } else {
          await showRule(target, id, json);
        }
      } catch (err) {
        handleError(err);
      }
    });
}

// No single-rule GET exists, so this searches the listing.
async function findRule(
  target: RuleTarget,
  id: number,
): Promise<{ rule: IgnoreRule; hasCodacyConfigurationFile?: boolean }> {
  const { rules, hasCodacyConfigurationFile } = await target.listOwn();
  const rule = rules.find((r) => r.id === id);
  if (!rule) {
    throw new Error(
      `Ignore rule ${id} not found in ${target.name}. Run 'codacy ignore-rules ${target.args}${target.flag}' to see the IDs.`,
    );
  }
  return { rule, hasCodacyConfigurationFile };
}

async function showRule(target: RuleTarget, id: number, json: boolean): Promise<void> {
  const spinner = json ? undefined : ora("Fetching ignore rule...").start();
  const [{ rule, hasCodacyConfigurationFile }, names] = await Promise.all([
    findRule(target, id),
    target.toolNames(),
  ]).finally(() => spinner?.stop());

  if (json) {
    printJson({ hasCodacyConfigurationFile, rule: ruleJson(rule, names) });
    return;
  }
  if (hasCodacyConfigurationFile) {
    console.log(
      ansis.yellow(`\n⚠ ${target.name} has a Codacy configuration file. ${CONFIGURATION_FILE_NOTICE}`),
    );
  }
  console.log();
  printRuleCard(rule, names);
}

async function updateRule(target: RuleTarget, id: number, opts: Options, json: boolean): Promise<void> {
  const catalog = new ToolCatalog();
  const body: UpdateIgnoreRuleBody = {};
  // Empty means every tool, absent keeps the current tools.
  if (opts.allTools) body.tools = [];
  else if (opts.tools !== undefined) body.tools = await catalog.resolve(opts.tools);
  if (opts.reason !== undefined) body.reason = opts.reason;

  const spinner = json ? undefined : ora("Updating ignore rule...").start();
  let rule: IgnoreRule;
  try {
    rule = await target.update(id, body);
  } catch (err) {
    throw target.explain(err);
  } finally {
    spinner?.stop();
  }

  const names = rule.tools.length > 0 ? await catalog.names() : new Map<string, string>();
  if (json) {
    printJson({ rule: ruleJson(rule, names) });
    return;
  }
  console.log(`\n${ansis.green("✓")} Ignore rule ${id} updated.\n`);
  printRuleCard(rule, names);
  if (target.appliesNote) console.log(ansis.dim(`\n${target.appliesNote}`));
}

async function deleteRule(target: RuleTarget, id: number, skipConfirmation: boolean, json: boolean): Promise<void> {
  // The API ignores unknown IDs, so check the rule exists first.
  const spinner = json ? undefined : ora("Fetching ignore rule...").start();
  const [{ rule }, names] = await Promise.all([
    findRule(target, id),
    target.toolNames(),
  ]).finally(() => spinner?.stop());

  const path = sanitizeText(rule.path);
  const confirmed =
    skipConfirmation ||
    (await confirmAction(`Delete ignore rule ${id} (${path}) from ${target.name}?${target.impact} This cannot be undone.`));
  if (!confirmed) {
    if (json) printJson({ deleted: null, aborted: true });
    else console.log(ansis.dim(`Aborted — nothing was deleted. ${ABORT_HINT}`));
    return;
  }

  await target.delete([id]);
  if (json) {
    printJson({ deleted: ruleJson(rule, names) });
    return;
  }
  console.log(`${ansis.green("✓")} Deleted ignore rule ${id} (${path}) from ${target.name}.`);
  if (target.appliesNote) console.log(ansis.dim(target.appliesNote));
}
