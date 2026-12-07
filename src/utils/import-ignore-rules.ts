import ansis from "ansis";
import pluralize from "pluralize";
import type ora from "ora";
import { CodacyConfig } from "../types/codacy-config";
import { Tool } from "../api/client/models/Tool";
import { IgnoreRule } from "../api/client/models/IgnoreRule";
import { IgnoreRuleType } from "../api/client/models/IgnoreRuleType";
import { NewIgnoreRuleSource } from "../api/client/models/NewIgnoreRuleSource";
import { ApiError } from "../api/client/core/ApiError";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { chunk, ImportFailure, resolveToolId } from "./import-config";
import { errorReason } from "./error";
import { createTable } from "./output";
import { sanitizeText } from "./sanitize";

export const MAX_RULES_PER_REQUEST = 100;

// The reason `--source autoconfig` writes. A stored autoconfig rule with it was added by auto-configuration.
export const AUTOCONFIG_REASON = "Auto-configuration";

export interface PlannedRule {
  path: string;
  type: IgnoreRuleType;
  tools: string[];
  toolNames: string[];
  source: string;
}

export interface SkippedRule {
  pattern: string;
  toolNames: string[];
  error: "InvalidPattern" | "LimitReached" | "UnknownTool" | "LeadingSlash" | "AlreadyIgnored";
  message: string;
}

// A rule stored on Codacy, as printed: the pattern, its tools and who added it.
export interface StoredRuleLine {
  pattern: string;
  toolNames: string[];
  addedBy: string;
}

export interface IgnoreRulesPlan {
  planned: PlannedRule[];
  skipped: SkippedRule[];
  coveredByDefaults: string[];
  // Planned rules whose tools a stored rule already covers, with the stored rule's tools.
  onCodacy?: StoredRuleLine[];
  // Rules auto-configuration added before that this import doesn't plan (--source autoconfig only).
  otherAutoconfig?: StoredRuleLine[];
}

export interface StoredIgnoreRules {
  hasCodacyConfigurationFile: boolean;
  rules: IgnoreRule[];
}

export interface IgnoreRulesOutcome {
  added: PlannedRule[];
  alreadyExists: PlannedRule[];
  refused: SkippedRule[];
  errors: ImportFailure[];
  configurationFile: boolean;
}

const GLOB_SPECIAL = /[*?[\]{}()]/;

// Mirrors foundation's CodacyDefaultIgnores, which the server applies to every repository.
const DEFAULT_IGNORED_FOLDERS = [
  "node_modules",
  "bower_components",
  "vendor",
  "thirdParty",
  "thirdparty",
  "third_Party",
  "third_party",
  "third-Party",
  "third-party",
  "sample",
  "samples",
  "release",
  "releases",
  "build",
  "builds",
  "dist",
  "external",
  "libs",
];

const DEFAULT_IGNORED_FILE_ENDINGS = [
  ".min.css",
  "-min.css",
  ".min.js",
  "-min.js",
  "d3.js",
  "angular.js",
  "angular-resource.js",
  "select2.js",
  "select2-resource.js",
  "-ace.js",
  "typeahead.js",
  "jquery-ui.js",
  "reveal.js",
  "three.js",
  "chart.js",
  "jquery.js",
  "underscore.js",
  "lodash.js",
  "bootstrap.js",
  "bootstrap.css",
  "font-awesome.css",
  ".Designer.cs",
  ".designer.cs",
];

function literalOf(text: string): string | undefined {
  let literal = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && i + 1 < text.length) {
      literal += text[++i];
      continue;
    }
    if (GLOB_SPECIAL.test(c)) return undefined;
    literal += c;
  }
  return literal;
}

export function toRule(pattern: string): { path: string; type: IgnoreRuleType } {
  const asGlob = { path: pattern, type: "glob" as const };
  if (/^[!#/]/.test(pattern)) return asGlob;
  const literal = literalOf(pattern);
  if (literal === undefined) return asGlob;
  const segments = literal.split("/");
  const isPath =
    segments.length > 1 && segments.every((s) => s !== "" && s !== "." && s !== "..");
  return isPath ? { path: literal, type: "file" } : asGlob;
}

export function coveredByDefaults(pattern: string): boolean {
  if (/^[!#/]/.test(pattern)) return false;
  const segments = pattern.split("/");
  const last = segments[segments.length - 1];
  const ending = literalOf(last.startsWith("*") && !last.startsWith("**") ? last.slice(1) : last);
  if (ending !== undefined && DEFAULT_IGNORED_FILE_ENDINGS.some((e) => ending.endsWith(e))) {
    return true;
  }
  return segments.slice(0, -1).some((segment) => {
    const folder = literalOf(segment);
    return folder !== undefined && DEFAULT_IGNORED_FOLDERS.some((f) => folder.endsWith(f));
  });
}

const ruleKey = (rule: { path: string; type: IgnoreRuleType }) => `${rule.type}\0${rule.path}`;

function skipMessage(skip: Omit<SkippedRule, "message">): string {
  if (skip.error === "LeadingSlash") {
    return `A leading / matches nothing in the Codacy Analysis CLI. Write ${skip.pattern.replace(/^\/+/, "")} instead.`;
  }
  return skip.toolNames.length === 1
    ? `Tool ${skip.toolNames[0]} isn't on Codacy.`
    : `Tools ${skip.toolNames.join(", ")} aren't on Codacy.`;
}

export function planIgnoreRules(config: CodacyConfig, allTools: Tool[]): IgnoreRulesPlan {
  const planned = new Map<string, PlannedRule>();
  const skipped = new Map<string, Omit<SkippedRule, "message">>();
  const covered = new Set<string>();

  const skip = (pattern: string, error: "UnknownTool" | "LeadingSlash", toolName?: string) => {
    const key = `${error}\0${pattern}`;
    const existing = skipped.get(key);
    if (!existing) {
      skipped.set(key, { pattern, error, toolNames: toolName ? [toolName] : [] });
    } else if (toolName && !existing.toolNames.includes(toolName)) {
      existing.toolNames.push(toolName);
    }
  };

  const globalPatterns = new Set(config.exclude ?? []);
  for (const pattern of globalPatterns) {
    if (pattern.startsWith("/")) {
      skip(pattern, "LeadingSlash");
      continue;
    }
    if (coveredByDefaults(pattern)) {
      covered.add(pattern);
      continue;
    }
    const rule = toRule(pattern);
    if (!planned.has(ruleKey(rule))) {
      planned.set(ruleKey(rule), { ...rule, tools: [], toolNames: [], source: pattern });
    }
  }
  const globalKeys = new Set(planned.keys());

  for (const configTool of config.tools) {
    const patterns = configTool.exclude ?? [];
    if (patterns.length === 0) continue;
    const tool = resolveToolId(configTool.toolId, allTools);
    for (const pattern of patterns) {
      if (globalPatterns.has(pattern)) continue;
      if (!tool) {
        skip(pattern, "UnknownTool", configTool.toolId);
        continue;
      }
      if (pattern.startsWith("/")) {
        skip(pattern, "LeadingSlash", tool.name);
        continue;
      }
      if (coveredByDefaults(pattern)) {
        covered.add(pattern);
        continue;
      }
      const rule = toRule(pattern);
      const key = ruleKey(rule);
      if (globalKeys.has(key)) continue;
      const existing = planned.get(key);
      if (!existing) {
        planned.set(key, { ...rule, tools: [tool.uuid], toolNames: [tool.name], source: pattern });
      } else if (!existing.tools.includes(tool.uuid)) {
        existing.tools.push(tool.uuid);
        existing.toolNames.push(tool.name);
      }
    }
  }

  return {
    planned: [...planned.values()],
    skipped: [...skipped.values()].map((s) => ({ ...s, message: skipMessage(s) })),
    coveredByDefaults: [...covered],
  };
}

// Every stored rule of the repository, all pages, without the Codacy defaults.
export async function fetchStoredIgnoreRules(
  provider: string,
  organization: string,
  repository: string,
): Promise<StoredIgnoreRules> {
  const rules: IgnoreRule[] = [];
  let hasCodacyConfigurationFile = false;
  let cursor: string | undefined;
  do {
    const response = await RepositoryService.listRepositoryIgnoreRules(
      provider,
      organization,
      repository,
      cursor,
      100,
    );
    hasCodacyConfigurationFile = response.hasCodacyConfigurationFile;
    rules.push(...response.data.filter((r) => r.source !== "default"));
    cursor = response.pagination?.cursor;
  } while (cursor);
  return { hasCodacyConfigurationFile, rules };
}

function addedBy(rule: IgnoreRule): string {
  if (rule.source !== "autoconfig") return "user";
  return rule.reason === AUTOCONFIG_REASON ? "auto-configuration" : "autoconfig (other)";
}

const isFromAutoconfig = (rule: IgnoreRule) =>
  rule.source === "autoconfig" && rule.reason === AUTOCONFIG_REASON;

// Classifies the planned rules against the stored ones, keyed on (path, type) as the API does:
// covered rules are not sent, and a rule whose path has a rule for other tools is not imported.
export function applyStoredRules(
  plan: IgnoreRulesPlan,
  stored: IgnoreRule[],
  allTools: Tool[],
  options: { listOtherAutoconfig: boolean },
): IgnoreRulesPlan {
  const names = new Map(allTools.map((t) => [t.uuid, t.name]));
  const toolNames = (uuids: string[]) => uuids.map((u) => names.get(u) ?? u);
  const byKey = new Map(stored.map((r) => [ruleKey(r), r]));
  const planned: PlannedRule[] = [];
  const skipped = [...plan.skipped];
  const onCodacy: StoredRuleLine[] = [];

  for (const rule of plan.planned) {
    const existing = byKey.get(ruleKey(rule));
    if (!existing) {
      planned.push(rule);
      continue;
    }
    // Empty tools means every tool. null: the rule is for every tool and the stored one isn't.
    const uncovered =
      existing.tools.length === 0
        ? []
        : rule.tools.length === 0
          ? null
          : rule.toolNames.filter((_, i) => !existing.tools.includes(rule.tools[i]));
    if (uncovered !== null && uncovered.length === 0) {
      onCodacy.push({ pattern: rule.source, toolNames: toolNames(existing.tools), addedBy: addedBy(existing) });
      continue;
    }
    const fix =
      uncovered === null
        ? "Make that rule apply to every tool on Codacy."
        : `Add the ${pluralize("tool", uncovered.length)} to that rule on Codacy.`;
    skipped.push({
      pattern: rule.source,
      toolNames: uncovered ?? [],
      error: "AlreadyIgnored",
      message: `This path already has a rule for ${toolNames(existing.tools).join(", ")}. ${fix}`,
    });
  }

  const listed = new Set([
    ...plan.planned.map(ruleKey),
    ...[...plan.coveredByDefaults, ...plan.skipped.map((s) => s.pattern)].map((p) => ruleKey(toRule(p))),
  ]);
  const otherAutoconfig = options.listOtherAutoconfig
    ? stored
        .filter((r) => isFromAutoconfig(r) && !listed.has(ruleKey(r)))
        .map((r) => ({ pattern: r.path, toolNames: toolNames(r.tools), addedBy: "auto-configuration" }))
    : [];

  return { ...plan, planned, skipped, onCodacy, otherAutoconfig };
}

export async function sendIgnoreRules(
  provider: string,
  organization: string,
  repository: string,
  planned: PlannedRule[],
  origin: { source: NewIgnoreRuleSource; reason: string },
  options: { dryRun: boolean; spinner?: ReturnType<typeof ora> },
): Promise<IgnoreRulesOutcome> {
  const outcome: IgnoreRulesOutcome = {
    added: [],
    alreadyExists: [],
    refused: [],
    errors: [],
    configurationFile: false,
  };
  const batches = chunk(planned, MAX_RULES_PER_REQUEST);
  for (const [index, batch] of batches.entries()) {
    if (options.spinner) {
      const verb = options.dryRun ? "Checking" : "Adding";
      options.spinner.text =
        batches.length > 1
          ? `${verb} ignore rules (batch ${index + 1} of ${batches.length})...`
          : `${verb} ignore rules...`;
    }
    try {
      const response = await RepositoryService.addRepositoryIgnoreRules(
        provider,
        organization,
        repository,
        { rules: batch.map((r) => ({ path: r.path, type: r.type, tools: r.tools, ...origin })) },
        options.dryRun,
      );
      // Every rule comes back in `successful` or `failed`, with its path as sent.
      const failed = new Map(response.failed.map((f) => [ruleKey(f), f]));
      for (const rule of batch) {
        const refusal = failed.get(ruleKey(rule));
        if (!refusal) {
          outcome.added.push(rule);
        } else if (refusal.error === "AlreadyExists") {
          outcome.alreadyExists.push(rule);
        } else {
          outcome.refused.push({
            pattern: rule.source,
            toolNames: rule.toolNames,
            error: refusal.error,
            message: refusal.message,
          });
        }
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        outcome.configurationFile = true;
        break;
      }
      outcome.errors.push({
        tool: `${batch.length} ignore ${pluralize("rule", batch.length)}`,
        error: errorReason(err),
        status: err instanceof ApiError ? err.status : undefined,
        details: [],
      });
    }
  }
  return outcome;
}

export function printIgnoreRulesOutcome(
  plan: IgnoreRulesPlan,
  outcome: IgnoreRulesOutcome,
  options: { dryRun: boolean; repository: string; configPath: string },
): void {
  console.log();
  if (outcome.configurationFile) {
    const count = plan.planned.length;
    console.log(
      ansis.yellow(
        `⚠ ${sanitizeText(options.repository)} has a Codacy configuration file, so Codacy reads ignores from it. ` +
          `The ${count} exclude ${pluralize("pattern", count)} in ${sanitizeText(options.configPath)} ` +
          `${options.dryRun ? "won't be" : "were not"} imported.`,
      ),
    );
    return;
  }

  const added = outcome.added.length;
  const forEveryTool = outcome.added.filter((r) => r.tools.length === 0).length;
  const forSomeTools = added - forEveryTool;
  const split =
    forEveryTool > 0 && forSomeTools > 0
      ? `, ${forEveryTool} for every tool and ${forSomeTools} for specific tools`
      : forSomeTools > 0
        ? " for specific tools"
        : added > 0
          ? " for every tool"
          : "";
  const summary = `${added} ignore ${pluralize("rule", added)} ${options.dryRun ? "would be added" : "added"}${split}.`;
  console.log(!options.dryRun && added > 0 ? `${ansis.green("✓")} ${summary}` : summary);
  printRows(outcome.added.map((r) => [r.source, toolList(r.toolNames)]));

  // A rule stored since the list call comes back from the API as AlreadyExists, with no tools or author.
  const onCodacy = [
    ...(plan.onCodacy ?? []).map((r) => [r.pattern, toolList(r.toolNames), `added by ${r.addedBy}`]),
    ...outcome.alreadyExists.map((r) => [r.source, "unknown tools", "added by unknown"]),
  ];
  if (onCodacy.length > 0) {
    console.log(ansis.dim(`${onCodacy.length} already on Codacy.`));
    printRows(onCodacy, ansis.dim);
  }
  if (plan.coveredByDefaults.length > 0) {
    console.log(ansis.dim(`${plan.coveredByDefaults.length} already ignored by Codacy's defaults.`));
    printRows(plan.coveredByDefaults.map((p) => [p]), ansis.dim);
  }
  const other = plan.otherAutoconfig ?? [];
  if (other.length > 0) {
    console.log(`${other.length} other ignore ${pluralize("rule", other.length)} from auto-configuration:`);
    printRows(other.map((r) => [r.pattern, toolList(r.toolNames)]));
  }

  const notImported = [...plan.skipped, ...outcome.refused];
  if (notImported.length === 0) return;
  console.log(
    `${notImported.length} exclude ${pluralize("pattern", notImported.length)} ${options.dryRun ? "won't be" : "weren't"} imported:`,
  );
  const table = createTable({ head: ["Pattern", "Tools", "Reason"] });
  for (const s of notImported) {
    table.push([
      sanitizeText(s.pattern),
      s.toolNames.length === 0 ? "All" : s.toolNames.map((n) => sanitizeText(n)).join(", "),
      sanitizeText(s.message),
    ]);
  }
  console.log(table.toString());
}

const toolList = (names: string[]) => (names.length === 0 ? "every tool" : names.join(", "));

// One rule per line, indented, columns aligned.
function printRows(rows: string[][], style: (text: string) => string = (text) => text): void {
  if (rows.length === 0) return;
  const table = createTable({ style: { "padding-left": 2, "padding-right": 0, head: [] } });
  table.push(...rows.map((row) => row.map((cell) => sanitizeText(cell))));
  for (const line of table.toString().split("\n")) console.log(style(line.trimEnd()));
}
