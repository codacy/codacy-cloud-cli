import ansis from "ansis";
import { InvalidArgumentError } from "commander";
import { IgnoreRule } from "../api/client/models/IgnoreRule";
import { IgnoreRuleSource } from "../api/client/models/IgnoreRuleSource";
import { IgnoreRuleType } from "../api/client/models/IgnoreRuleType";
import { NewIgnoreRuleSource } from "../api/client/models/NewIgnoreRuleSource";
import { Tool } from "../api/client/models/Tool";
import { ApiError } from "../api/client/core/ApiError";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { fetchAllTools } from "./import-config";
import { resolveToolUuids } from "./formatting";
import { createTable, formatFriendlyDate } from "./output";
import { sanitizeText } from "./sanitize";

// Shared by `ignore-rules` and `ignore-rule`. The import path (`tools --import`)
// keeps its own helpers in `import-ignore-rules.ts`.

export const LIST_SOURCES: IgnoreRuleSource[] = ["user", "autoconfig", "default"];
export const NEW_RULE_SOURCES: NewIgnoreRuleSource[] = ["user", "autoconfig"];
export const RULE_TYPES: IgnoreRuleType[] = ["file", "glob"];

export const CONFIGURATION_FILE_NOTICE =
  "Codacy reads ignores from its configuration file, so the stored rules are inactive. " +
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

export function parseRuleId(value: string): number {
  const id = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Invalid ignore rule ID: ${value}. Run 'codacy ignore-rules' to see the IDs.`);
  }
  return id;
}

// A tool list must name at least one tool. An empty one would silently drop the
// filter, and `--delete -y` would then take every stored rule.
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

// Whether a stored rule's tools cover the requested ones. Empty means every tool.
export const coversTools = (stored: string[], requested: string[]): boolean =>
  stored.length === 0 || (requested.length > 0 && requested.every((t) => stored.includes(t)));

export const splitList = (value: string): string[] =>
  value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

/**
 * Resolves tool names (or UUIDs) to UUIDs, fetching the tool catalog at most
 * once. The catalog is kept so the caller can name tools in its output.
 */
export class ToolCatalog {
  private tools?: Promise<Tool[]>;

  all(): Promise<Tool[]> {
    this.tools ??= fetchAllTools();
    return this.tools;
  }

  resolve(tools: string[]): Promise<string[]> {
    return resolveToolUuids(tools, () => this.all());
  }

  // Tool names for output only. A failed lookup falls back to the UUIDs rather
  // than turning a change that already happened into a reported failure.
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
}

export interface IgnoreRuleListing {
  hasCodacyConfigurationFile: boolean;
  hiddenDefaultsCount?: number;
  rules: IgnoreRule[];
}

// Every page of the listing. A repository can hold only so many rules, so
// following the cursor stays a handful of requests.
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
    );
    hasCodacyConfigurationFile = response.hasCodacyConfigurationFile;
    hiddenDefaultsCount = response.hiddenDefaultsCount;
    rules.push(...response.data);
    cursor = response.pagination?.cursor;
  } while (cursor);
  return { hasCodacyConfigurationFile, hiddenDefaultsCount, rules };
}

// The stored rule with this ID, or an error naming where to find the IDs.
// There is no single-rule GET, so this pages the listing.
export async function fetchIgnoreRule(
  provider: string,
  organization: string,
  repository: string,
  id: number,
): Promise<{ rule: IgnoreRule; hasCodacyConfigurationFile: boolean }> {
  const listing = await fetchIgnoreRules(provider, organization, repository, {
    sources: ["user", "autoconfig"],
  });
  const rule = listing.rules.find((r) => r.id === id);
  if (!rule) {
    throw new Error(
      `Ignore rule ${id} not found in ${repository}. Run 'codacy ignore-rules' to see the IDs.`,
    );
  }
  return { rule, hasCodacyConfigurationFile: listing.hasCodacyConfigurationFile };
}

// Names of the tools the stored rules use. A tool Codacy no longer knows has no name.
export async function fetchRuleToolNames(
  provider: string,
  organization: string,
  repository: string,
): Promise<Map<string, string>> {
  const response = await RepositoryService.listRepositoryIgnoreRuleTools(
    provider,
    organization,
    repository,
  );
  return new Map(
    response.data.filter((t) => t.name !== undefined).map((t) => [t.uuid, t.name as string]),
  );
}

export const isConfigurationFileConflict = (err: unknown) =>
  err instanceof ApiError && err.status === 409;

// The fields `--output json` promises for a rule. Tools carry the UUID, which
// the API takes, and the name, when Codacy knows it.
export function ruleJson(rule: IgnoreRule, names: Map<string, string>) {
  return {
    id: rule.id,
    path: rule.path,
    type: rule.type,
    source: rule.source,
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

export function rulesTable(rules: IgnoreRule[], names: Map<string, string>): string {
  const table = createTable({
    head: ["ID", "Path", "Type", "Tools", "Source", "Files", "Reason", "Added"],
  });
  for (const rule of rules) {
    // Paths and reasons are user-supplied; the creator's name comes from the git provider.
    table.push([
      rule.id === undefined ? dash() : String(rule.id),
      sanitizeText(rule.path),
      rule.type,
      toolsCell(rule.tools, names),
      rule.source,
      filesCell(rule),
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
    ["Matched files", filesCell(rule)],
    ["Reason", rule.reason ? sanitizeText(rule.reason) : dash()],
    ["Added", addedCell(rule)],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, value] of rows) {
    console.log(`${ansis.bold(label.padEnd(width))}  ${value}`);
  }
}
