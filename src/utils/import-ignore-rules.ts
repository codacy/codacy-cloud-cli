import ansis from "ansis";
import pluralize from "pluralize";
import type ora from "ora";
import { CodacyConfig } from "../types/codacy-config";
import { Tool } from "../api/client/models/Tool";
import { IgnoreRuleType } from "../api/client/models/IgnoreRuleType";
import { ApiError } from "../api/client/core/ApiError";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { chunk, ImportFailure, resolveToolId } from "./import-config";
import { errorReason } from "./error";
import { createTable } from "./output";
import { sanitizeText } from "./sanitize";

/** The add endpoint takes 1 to 100 rules per request. */
export const MAX_RULES_PER_REQUEST = 100;

export interface PlannedRule {
  /** What is sent: the pattern as written, or the literal path without its escapes. */
  path: string;
  type: IgnoreRuleType;
  /** Tool UUIDs. Empty means every tool. */
  tools: string[];
  toolNames: string[];
  /** The pattern as written in the config, for printing. */
  source: string;
}

export interface SkippedRule {
  pattern: string;
  /** Empty means every tool (a global pattern). */
  toolNames: string[];
  error: "InvalidPattern" | "LimitReached" | "UnknownTool" | "LeadingSlash";
  message: string;
}

export interface IgnoreRulesPlan {
  /** Global rules first, then tool rules, each in file order. One rule per (path, type). */
  planned: PlannedRule[];
  /** Patterns the CLI doesn't send. */
  skipped: SkippedRule[];
}

export interface IgnoreRulesOutcome {
  added: PlannedRule[];
  alreadyExists: PlannedRule[];
  /** Rules the API refused, other than AlreadyExists. */
  refused: SkippedRule[];
  /** Batches that failed as a whole. The only part of the rules step that counts as an import error. */
  errors: ImportFailure[];
  /** The repository has a Codacy configuration file (409), so no rules were sent after it. */
  configurationFile: boolean;
}

const GLOB_SPECIAL = /[*?[\]{}()]/;

/**
 * A literal path with a `/` goes as a `file` rule without its escapes, the way stored
 * single-file rules look. Everything else goes as a `glob`, as written: a literal without
 * `/` matches that name in every folder in the Analysis CLI, which a `file` rule wouldn't.
 */
export function toRule(pattern: string): { path: string; type: IgnoreRuleType } {
  const asGlob = { path: pattern, type: "glob" as const };
  if (/^[!#/]/.test(pattern)) return asGlob;
  let literal = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\" && i + 1 < pattern.length) {
      literal += pattern[++i];
      continue;
    }
    if (GLOB_SPECIAL.test(c)) return asGlob;
    literal += c;
  }
  const segments = literal.split("/");
  const isPath =
    segments.length > 1 && segments.every((s) => s !== "" && s !== "." && s !== "..");
  return isPath ? { path: literal, type: "file" } : asGlob;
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

/**
 * Turns the global `exclude` into rules for every tool and each tool's `exclude` into rules
 * for that tool. A pattern on several tools becomes one rule with all of them, because the
 * API refuses a second rule with the same path and type whatever its tools. A pattern that
 * is also global stays global only.
 */
export function planIgnoreRules(config: CodacyConfig, allTools: Tool[]): IgnoreRulesPlan {
  const planned = new Map<string, PlannedRule>();
  const skipped = new Map<string, Omit<SkippedRule, "message">>();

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
  };
}

/**
 * Adds the rules 100 at a time, in plan order, so that past a limit the API keeps the earlier
 * rules. A 409 stops the step. Any other failure marks that batch and the next one still goes.
 */
export async function sendIgnoreRules(
  provider: string,
  organization: string,
  repository: string,
  planned: PlannedRule[],
  reason: string,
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
        { rules: batch.map((r) => ({ path: r.path, type: r.type, tools: r.tools, reason })) },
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

/** Prints what the rules step did, or would do in a dry run, and every pattern it didn't import. */
export function printIgnoreRulesOutcome(
  skipped: SkippedRule[],
  outcome: IgnoreRulesOutcome,
  options: { dryRun: boolean; repository: string; configPath: string; plannedCount: number },
): void {
  console.log();
  if (outcome.configurationFile) {
    console.log(
      ansis.yellow(
        `⚠ ${sanitizeText(options.repository)} has a Codacy configuration file, so Codacy reads ignores from it. ` +
          `The ${options.plannedCount} exclude ${pluralize("pattern", options.plannedCount)} in ${sanitizeText(options.configPath)} ` +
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

  if (outcome.alreadyExists.length > 0) {
    console.log(ansis.dim(`${outcome.alreadyExists.length} already on Codacy.`));
  }

  const notImported = [...skipped, ...outcome.refused];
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
