import * as fs from "fs";
import * as path from "path";
import { Command, InvalidArgumentError } from "commander";
import ora from "ora";
import ansis from "ansis";
import pluralize from "pluralize";
import {
  RemoteAuth,
  repositoryTokenOption,
  requireAccountToken,
  resolveAuth,
} from "../utils/auth";
import { handleError } from "../utils/error";
import { resolveRepoArgs } from "../utils/resolve-repo-args";
import { createTable, getOutputFormat, pickDeep, printJson } from "../utils/output";
import { AnalysisService } from "../api/client/services/AnalysisService";
import { AnalysisTool } from "../api/client/models/AnalysisTool";
import { NewIgnoreRuleSource } from "../api/client/models/NewIgnoreRuleSource";
import {
  readConfigFile,
  fetchAllTools,
  getLocalSupportedToolIds,
  buildImportPreview,
  printImportPreview,
  executeImport,
  ImportFailure,
} from "../utils/import-config";
import {
  AUTOCONFIG_REASON,
  applyStoredRules,
  fetchStoredIgnoreRules,
  ignoreRulesReport,
  IgnoreRulesOutcome,
  keepPlanned,
  leaveOutCovered,
  noIgnoreRulesOutcome,
  planIgnoreRules,
  printIgnoreRulesOutcome,
  sendIgnoreRules,
} from "../utils/import-ignore-rules";
import { confirmAction } from "../utils/prompt";

const IGNORE_RULE_SOURCES: NewIgnoreRuleSource[] = ["user", "autoconfig"];

function parseIgnoreRuleSource(value: string): NewIgnoreRuleSource {
  if (!IGNORE_RULE_SOURCES.includes(value as NewIgnoreRuleSource)) {
    throw new InvalidArgumentError(`Use ${IGNORE_RULE_SOURCES.join(" or ")}.`);
  }
  return value as NewIgnoreRuleSource;
}

function configFileStatus(tool: AnalysisTool): string {
  if (tool.settings.usesConfigurationFile) return "Applied";
  if (tool.settings.hasConfigurationFile) return "Available";
  return ansis.dim("—");
}

function printToolGroup(tools: AnalysisTool[], enabled: boolean): void {
  const group = tools.filter((t) => t.settings.isEnabled === enabled);
  const title = enabled ? "✅ Enabled tools" : "❌ Disabled tools";
  console.log(ansis.bold(`\n${title} (${group.length})`));

  if (group.length === 0) {
    console.log(ansis.dim("  None."));
    return;
  }

  const table = createTable({ head: ["Tool", "Config File", "Via Standard", "Notes"] });
  for (const tool of group) {
    const standards = tool.settings.enabledBy.map((s) => s.name).join(", ");
    const viaStandard = tool.settings.usesConfigurationFile
      ? ansis.dim("Overwritten by file")
      : standards || ansis.dim("—");
    const notes = tool.isClientSide ? "Client-side tool" : "";
    table.push([
      tool.name,
      configFileStatus(tool),
      viaStandard,
      notes || ansis.dim("—"),
    ]);
  }
  console.log(table.toString());
}

const MAX_ERROR_DETAILS = 5;

function printImportErrors(failures: ImportFailure[]): void {
  for (const f of failures) {
    const status = f.status ? ` (${f.status})` : "";
    console.log(ansis.red(`✗ ${f.tool}: ${f.error}${status}`));

    if (f.details.length === 0) continue;

    const shown = f.details.slice(0, MAX_ERROR_DETAILS);
    for (const detail of shown) {
      console.log(ansis.dim(`  ${detail}`));
    }
    const remaining = f.details.length - shown.length;
    if (remaining > 0) {
      console.log(ansis.dim(`  ... and ${remaining} more`));
    }
  }
  console.log();
}

/**
 * Enforces that `--force` can actually do what its preview promises.
 *
 * Unlinking coding standards is organization-level, so `--force` can't run under
 * a repository token. This must be called *before* the preview is printed and
 * approved: otherwise the user confirms a plan that says "will stop following 1
 * coding standard" and cannot execute it, landing in exactly the state `--force`
 * exists to prevent — tools reconfigured while a standard still overrides them.
 *
 * Only refuses when it would actually do something, though. With no standards to
 * unlink, `--force` iterates an empty list and its preview block is skipped
 * entirely; refusing a genuine no-op would break anyone with `--force` baked
 * into a CI script.
 */
const guardForceUnlink = (
  auth: RemoteAuth,
  standardsToUnlink: number,
  force: boolean,
): void => {
  if (!force || auth.kind === "account-token") return;

  if (standardsToUnlink > 0) {
    requireAccountToken(
      auth,
      "codacy tools --import --force",
      "unlinking coding standards is an organization-level operation. " +
        "Re-run without --force to import anyway — the coding standard will " +
        "keep overriding the imported configuration — or unlink it in Codacy first",
    );
  }

  console.error(
    ansis.yellow(
      "⚠ --force ignored — this repository follows no coding standards to unlink.",
    ),
  );
};

export function registerToolsCommand(program: Command) {
  program
    .command("tools")
    .alias("tls")
    .description("List all tools for a repository and their status")
    .argument("[provider]", "git provider (gh, gl, or bb) — auto-detected from git remote if omitted")
    .argument("[organization]", "organization name")
    .argument("[repository]", "repository name")
    .option("--import [path]", "import tool configuration from a file (default: .codacy/codacy.config.json)")
    .option("-y, --skip-approval", "skip confirmation prompt during import")
    .option("--force", "unlink all coding standards before importing")
    .option("--dry-run", "with --import: show what would change, change nothing")
    .option(
      "--source <source>",
      "with --import: record the ignore rules as added by user or autoconfig (default: user)",
      parseIgnoreRuleSource,
    )
    .option("--ignore-rules-report <file>", "with --import: also write the ignore rules result to this JSON file")
    .addOption(repositoryTokenOption())
    .addHelpText(
      "after",
      `
Examples:
  $ codacy-cloud-cli tools                                   # auto-detect from git remote
  $ codacy-cloud-cli tools gh my-org my-repo
  $ codacy-cloud-cli tools gh my-org my-repo --output json
  $ codacy-cloud-cli tools gh my-org my-repo --import
  $ codacy-cloud-cli tools gh my-org my-repo --import ./custom-config.json
  $ codacy-cloud-cli tools gh my-org my-repo --import -y
  $ codacy-cloud-cli tools gh my-org my-repo --import --dry-run
  $ codacy-cloud-cli tools gh my-org my-repo --import .codacy/auto.config.json --source autoconfig -y
  $ codacy-cloud-cli tools gh my-org my-repo --import --dry-run --ignore-rules-report rules.json
  $ codacy-cloud-cli tools gh my-org my-repo --import --force -y`,
    )
    .action(async function (
      this: Command,
      providerArg?: string,
      organizationArg?: string,
      repositoryArg?: string,
    ) {
      try {
        const opts = this.opts();
        const importOnly = [
          opts.dryRun && "--dry-run",
          opts.source && "--source",
          opts.ignoreRulesReport && "--ignore-rules-report",
        ].find(Boolean);
        if (opts.import === undefined && importOnly) {
          throw new Error(`${importOnly} only applies to --import.`);
        }
        const auth = resolveAuth(this);
        const { provider, organization, repository } = resolveRepoArgs(
          [providerArg, organizationArg, repositoryArg],
          0,
          "tools",
          [],
        );

        // ── Mode: import ────────────────────────────────────────────────
        if (opts.import !== undefined) {
          const configPath =
            typeof opts.import === "string"
              ? opts.import
              : ".codacy/codacy.config.json";
          const resolvedPath = path.resolve(configPath);

          const spinner = ora("Reading configuration...").start();

          // Read config file
          const config = readConfigFile(resolvedPath);

          // Fetch current state and local CLI info in parallel
          const [repoToolsResponse, allTools, repoResponse, localToolIds] =
            await Promise.all([
              AnalysisService.listRepositoryTools(
                provider,
                organization,
                repository,
              ),
              fetchAllTools(),
              AnalysisService.getRepositoryWithAnalysis(
                provider,
                organization,
                repository,
              ),
              getLocalSupportedToolIds(),
            ]);

          spinner.stop();

          // Build and display preview
          const preview = buildImportPreview(
            config,
            repoToolsResponse.data,
            allTools,
            repoResponse.data.repository.standards,
            resolvedPath,
            localToolIds,
          );

          guardForceUnlink(auth, preview.standards.length, Boolean(opts.force));

          printImportPreview(preview, repository, Boolean(opts.force), {
            canUnlinkStandards: auth.kind === "account-token",
          });

          const configPlan = planIgnoreRules(config, allTools);
          const source: NewIgnoreRuleSource = opts.source ?? "user";
          const rulesOrigin = {
            source,
            reason:
              source === "autoconfig"
                ? AUTOCONFIG_REASON
                : `Imported from ${path.basename(resolvedPath)}`,
          };
          const hasExcludes =
            configPlan.planned.length > 0 ||
            configPlan.skipped.length > 0 ||
            configPlan.coveredByDefaults.length > 0;
          // Read the stored rules once, before anything is sent, and leave out what they cover.
          // With a configuration file the stored rules are inactive, so the 409 path below decides.
          let ignorePlan = configPlan;
          let hasConfigurationFile = false;
          if (hasExcludes || source === "autoconfig") {
            const listSpinner = ora("Reading ignore rules...").start();
            const stored = await fetchStoredIgnoreRules(provider, organization, repository);
            listSpinner.stop();
            hasConfigurationFile = stored.hasCodacyConfigurationFile;
            if (!stored.hasCodacyConfigurationFile) {
              ignorePlan = applyStoredRules(configPlan, stored.rules, allTools, {
                listOtherAutoconfig: source === "autoconfig",
              });
              ignorePlan = leaveOutCovered(ignorePlan, stored.rules);
            }
          }
          const hasOtherAutoconfig = (ignorePlan.otherAutoconfig ?? []).length > 0;
          const printRules = (outcome: IgnoreRulesOutcome, dryRun: boolean) =>
            printIgnoreRulesOutcome(ignorePlan, outcome, { dryRun, repository, configPath });
          const writeReport = (outcome: IgnoreRulesOutcome | undefined, dryRun: boolean) => {
            if (!opts.ignoreRulesReport) return;
            const result = outcome ?? noIgnoreRulesOutcome();
            const report = ignoreRulesReport(
              ignorePlan,
              { ...result, configurationFile: result.configurationFile || hasConfigurationFile },
              dryRun,
            );
            fs.writeFileSync(opts.ignoreRulesReport, `${JSON.stringify(report, null, 2)}\n`);
          };
          let rulesPreview: IgnoreRulesOutcome | undefined;
          if (hasExcludes || hasOtherAutoconfig) {
            const rulesSpinner = ora("Checking ignore rules...").start();
            rulesPreview = await sendIgnoreRules(
              provider,
              organization,
              repository,
              ignorePlan.planned,
              rulesOrigin,
              { dryRun: true, spinner: rulesSpinner },
            );
            rulesSpinner.stop();
            // Only a rule Codacy accepts covers another one of the same import.
            ignorePlan = leaveOutCovered(ignorePlan, rulesPreview.added);
            rulesPreview = keepPlanned(rulesPreview, ignorePlan);
            printRules(rulesPreview, true);
            if (rulesPreview.errors.length > 0) {
              console.log(ansis.yellow("⚠ Could not check every ignore rule with Codacy:"));
              printImportErrors(rulesPreview.errors);
            }
          }

          if (opts.dryRun) {
            console.log();
            console.log(ansis.dim("Dry run, nothing was changed."));
            writeReport(rulesPreview, true);
            return;
          }

          // Confirm
          if (!opts.skipApproval) {
            const confirmed = await confirmAction(
              "\nDo you wish to proceed?",
            );
            if (!confirmed) {
              console.log("Import cancelled.");
              return;
            }
          }

          console.log();
          const execSpinner = ora("Applying configuration...").start();
          const result = await executeImport(
            provider,
            organization,
            repository,
            preview,
            config,
            allTools,
            execSpinner,
            Boolean(opts.force),
          );

          execSpinner.stop();

          // Unlinking the standards can enable tools the preview never showed;
          // say what the import did about them, since the user did not confirm it.
          if (result.afterUnlink.disabled.length > 0) {
            console.log(
              `After unlinking coding standards, also disabled ${result.afterUnlink.disabled.length} ${pluralize("tool", result.afterUnlink.disabled.length)} not in the config: ${result.afterUnlink.disabled.join(", ")}`,
            );
          }
          if (result.afterUnlink.leftEnabled.length > 0) {
            console.log(
              ansis.yellow(
                `⚠ Unlinking coding standards enabled ${result.afterUnlink.leftEnabled.length} cloud-only ${pluralize("tool", result.afterUnlink.leftEnabled.length)}, left unchanged: ${result.afterUnlink.leftEnabled.join(", ")}`,
              ),
            );
          }

          let rulesErrors: ImportFailure[] = [];
          if (
            (configPlan.planned.length > 0 || hasOtherAutoconfig) &&
            !rulesPreview?.configurationFile
          ) {
            const rulesSpinner = ora("Adding ignore rules...").start();
            const rulesOutcome = await sendIgnoreRules(
              provider,
              organization,
              repository,
              ignorePlan.planned,
              rulesOrigin,
              { dryRun: false, spinner: rulesSpinner },
            );
            rulesSpinner.stop();
            printRules(rulesOutcome, false);
            writeReport(rulesOutcome, false);
            rulesErrors = rulesOutcome.errors;
            console.log();
          } else {
            writeReport(rulesPreview?.configurationFile ? rulesPreview : undefined, false);
          }

          const failures = [...result.failed, ...rulesErrors];
          if (failures.length === 0) {
            console.log(
              `${ansis.green("✓")} Configuration imported successfully.`,
            );
          } else {
            console.log(
              ansis.yellow(
                `Import completed with ${failures.length} error(s):`,
              ),
            );
            printImportErrors(failures);
            if (result.succeeded.length > 0) {
              console.log(
                ansis.green(
                  `  ✓ ${result.succeeded.length} tool(s) configured successfully.`,
                ),
              );
            }
          }
          return;
        }

        // ── Default: list tools ─────────────────────────────────────────
        const format = getOutputFormat(this);
        const spinner = ora("Fetching tools...").start();

        const response = await AnalysisService.listRepositoryTools(
          provider,
          organization,
          repository,
        );
        spinner.stop();

        const tools = response.data;

        if (format === "json") {
          printJson(tools.map((tool: any) => pickDeep(tool, [
            "name",
            "uuid",
            "isClientSide",
            "settings.isEnabled",
            "settings.hasConfigurationFile",
            "settings.usesConfigurationFile",
            "settings.enabledBy",
          ])));
          return;
        }

        printToolGroup(tools, true);
        printToolGroup(tools, false);
      } catch (err) {
        handleError(err);
      }
    });
}
