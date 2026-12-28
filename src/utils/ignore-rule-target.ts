import { Command } from "commander";
import { AddIgnoreRulesResponse } from "../api/client/models/AddIgnoreRulesResponse";
import { IgnoreRule } from "../api/client/models/IgnoreRule";
import { NewIgnoreRule } from "../api/client/models/NewIgnoreRule";
import { UpdateIgnoreRuleBody } from "../api/client/models/UpdateIgnoreRuleBody";
import { IgnoreRulesService } from "../api/client/services/IgnoreRulesService";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { requireAccountToken, resolveAuth } from "./auth";
import {
  CONFIGURATION_FILE_NOTICE,
  IgnoreRuleFilters,
  IgnoreRuleListing,
  fetchIgnoreRules,
  fetchOrganizationIgnoreRules,
  isConfigurationFileConflict,
  toolNameMap,
} from "./ignore-rules";
import { resolveOrganizationArgs, resolveRepoArgs } from "./resolve-repo-args";
import { sanitizeText } from "./sanitize";

// Whose rules a command works on: a repository's, or an organization's with
// --organization-rules. Holds the API calls and the wording that differ.
export interface RuleTarget {
  organizationMode: boolean;
  // Sanitized, to follow "for", "in" or "from".
  name: string;
  // Sanitized positional arguments, for the commands we suggest.
  args: string;
  // What a suggested command needs after its arguments.
  flag: string;
  // Printed after a change. Empty for a repository.
  appliesNote: string;
  // Added to the confirmation questions. Empty for a repository.
  impact: string;
  // What `ignore-rules` lists: for a repository, also the organization's rules and the defaults.
  list(filters: IgnoreRuleFilters): Promise<IgnoreRuleListing>;
  // Only the rules that can be changed here.
  listOwn(filters?: IgnoreRuleFilters): Promise<IgnoreRuleListing>;
  toolNames(): Promise<Map<string, string>>;
  add(rules: NewIgnoreRule[], dryRun: boolean): Promise<AddIgnoreRulesResponse>;
  update(id: number, body: UpdateIgnoreRuleBody): Promise<IgnoreRule>;
  delete(ids: number[]): Promise<void>;
  // The error to show for a failed change.
  explain(err: unknown): unknown;
}

// Resolves the token and the arguments. The refusal of a repository token comes
// first, because resolving the arguments prints a line and can run git.
export function resolveRuleTarget(
  command: Command,
  organizationRules: boolean,
  rawArgs: (string | undefined)[],
  trailingNames: string[],
): { target: RuleTarget; trailingArgs: string[] } {
  const auth = resolveAuth(command);
  if (organizationRules) {
    requireAccountToken(
      auth,
      `codacy ${command.name()} --organization-rules`,
      "organization rules are managed at the organization level",
    );
    const { provider, organization, trailingArgs } = resolveOrganizationArgs(
      rawArgs,
      `${command.name()} --organization-rules`,
      trailingNames,
    );
    return { target: organizationTarget(provider, organization), trailingArgs };
  }
  const { provider, organization, repository, trailingArgs } = resolveRepoArgs(
    rawArgs,
    trailingNames.length,
    command.name(),
    trailingNames,
  );
  return { target: repositoryTarget(provider, organization, repository), trailingArgs };
}

function repositoryTarget(provider: string, organization: string, repository: string): RuleTarget {
  const name = sanitizeText(repository);
  return {
    organizationMode: false,
    name,
    args: sanitizeText(`${provider} ${organization} ${repository}`),
    flag: "",
    appliesNote: "",
    impact: "",
    list: (filters) => fetchIgnoreRules(provider, organization, repository, filters),
    // Defaults and organization rules can't be changed from a repository.
    listOwn: (filters = {}) =>
      fetchIgnoreRules(provider, organization, repository, {
        ...filters,
        sources: filters.sources ?? ["user", "autoconfig"],
        scope: "repository",
      }),
    toolNames: async () =>
      toolNameMap(await RepositoryService.listRepositoryIgnoreRuleTools(provider, organization, repository)),
    add: (rules, dryRun) =>
      RepositoryService.addRepositoryIgnoreRules(provider, organization, repository, { rules }, dryRun),
    update: async (id, body) =>
      (await RepositoryService.updateRepositoryIgnoreRule(provider, organization, repository, id, body)).data,
    delete: (ids) =>
      RepositoryService.deleteRepositoryIgnoreRules(provider, organization, repository, { ids }),
    explain: (err) =>
      isConfigurationFileConflict(err)
        ? new Error(`${name} has a Codacy configuration file. ${CONFIGURATION_FILE_NOTICE}`)
        : err,
  };
}

function organizationTarget(provider: string, organization: string): RuleTarget {
  const list = (filters: IgnoreRuleFilters = {}) =>
    fetchOrganizationIgnoreRules(provider, organization, filters);
  return {
    organizationMode: true,
    name: `the organization ${sanitizeText(organization)}`,
    args: sanitizeText(`${provider} ${organization}`),
    flag: " --organization-rules",
    appliesNote: "Each repository of the organization applies this on its next analysis.",
    impact: " This affects every repository of the organization.",
    list,
    listOwn: list,
    toolNames: async () =>
      toolNameMap(await IgnoreRulesService.listOrganizationIgnoreRuleTools(provider, organization)),
    add: (rules, dryRun) =>
      IgnoreRulesService.addOrganizationIgnoreRules(provider, organization, { rules }, dryRun),
    update: async (id, body) =>
      (await IgnoreRulesService.updateOrganizationIgnoreRule(provider, organization, id, body)).data,
    delete: (ids) => IgnoreRulesService.deleteOrganizationIgnoreRules(provider, organization, { ids }),
    explain: (err) => err,
  };
}
