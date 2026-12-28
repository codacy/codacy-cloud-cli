import ansis from "ansis";
import { InvalidArgumentError } from "commander";
import { IgnoreRule } from "../api/client/models/IgnoreRule";
import { IgnoreRuleScope } from "../api/client/models/IgnoreRuleScope";
import { IgnoreRuleSource } from "../api/client/models/IgnoreRuleSource";
import { IgnoreRuleToolListResponse } from "../api/client/models/IgnoreRuleToolListResponse";
import { IgnoreRuleType } from "../api/client/models/IgnoreRuleType";
import { NewIgnoreRuleSource } from "../api/client/models/NewIgnoreRuleSource";
import { Tool } from "../api/client/models/Tool";
import { ApiError } from "../api/client/core/ApiError";
import { IgnoreRulesService } from "../api/client/services/IgnoreRulesService";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { fetchAllTools } from "./import-config";
import { resolveToolUuids } from "./formatting";
import { createTable, formatFriendlyDate } from "./output";
import { sanitizeText } from "./sanitize";

// Shared by `ignore-rules` and `ignore-rule`.

export const LIST_SOURCES: IgnoreRuleSource[] = ["user", "autoconfig", "default"];
export const NEW_RULE_SOURCES: NewIgnoreRuleSource[] = ["user", "autoconfig"];
export const RULE_SCOPES: IgnoreRuleScope[] = ["repository", "organization"];
export const RULE_TYPES: IgnoreRuleType[] = ["file", "glob"];

export const CONFIGURATION_FILE_NOTICE =
  "Codacy reads ignores from its configuration file, so the repository's rules are inactive. " +
  "Organization rules and Codacy defaults still apply, except to files in include_paths. " +
  "Add the paths to exclude_paths in the configuration file instead.";

export function parseSources(value: string): IgnoreRuleSource[] {
  const sources = splitList(value);
  const unknown = sources.filter((s) => !LIST_SOURCES.includes(s as IgnoreRuleSource));
  if (sources.length === 0 || unknown.length > 0) {
    throw new InvalidArgumentError(`Use one or more of ${LIST_SOURCES.join(", ")}.`);
  }
  return [...new Set(sources)] as IgnoreRuleSource[];
}

export function parseNewRuleSource(value: string): NewIgnoreRuleSource {
  if (!NEW_RULE_SOURCES.includes(value as NewIgnoreRuleSource)) {
    throw new InvalidArgumentError(`Use ${NEW_RULE_SOURCES.join(" or ")}.`);
  }
  return value as NewIgnoreRuleSource;
}

export function parseRuleType(value: string): IgnoreRuleType {
  if (!RULE_TYPES.includes(value as IgnoreRuleType)) {
    throw new InvalidArgumentError(`Use ${RULE_TYPES.join(" or ")}.`);
  }
  return value as IgnoreRuleType;
}

export function parseScope(value: string): IgnoreRuleScope {
  if (!RULE_SCOPES.includes(value as IgnoreRuleScope)) {
    throw new InvalidArgumentError(`Use ${RULE_SCOPES.join(" or ")}.`);
  }
  return value as IgnoreRuleScope;
}

export function parseRuleId(value: string): number {
  const id = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Invalid ignore rule ID: ${value}. Run 'codacy ignore-rules' to see the IDs.`);
  }
  return id;
}

// An empty list would drop the filter, so `--delete` would take every rule.
export function parseToolList(value: string): string[] {
  const tools = splitList(value);
  if (tools.length === 0) {
    throw new InvalidArgumentError("Name at least one tool.");
  }
  return tools;
}

export function parseSearch(value: string): string {
  if (value.trim() === "") {
    throw new InvalidArgumentError("Give the text to search for.");
  }
  return value;
}

// Empty tools means every tool.
export const coversTools = (stored: string[], requested: string[]): boolean =>
  stored.length === 0 || (requested.length > 0 && requested.every((t) => stored.includes(t)));

export const splitList = (value: string): string[] =>
  value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

// Resolves tool names to UUIDs, fetching the catalog once.
export class ToolCatalog {
  private tools?: Promise<Tool[]>;

  all(): Promise<Tool[]> {
    this.tools ??= fetchAllTools();
    return this.tools;
  }

  resolve(tools: string[]): Promise<string[]> {
    return resolveToolUuids(tools, () => this.all());
  }

  // Display only, so a failed lookup falls back to UUIDs.
  async names(): Promise<Map<string, string>> {
    try {
      return new Map((await this.all()).map((t) => [t.uuid, t.name]));
    } catch {
      return new Map();
    }
  }
}

export interface IgnoreRuleFilters {
  search?: string;
  sources?: IgnoreRuleSource[];
  tools?: string[];
  scope?: IgnoreRuleScope;
}

export interface IgnoreRuleListing {
  // Absent for an organization.
  hasCodacyConfigurationFile?: boolean;
  hiddenDefaultsCount?: number;
  rules: IgnoreRule[];
}

// Every page of the listing.
export async function fetchIgnoreRules(
  provider: string,
  organization: string,
  repository: string,
  filters: IgnoreRuleFilters = {},
): Promise<IgnoreRuleListing> {
  const rules: IgnoreRule[] = [];
  let hasCodacyConfigurationFile = false;
  let hiddenDefaultsCount: number | undefined;
  let cursor: string | undefined;
  do {
    const response = await RepositoryService.listRepositoryIgnoreRules(
      provider,
      organization,
      repository,
      cursor,
      100,
      filters.search,
      filters.sources,
      undefined,
      filters.tools,
      filters.scope && [filters.scope],
    );
    hasCodacyConfigurationFile = response.hasCodacyConfigurationFile;
    hiddenDefaultsCount = response.hiddenDefaultsCount;
    rules.push(...response.data);
    cursor = response.pagination?.cursor;
  } while (cursor);
  return { hasCodacyConfigurationFile, hiddenDefaultsCount, rules };
}

// Every page of the organization's own rules, which carry their IDs.
export async function fetchOrganizationIgnoreRules(
  provider: string,
  organization: string,
  filters: IgnoreRuleFilters = {},
): Promise<IgnoreRuleListing> {
  const rules: IgnoreRule[] = [];
  let cursor: string | undefined;
  do {
    const response = await IgnoreRulesService.listOrganizationIgnoreRules(
      provider,
      organization,
      cursor,
      100,
      filters.search,
      filters.sources,
      undefined,
      filters.tools,
    );
    rules.push(...response.data);
    cursor = response.pagination?.cursor;
  } while (cursor);
  return { rules };
}

export const toolNameMap = (response: IgnoreRuleToolListResponse): Map<string, string> =>
  new Map(response.data.filter((t) => t.name !== undefined).map((t) => [t.uuid, t.name as string]));

export const isConfigurationFileConflict = (err: unknown) =>
  err instanceof ApiError && err.status === 409;

export function ruleJson(rule: IgnoreRule, names: Map<string, string>) {
  return {
    id: rule.id,
    path: rule.path,
    type: rule.type,
    source: rule.source,
    scope: rule.scope,
    tools: rule.tools.map((uuid) => ({ uuid, name: names.get(uuid) })),
    reason: rule.reason,
    matchedFiles: rule.matchedFiles,
    createdAt: rule.createdAt,
    createdByName: rule.createdByName,
  };
}

export function toolsCell(tools: string[], names: Map<string, string>): string {
  if (tools.length === 0) return "All";
  return tools.map((uuid) => sanitizeText(names.get(uuid) ?? uuid)).join(", ");
}

const dash = () => ansis.dim("-");

function addedCell(rule: IgnoreRule): string {
  const when = rule.createdAt ? formatFriendlyDate(rule.createdAt) : undefined;
  const who = rule.createdByName ? sanitizeText(rule.createdByName) : undefined;
  if (!when && !who) return dash();
  return [who, when].filter(Boolean).join(", ");
}

function filesCell(rule: IgnoreRule): string {
  if (rule.matchedFiles === undefined) return dash();
  return rule.matchedFiles === 0 ? ansis.yellow("0") : String(rule.matchedFiles);
}

// An organization's own rules all have the same scope and no file count, so those columns are left out.
export function rulesTable(rules: IgnoreRule[], names: Map<string, string>, organizationMode = false): string {
  const table = createTable({
    head: ["ID", "Path", "Type", "Tools", "Source", ...(organizationMode ? [] : ["Scope", "Files"]), "Reason", "Added"],
  });
  for (const rule of rules) {
    table.push([
      rule.id === undefined ? dash() : String(rule.id),
      sanitizeText(rule.path),
      rule.type,
      toolsCell(rule.tools, names),
      rule.source,
      ...(organizationMode ? [] : [rule.scope, filesCell(rule)]),
      rule.reason ? sanitizeText(rule.reason) : dash(),
      addedCell(rule),
    ]);
  }
  return table.toString();
}

export function printRuleCard(rule: IgnoreRule, names: Map<string, string>): void {
  const rows: [string, string][] = [
    ["ID", rule.id === undefined ? dash() : String(rule.id)],
    ["Path", sanitizeText(rule.path)],
    ["Type", rule.type],
    ["Tools", toolsCell(rule.tools, names)],
    ["Source", rule.source],
    ["Scope", rule.scope],
    // The API counts files for a repository only.
    ...(rule.scope === "organization" ? [] : [["Matched files", filesCell(rule)] as [string, string]]),
    ["Reason", rule.reason ? sanitizeText(rule.reason) : dash()],
    ["Added", addedCell(rule)],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, value] of rows) {
    console.log(`${ansis.bold(label.padEnd(width))}  ${value}`);
  }
}
