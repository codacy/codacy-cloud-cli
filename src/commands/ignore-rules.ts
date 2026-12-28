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
  parseScope,
  parseSearch,
  parseSources,
  parseToolList,
  ruleJson,
  rulesTable,
  toolsCell,
} from "../utils/ignore-rules";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { IgnoreRule } from "../api/client/models/IgnoreRule";
import { IgnoreRuleScope } from "../api/client/models/IgnoreRuleScope";
import { IgnoreRuleSource } from "../api/client/models/IgnoreRuleSource";
import { IgnoreRuleType } from "../api/client/models/IgnoreRuleType";
import { NewIgnoreRule } from "../api/client/models/NewIgnoreRule";
import { NewIgnoreRuleSource } from "../api/client/models/NewIgnoreRuleSource";
import { FailedIgnoreRule } from "../api/client/models/FailedIgnoreRule";

const ABORT_HINT = "Pass --skip-confirmation (-y) to bypass this prompt in CI or scripts.";

interface Options {
  search?: string;
  sources?: IgnoreRuleSource[];
  scope?: IgnoreRuleScope;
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
      "--scope <scope>",
      "only rules set on the repository or on the organization (Codacy defaults count as organization)",
      parseScope,
    )
    .option(
      "-t, --tools <tools>",
      "comma-separated tool names or UUIDs: filters the list (rules for every tool match too), or with --add the tools the rule applies to",
      parseToolList,
    )
    .option("-a, --add <pattern>", "add a rule for this path or glob (repeat for several)", collect)
    .option("-T, --type <type>", "with --add: file or glob (default: file for a literal path with a /, glob otherwise)", parseRuleType)
    .option("-r, --reason <reason>", "with --add: reason shown in Codacy")
    .option("--source <source>", "with --add: record the rules as added by user or autoconfig (default: user)", parseNewRuleSource)
    .option(
      "-D, --delete",
      "delete the stored rules that match the filters. With --tools, remove those tools from each rule instead, deleting rules left with none",
    )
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
  $ codacy ignore-rules gh my-org my-repo --scope organization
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
          scope: opts.scope,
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

// Refuses flags that would be ignored, before any request.
function checkOptions(opts: Options): void {
  if (opts.add && opts.delete) {
    throw new Error("--add and --delete can't be used together.");
  }
  if (opts.add) checkAddOptions(opts);
  else checkListOptions(opts);
}

function checkAddOptions(opts: Options): void {
  const filterOnly = [
    opts.search !== undefined && "--search",
    opts.sources && "--sources",
    opts.scope && "--scope",
  ].find(Boolean);
  if (filterOnly) {
    throw new Error(`${filterOnly} filters the listing and doesn't apply to --add.`);
  }
}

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
  if (opts.delete && opts.scope === "organization") {
    throw new Error("Organization rules can't be deleted from a repository. Drop --scope organization.");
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
    const filtered = filters.search !== undefined || filters.sources || filters.scope || filters.tools;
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

// `covered`: the existing rule already ignores the path for the requested tools.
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
  // Only an existing rule that covers the tools counts as success.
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
  // Same inference as `tools --import`.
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

// `AlreadyExists` ignores tools, so compare them with the stored rule.
async function checkExisting(repo: Repo, failed: FailedIgnoreRule[], tools: string[]): Promise<Refusal[]> {
  if (!failed.some((f) => f.error === "AlreadyExists")) return failed;
  let stored: IgnoreRule[];
  try {
    stored = (
      await fetchIgnoreRules(repo.provider, repo.organization, repo.repository, {
        sources: ["user", "autoconfig"],
        scope: "repository",
      })
    ).rules;
  } catch {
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

// With --tools, --delete removes those tools from each rule. A rule left with
// none is deleted. A rule for every tool is left alone: deleting it would also
// stop ignoring the path for the other tools.
interface DeletePlan {
  removedTools: string[];
  deletes: IgnoreRule[];
  changes: { rule: IgnoreRule; tools: string[] }[];
  allTools: IgnoreRule[];
}

function planDelete(rules: IgnoreRule[], tools: string[] | undefined): DeletePlan {
  const stored = rules.filter((r) => r.id !== undefined);
  if (!tools) return { removedTools: [], deletes: stored, changes: [], allTools: [] };
  const plan: DeletePlan = { removedTools: tools, deletes: [], changes: [], allTools: [] };
  for (const rule of stored) {
    const left = rule.tools.filter((t) => !tools.includes(t));
    if (rule.tools.length === 0) plan.allTools.push(rule);
    else if (left.length === 0) plan.deletes.push(rule);
    else if (left.length < rule.tools.length) plan.changes.push({ rule, tools: left });
  }
  return plan;
}

type Report = (deleted: IgnoreRule[], changed: IgnoreRule[], extra?: Record<string, unknown>) => void;

async function deleteRules(repo: Repo, filters: IgnoreRuleFilters, opts: Options, json: boolean): Promise<void> {
  const dryRun = Boolean(opts.dryRun);
  const spinner = json ? undefined : ora("Fetching ignore rules...").start();
  const [listing, names] = await Promise.all([
    // Defaults and organization rules can't be deleted from a repository.
    fetchIgnoreRules(repo.provider, repo.organization, repo.repository, {
      ...filters,
      sources: filters.sources ?? ["user", "autoconfig"],
      scope: "repository",
    }),
    fetchRuleToolNames(repo.provider, repo.organization, repo.repository),
  ]).finally(() => spinner?.stop());
  const plan = planDelete(listing.rules, filters.tools);
  const name = sanitizeText(repo.repository);
  const report: Report = (deleted, changed, extra = {}) =>
    printJson({
      dryRun,
      deleted: deleted.map((r) => ruleJson(r, names)),
      changed: changed.map((r) => ruleJson(r, names)),
      leftAlone: plan.allTools.map((r) => ruleJson(r, names)),
      ...extra,
    });
  const planned = plan.changes.map((c) => ({ ...c.rule, tools: c.tools }));

  if (!json) printDeletePlan(plan, names, name, dryRun);
  if (plan.deletes.length + plan.changes.length === 0 || dryRun) {
    if (json) report(dryRun ? plan.deletes : [], dryRun ? planned : []);
    else if (dryRun) console.log(ansis.dim("\nDry run — nothing was changed. Drop --dry-run to apply."));
    return;
  }

  const confirmed =
    opts.skipConfirmation || (await confirmAction(`${describePlan(plan, names)} in ${name}? This cannot be undone.`));
  if (!confirmed) {
    if (json) report([], [], { aborted: true });
    else console.log(ansis.dim(`Aborted — nothing was changed. ${ABORT_HINT}`));
    return;
  }

  const done = await applyPlan(repo, plan, json, report);
  if (json) report(done.deleted, done.changed);
  else console.log(`${ansis.green("✓")} ${describePlan(plan, names, true)} in ${name}.`);
}

function describePlan(plan: DeletePlan, names: Map<string, string>, past = false): string {
  const d = plan.deletes.length;
  const c = plan.changes.length;
  const parts = [
    d > 0 && `${past ? "Deleted" : "Delete"} ${d} ignore ${pluralize("rule", d)}`,
    c > 0 &&
      `${past ? "removed" : "remove"} ${toolsCell(plan.removedTools, names)} from ${c} ${d > 0 ? "more" : `ignore ${pluralize("rule", c)}`}`,
  ].filter(Boolean) as string[];
  const text = parts.join(" and ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function printDeletePlan(plan: DeletePlan, names: Map<string, string>, name: string, dryRun: boolean): void {
  const { deletes, changes, allTools } = plan;
  if (deletes.length + changes.length === 0) {
    console.log(ansis.dim(`\nNo stored ignore rules match, so nothing was changed in ${name}.`));
  }
  if (deletes.length > 0) {
    const n = deletes.length;
    console.log(`\n${dryRun ? "Would delete" : "Deleting"} ${ansis.bold(String(n))} ignore ${pluralize("rule", n)} from ${name}:\n`);
    console.log(rulesTable(deletes, names));
  }
  if (changes.length > 0) {
    const n = changes.length;
    const removed = toolsCell(plan.removedTools, names);
    console.log(`\n${dryRun ? "Would remove" : "Removing"} ${removed} from ${ansis.bold(String(n))} ignore ${pluralize("rule", n)}:\n`);
    const table = createTable({ head: ["ID", "Path", "Tools", "Tools after"] });
    for (const c of changes) {
      table.push([String(c.rule.id), sanitizeText(c.rule.path), toolsCell(c.rule.tools, names), toolsCell(c.tools, names)]);
    }
    console.log(table.toString());
  }
  if (allTools.length > 0) {
    const n = allTools.length;
    const ids = allTools.map((r) => r.id).join(", ");
    console.log(
      ansis.dim(`\n${n} ${pluralize("rule", n)} for every tool left alone (${ids}). `) +
        ansis.dim("To narrow one, run 'codacy ignore-rule <id> --tools <tools>'."),
    );
  }
}

// Sequential, so on failure it reports what already changed before rethrowing.
async function applyPlan(
  repo: Repo,
  plan: DeletePlan,
  json: boolean,
  report: Report,
): Promise<{ deleted: IgnoreRule[]; changed: IgnoreRule[] }> {
  const deleted: IgnoreRule[] = [];
  const changed: IgnoreRule[] = [];
  const progress = json ? undefined : ora("Updating ignore rules...").start();
  try {
    for (const batch of chunk(plan.deletes, MAX_RULES_PER_REQUEST)) {
      await RepositoryService.deleteRepositoryIgnoreRules(repo.provider, repo.organization, repo.repository, {
        ids: batch.map((r) => r.id as number),
      });
      deleted.push(...batch);
    }
    for (const c of plan.changes) {
      const response = await RepositoryService.updateRepositoryIgnoreRule(
        repo.provider,
        repo.organization,
        repo.repository,
        c.rule.id as number,
        { tools: c.tools },
      );
      changed.push(response.data);
    }
  } catch (err) {
    progress?.stop();
    if (json) report(deleted, changed, { error: errorReason(err) });
    else if (deleted.length + changed.length > 0) {
      console.log(`Deleted ${deleted.length} and changed ${changed.length} ignore rules before the error.`);
    }
    if (isConfigurationFileConflict(err)) {
      throw new Error(`${sanitizeText(repo.repository)} has a Codacy configuration file. ${CONFIGURATION_FILE_NOTICE}`);
    }
    throw err;
  }
  progress?.stop();
  return { deleted, changed };
}
