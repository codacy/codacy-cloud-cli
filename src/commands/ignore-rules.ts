import { Command } from "commander";
import ora from "ora";
import ansis from "ansis";
import pluralize from "pluralize";
import { repositoryTokenOption, resolveAuth } from "../utils/auth";
import { errorReason, handleError } from "../utils/error";
import { resolveRepoArgs } from "../utils/resolve-repo-args";
import { createTable, getOutputFormat, printJson } from "../utils/output";
import { sanitizeText } from "../utils/sanitize";
import { confirmAction } from "../utils/prompt";
import { chunk } from "../utils/import-config";
import { MAX_RULES_PER_REQUEST, toRule } from "../utils/import-ignore-rules";
import {
  CONFIGURATION_FILE_NOTICE,
  IgnoreRuleFilters,
  ToolCatalog,
  coversTools,
  fetchIgnoreRules,
  fetchRuleToolNames,
  isConfigurationFileConflict,
  parseNewRuleSource,
  parseRuleType,
  parseSearch,
  parseSources,
  parseToolList,
  ruleJson,
  rulesTable,
  toolsCell,
} from "../utils/ignore-rules";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { IgnoreRule } from "../api/client/models/IgnoreRule";
import { IgnoreRuleSource } from "../api/client/models/IgnoreRuleSource";
import { IgnoreRuleType } from "../api/client/models/IgnoreRuleType";
import { NewIgnoreRule } from "../api/client/models/NewIgnoreRule";
import { NewIgnoreRuleSource } from "../api/client/models/NewIgnoreRuleSource";
import { FailedIgnoreRule } from "../api/client/models/FailedIgnoreRule";

const ABORT_HINT = "Pass --skip-confirmation (-y) to bypass this prompt in CI or scripts.";

interface Options {
  search?: string;
  sources?: IgnoreRuleSource[];
  tools?: string[];
  add?: string[];
  type?: IgnoreRuleType;
  reason?: string;
  source?: NewIgnoreRuleSource;
  delete?: boolean;
  dryRun?: boolean;
  skipConfirmation?: boolean;
}

interface Repo {
  provider: string;
  organization: string;
  repository: string;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function registerIgnoreRulesCommand(program: Command) {
  program
    .command("ignore-rules")
    .alias("igrs")
    .description("List, add or delete the ignore rules of a repository")
    .argument("[provider]", "git provider (gh, gl, or bb) — auto-detected from git remote if omitted")
    .argument("[organization]", "organization name")
    .argument("[repository]", "repository name")
    .option("-s, --search <text>", "only rules whose path contains this text", parseSearch)
    .option("-S, --sources <sources>", "comma-separated list of sources (user, autoconfig, default)", parseSources)
    .option(
      "-t, --tools <tools>",
      "comma-separated tool names or UUIDs: filters the list (rules for every tool match too), or with --add the tools the rule applies to",
      parseToolList,
    )
    .option("-a, --add <pattern>", "add a rule for this path or glob (repeat for several)", collect)
    .option("-T, --type <type>", "with --add: file or glob (default: file for a literal path with a /, glob otherwise)", parseRuleType)
    .option("-r, --reason <reason>", "with --add: reason shown in Codacy")
    .option("--source <source>", "with --add: record the rules as added by user or autoconfig (default: user)", parseNewRuleSource)
    .option("-D, --delete", "delete the stored rules that match the filters")
    .option("--dry-run", "with --add or --delete: show what would change, change nothing")
    .option("-y, --skip-confirmation", "skip the confirmation prompt of --delete")
    .addOption(repositoryTokenOption())
    .addHelpText(
      "after",
      `
Examples:
  $ codacy ignore-rules                                       # auto-detect from git remote
  $ codacy ignore-rules gh my-org my-repo
  $ codacy ignore-rules gh my-org my-repo --sources user,autoconfig --search docs/
  $ codacy ignore-rules gh my-org my-repo --tools eslint --output json
  $ codacy ignore-rules gh my-org my-repo --add "docs/**" --add generated/schema.ts
  $ codacy ignore-rules gh my-org my-repo --add "**/*.snap" --tools eslint,pmd --reason "Snapshots"
  $ codacy ignore-rules gh my-org my-repo --add "docs/**" --dry-run
  $ codacy ignore-rules gh my-org my-repo --sources autoconfig --delete --dry-run
  $ codacy ignore-rules gh my-org my-repo --sources autoconfig --delete -y

Run 'codacy ignore-rule <id>' to show, change or delete a single rule.`,
    )
    .action(async function (
      this: Command,
      providerArg?: string,
      organizationArg?: string,
      repositoryArg?: string,
    ) {
      try {
        const opts = this.opts<Options>();
        checkOptions(opts);
        resolveAuth(this);
        const { provider, organization, repository } = resolveRepoArgs(
          [providerArg, organizationArg, repositoryArg],
          0,
          "ignore-rules",
          [],
        );
        const repo = { provider, organization, repository };
        const json = getOutputFormat(this) === "json";
        const catalog = new ToolCatalog();

        if (opts.add) {
          await addRules(repo, opts.add, opts, catalog, json);
          return;
        }

        const filters: IgnoreRuleFilters = {
          search: opts.search,
          sources: opts.sources,
          tools: opts.tools ? await catalog.resolve(opts.tools) : undefined,
        };
        if (opts.delete) {
          await deleteRules(repo, filters, opts, json);
          return;
        }
        await listRules(repo, filters, json);
      } catch (err) {
        handleError(err);
      }
    });
}

// Refuses the flag combinations that would be silently ignored. Runs before any request.
function checkOptions(opts: Options): void {
  if (opts.add && opts.delete) {
    throw new Error("--add and --delete can't be used together.");
  }
  if (opts.add) checkAddOptions(opts);
  else checkListOptions(opts);
}

function checkAddOptions(opts: Options): void {
  const filterOnly = [opts.search !== undefined && "--search", opts.sources && "--sources"].find(Boolean);
  if (filterOnly) {
    throw new Error(`${filterOnly} filters the listing and doesn't apply to --add.`);
  }
}

// Without --add: list, or --delete.
function checkListOptions(opts: Options): void {
  const addOnly = [
    opts.type && "--type",
    opts.reason !== undefined && "--reason",
    opts.source && "--source",
  ].find(Boolean);
  if (addOnly) {
    throw new Error(`${addOnly} only applies to --add.`);
  }
  if (opts.dryRun && !opts.delete) {
    throw new Error("--dry-run only applies to --add or --delete.");
  }
  if (opts.delete && opts.sources?.includes("default")) {
    throw new Error("Codacy defaults can't be deleted. Leave default out of --sources.");
  }
}

// ── List ──────────────────────────────────────────────────────────────

async function listRules(repo: Repo, filters: IgnoreRuleFilters, json: boolean): Promise<void> {
  const spinner = json ? undefined : ora("Fetching ignore rules...").start();
  const [listing, names] = await Promise.all([
    fetchIgnoreRules(repo.provider, repo.organization, repo.repository, filters),
    fetchRuleToolNames(repo.provider, repo.organization, repo.repository),
  ]).finally(() => spinner?.stop());

  if (json) {
    printJson({
      hasCodacyConfigurationFile: listing.hasCodacyConfigurationFile,
      hiddenDefaultsCount: listing.hiddenDefaultsCount,
      rules: listing.rules.map((r) => ruleJson(r, names)),
    });
    return;
  }

  const name = sanitizeText(repo.repository);
  if (listing.hasCodacyConfigurationFile) {
    console.log(ansis.yellow(`\n⚠ ${name} has a Codacy configuration file. ${CONFIGURATION_FILE_NOTICE}`));
  }
  const count = listing.rules.length;
  if (count === 0) {
    const filtered = filters.search !== undefined || filters.sources || filters.tools;
    console.log(ansis.dim(`\nNo ignore rules${filtered ? " match the filters" : ""} for ${name}.`));
  } else {
    console.log(ansis.bold(`\nIgnore rules for ${name} — Found ${count} ${pluralize("rule", count)}\n`));
    console.log(rulesTable(listing.rules, names));
  }
  const hidden = listing.hiddenDefaultsCount ?? 0;
  if (hidden > 0) {
    console.log(ansis.dim(`\n${hidden} more Codacy ${pluralize("default", hidden)} match no files and aren't shown.`));
  }
  if (count > 0) {
    const r = `${repo.provider} ${repo.organization} ${repo.repository}`;
    console.log(ansis.dim(`\nRun 'codacy ignore-rule ${sanitizeText(r)} <id>' to change or delete a rule.`));
  }
}

// ── Add ───────────────────────────────────────────────────────────────

// A refusal, plus the stored rule behind an `AlreadyExists`. `covered` says
// whether that rule already ignores the path for every tool asked for.
interface Refusal extends FailedIgnoreRule {
  existing?: IgnoreRule;
  covered?: boolean;
}

async function addRules(
  repo: Repo,
  patterns: string[],
  opts: Options,
  catalog: ToolCatalog,
  json: boolean,
): Promise<void> {
  const tools = opts.tools ? await catalog.resolve(opts.tools) : [];
  const rules = patterns.map((pattern) => newRule(pattern, tools, opts));
  const dryRun = Boolean(opts.dryRun);

  const spinner = json ? undefined : ora(dryRun ? "Checking ignore rules..." : "Adding ignore rules...").start();
  let added: IgnoreRule[];
  let refusals: Refusal[];
  try {
    const sent = await sendRules(repo, rules, dryRun);
    added = sent.added;
    refusals = await checkExisting(repo, sent.failed, tools);
  } finally {
    spinner?.stop();
  }

  const needsNames = tools.length > 0 || refusals.some((r) => (r.existing?.tools.length ?? 0) > 0);
  const names = needsNames ? await catalog.names() : new Map<string, string>();
  // An existing rule that covers the tools is the state the caller asked for.
  // Anything else, including a rule for other tools, fails the run.
  if (refusals.some((r) => !r.covered)) process.exitCode = 1;

  if (json) {
    printJson({
      dryRun,
      added: added.map((r) => ruleJson(r, names)),
      failed: refusals.map((r) => ({
        path: r.path,
        type: r.type,
        tools: r.tools ?? [],
        error: r.error,
        message: refusalMessage(r, names),
        ...(r.existing && { existing: ruleJson(r.existing, names), covered: Boolean(r.covered) }),
      })),
    });
    return;
  }
  printAddResult(added, refusals, names, dryRun);
}

function newRule(pattern: string, tools: string[], opts: Options): NewIgnoreRule {
  // Same inference as `tools --import`, so a pattern becomes the same rule either way.
  const { path, type } = opts.type ? { path: pattern, type: opts.type } : toRule(pattern);
  return {
    path,
    type,
    tools,
    ...(opts.reason !== undefined && { reason: opts.reason }),
    ...(opts.source && { source: opts.source }),
  };
}

async function sendRules(
  repo: Repo,
  rules: NewIgnoreRule[],
  dryRun: boolean,
): Promise<{ added: IgnoreRule[]; failed: FailedIgnoreRule[] }> {
  const added: IgnoreRule[] = [];
  const failed: FailedIgnoreRule[] = [];
  try {
    for (const batch of chunk(rules, MAX_RULES_PER_REQUEST)) {
      const response = await RepositoryService.addRepositoryIgnoreRules(
        repo.provider,
        repo.organization,
        repo.repository,
        { rules: batch },
        dryRun,
      );
      added.push(...response.successful);
      failed.push(...response.failed);
    }
  } catch (err) {
    if (isConfigurationFileConflict(err)) {
      throw new Error(`${sanitizeText(repo.repository)} has a Codacy configuration file. ${CONFIGURATION_FILE_NOTICE}`);
    }
    throw err;
  }
  return { added, failed };
}

// The API answers `AlreadyExists` on path and type alone, whatever the tools of
// the stored rule. Look those rules up, so a rule for other tools isn't taken
// for the one the caller asked for.
async function checkExisting(repo: Repo, failed: FailedIgnoreRule[], tools: string[]): Promise<Refusal[]> {
  if (!failed.some((f) => f.error === "AlreadyExists")) return failed;
  let stored: IgnoreRule[];
  try {
    stored = (
      await fetchIgnoreRules(repo.provider, repo.organization, repo.repository, { sources: ["user", "autoconfig"] })
    ).rules;
  } catch {
    // Without the stored rules the tools can't be compared, so the refusal stands.
    return failed;
  }
  return failed.map((f) => {
    if (f.error !== "AlreadyExists") return f;
    const existing = stored.find((r) => r.path === f.path && r.type === f.type);
    return existing ? { ...f, existing, covered: coversTools(existing.tools, tools) } : f;
  });
}

function refusalMessage(r: Refusal, names: Map<string, string>): string {
  if (!r.existing || r.existing.id === undefined) return r.message;
  const id = r.existing.id;
  if (r.covered) return `Already on Codacy as rule ${id}.`;
  return (
    `Rule ${id} already ignores this path for ${toolsCell(r.existing.tools, names)}. ` +
    `Change its tools with 'codacy ignore-rule ${id} --tools <tools>' or '--all-tools'.`
  );
}

function printAddResult(added: IgnoreRule[], refusals: Refusal[], names: Map<string, string>, dryRun: boolean): void {
  const count = added.length;
  const summary = `${count} ignore ${pluralize("rule", count)} ${dryRun ? "would be added" : "added"}.`;
  console.log(`\n${!dryRun && count > 0 ? `${ansis.green("✓")} ` : ""}${summary}`);
  if (count > 0) {
    const table = createTable({ head: ["ID", "Path", "Type", "Tools"] });
    for (const r of added) {
      table.push([r.id === undefined ? ansis.dim("-") : String(r.id), sanitizeText(r.path), r.type, toolsCell(r.tools, names)]);
    }
    console.log(table.toString());
  }
  // A stored rule that covers the tools is what the caller asked for, so it is
  // listed apart from the refusals that fail the run.
  const onCodacy = refusals.filter((r) => r.covered);
  if (onCodacy.length > 0) {
    console.log(`\n${onCodacy.length} already on Codacy:`);
    printRefusals(onCodacy, names);
  }
  const notAdded = refusals.filter((r) => !r.covered);
  if (notAdded.length > 0) {
    const n = notAdded.length;
    const verb = dryRun ? "wouldn't be" : n === 1 ? "wasn't" : "weren't";
    console.log(`\n${n} ignore ${pluralize("rule", n)} ${verb} added:`);
    printRefusals(notAdded, names);
  }
  if (dryRun) console.log(ansis.dim("\nDry run — nothing was added. Drop --dry-run to apply."));
}

function printRefusals(refusals: Refusal[], names: Map<string, string>): void {
  const table = createTable({ head: ["Path", "Type", "Reason"] });
  for (const r of refusals) {
    table.push([sanitizeText(r.path), r.type, sanitizeText(refusalMessage(r, names))]);
  }
  console.log(table.toString());
}

// ── Delete ────────────────────────────────────────────────────────────

async function deleteRules(repo: Repo, filters: IgnoreRuleFilters, opts: Options, json: boolean): Promise<void> {
  const dryRun = Boolean(opts.dryRun);
  const spinner = json ? undefined : ora("Fetching ignore rules...").start();
  const [listing, names] = await Promise.all([
    // Codacy defaults have no ID and can't be deleted, so they are never fetched here.
    fetchIgnoreRules(repo.provider, repo.organization, repo.repository, {
      ...filters,
      sources: filters.sources ?? ["user", "autoconfig"],
    }),
    fetchRuleToolNames(repo.provider, repo.organization, repo.repository),
  ]).finally(() => spinner?.stop());
  const doomed = listing.rules.filter((r) => r.id !== undefined);
  const name = sanitizeText(repo.repository);
  const report = (deleted: IgnoreRule[], extra: Record<string, unknown> = {}) =>
    printJson({ dryRun, deleted: deleted.map((r) => ruleJson(r, names)), ...extra });

  if (doomed.length === 0) {
    if (json) report([]);
    else console.log(ansis.dim(`\nNo stored ignore rules match, so nothing was deleted from ${name}.`));
    return;
  }
  if (!json) printDeletePlan(doomed, names, name, dryRun);
  if (dryRun) {
    if (json) report(doomed);
    else console.log(ansis.dim("\nDry run — nothing was deleted. Drop --dry-run to apply."));
    return;
  }

  const count = doomed.length;
  const confirmed =
    opts.skipConfirmation ||
    (await confirmAction(`Delete ${count} ignore ${pluralize("rule", count)} from ${name}? This cannot be undone.`));
  if (!confirmed) {
    if (json) report([], { aborted: true });
    else console.log(ansis.dim(`Aborted — nothing was deleted. ${ABORT_HINT}`));
    return;
  }

  const deleted = await deleteInBatches(repo, doomed, json, report);
  if (json) report(deleted);
  else console.log(`${ansis.green("✓")} Deleted ${count} ignore ${pluralize("rule", count)} from ${name}.`);
}

function printDeletePlan(doomed: IgnoreRule[], names: Map<string, string>, name: string, dryRun: boolean): void {
  const count = doomed.length;
  console.log(`\n${dryRun ? "Would delete" : "Deleting"} ${ansis.bold(String(count))} ignore ${pluralize("rule", count)} from ${name}:\n`);
  console.log(rulesTable(doomed, names));
}

// Batches go one at a time, so a failure leaves the earlier ones deleted. They
// are reported in both modes before the error.
async function deleteInBatches(
  repo: Repo,
  doomed: IgnoreRule[],
  json: boolean,
  report: (deleted: IgnoreRule[], extra?: Record<string, unknown>) => void,
): Promise<IgnoreRule[]> {
  const deleted: IgnoreRule[] = [];
  const progress = json ? undefined : ora("Deleting ignore rules...").start();
  try {
    for (const batch of chunk(doomed, MAX_RULES_PER_REQUEST)) {
      await RepositoryService.deleteRepositoryIgnoreRules(repo.provider, repo.organization, repo.repository, {
        ids: batch.map((r) => r.id as number),
      });
      deleted.push(...batch);
    }
  } catch (err) {
    progress?.stop();
    if (json) report(deleted, { error: errorReason(err) });
    else if (deleted.length > 0) console.log(`Deleted ${deleted.length} of ${doomed.length} ignore rules before the error.`);
    throw err;
  }
  progress?.stop();
  return deleted;
}
