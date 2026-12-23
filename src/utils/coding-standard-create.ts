import { AnalysisService } from "../api/client/services/AnalysisService";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { RepositoryService } from "../api/client/services/RepositoryService";
import type { CodingStandard } from "../api/client/models/CodingStandard";
import type { Tool } from "../api/client/models/Tool";
import {
  ToolName,
  applyEdit,
  fetchToolStates,
  isRefusal,
  planEdit,
  publishDraft,
  reasonOf,
  refuseNameInUse,
  resolveLanguages,
  supports,
} from "./coding-standard-edit";
import {
  allNames,
  fetchStandards,
  refuseDraft,
  resolveStandard,
} from "./coding-standards";
import type { Org } from "./coding-standard-links";
import { ToolCatalog } from "./ignore-rules";
import { sanitizeText } from "./sanitize";

// A new coding standard is a draft that gets published. A copy of a coding
// standard can't start that way: publishing would replace the original.

/** Exactly one of these. */
export interface CreateSource {
  languages?: string[];
  fromRepository?: string;
  fromStandard?: string;
}

export interface CreatePlan {
  name: string;
  languages: string[];
  /** The tools that will be on. */
  tools: ToolName[];
  /** Tools that read a file in the source repository. The file isn't copied. */
  configurationFileTools: string[];
  repository?: string;
  standard?: CodingStandard;
}

/** Where the languages and the state of each tool come from. */
interface StartingPoint {
  languages: string[];
  isOn: (tool: Tool) => boolean;
  usesConfigurationFile?: (tool: ToolName) => boolean | undefined;
  repository?: string;
  standard?: CodingStandard;
}

/** Read everything the new coding standard needs and check it. Writes nothing. */
export async function planCreate(
  org: Org,
  name: string,
  source: CreateSource,
): Promise<CreatePlan> {
  const standards = await fetchStandards(org.provider, org.organization);
  refuseNameInUse(standards, name);
  const catalog = await new ToolCatalog().all();
  const { isOn, usesConfigurationFile, ...start } = await startingPoint(org, standards, catalog, source);
  const tools = catalog
    .filter((t) => supports(t, start.languages) && isOn(t))
    .map(({ uuid, name }) => ({ uuid, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    name,
    ...start,
    tools,
    configurationFileTools: tools.filter((t) => usesConfigurationFile?.(t)).map((t) => t.name),
  };
}

async function startingPoint(
  org: Org,
  standards: CodingStandard[],
  catalog: Tool[],
  { fromStandard, fromRepository, languages = [] }: CreateSource,
): Promise<StartingPoint> {
  if (fromStandard !== undefined) return startFromStandard(org, standards, fromStandard);
  if (fromRepository !== undefined) return startFromRepository(org, standards, catalog, fromRepository);
  return {
    languages: resolveLanguages(languages, new Map(catalog.map((t) => [t.uuid, t]))),
    isOn: (t) => t.enabledByDefault,
  };
}

async function startFromStandard(
  { provider, organization }: Org,
  standards: CodingStandard[],
  nameOrId: string,
): Promise<StartingPoint> {
  const standard = resolveStandard(standards, nameOrId, `codacy standards ${provider} ${organization}`);
  refuseDraft(standard);
  // An organization has one of each type, so Codacy refuses the copy.
  if (standard.complianceType) {
    throw new Error(`${sanitizeText(standard.name)} can't be copied. An organization can only have one.`);
  }
  const states = await fetchToolStates(provider, organization, standard.id);
  return {
    languages: standard.languages,
    // Tools newer than the original stay off.
    isOn: (t) => states.get(t.uuid) ?? false,
    standard,
  };
}

/**
 * Codacy answers an unknown repository with a default coding standard and no
 * error, so `getRepository` has to come first.
 */
async function startFromRepository(
  { provider, organization }: Org,
  standards: CodingStandard[],
  catalog: Tool[],
  repository: string,
): Promise<StartingPoint> {
  const { data } = await RepositoryService.getRepository(provider, organization, repository);
  const label = sanitizeText(repository);
  // Codacy copies the repository's own settings, which aren't the ones in use.
  if (data.standards.length > 0) {
    const copyable = data.standards.filter((f) => standards.some((s) => s.id === f.id && !s.complianceType));
    const instead = copyable.length > 0
      ? `Use --from-standard with one of these: ${allNames(copyable.map((s) => s.name))}.`
      : "Use --languages or --from-standard.";
    throw new Error(
      `${label} follows ${allNames(data.standards.map((s) => s.name))}. Codacy can't copy the settings that a repository gets from a coding standard. ${instead}`,
    );
  }
  const { languages } = data;
  if (!catalog.some((t) => supports(t, languages))) {
    throw new Error(`Codacy has no tools for the languages of ${label}. Use --languages to choose them.`);
  }

  const tools = (await AnalysisService.listRepositoryTools(provider, organization, repository)).data;
  const settings = new Map(tools.map((t) => [t.uuid, t.settings]));
  return {
    languages,
    // A tool that the repository has no setting for gets Codacy's default.
    isOn: (t) => settings.get(t.uuid)?.isEnabled ?? t.enabledByDefault,
    usesConfigurationFile: (t) => settings.get(t.uuid)?.usesConfigurationFile,
    repository,
  };
}

/** Create the coding standard and return its ID. It has no repositories yet. */
export const applyCreate = (org: Org, plan: CreatePlan): Promise<number> =>
  plan.standard ? copyStandard(org, plan.name, plan.standard) : publishNew(org, plan);

async function publishNew(
  { provider, organization }: Org,
  { name, languages, repository }: CreatePlan,
): Promise<number> {
  let id: number;
  try {
    const { data } = await CodingStandardsService.createCodingStandard(
      provider,
      organization,
      { name, languages },
      repository,
    );
    id = data.id;
  } catch (err) {
    if (isRefusal(err)) throw err;
    throw new Error(
      `${reasonOf(err)}. ${sanitizeText(name)} wasn't created, but Codacy may have left a draft of it. Run 'codacy standards ${sanitizeText(provider)} ${sanitizeText(organization)} --drafts' to check.`,
    );
  }
  await publishDraft(provider, organization, id, name);
  return id;
}

/**
 * `duplicate` makes a live copy with a name that Codacy chooses, so an edit
 * renames it. The edit also keeps off the tools that are newer than the source.
 * If that fails the copy stays, as in the app. Nothing uses it.
 */
async function copyStandard(
  { provider, organization }: Org,
  name: string,
  source: CodingStandard,
): Promise<number> {
  let copy: CodingStandard;
  try {
    copy = (await CodingStandardsService.duplicateCodingStandard(provider, organization, source.id)).data;
  } catch (err) {
    if (isRefusal(err)) throw err;
    throw new Error(
      `${reasonOf(err)}. Codacy may have left a copy of ${sanitizeText(source.name)}. Run 'codacy standards ${sanitizeText(provider)} ${sanitizeText(organization)}' to check.`,
    );
  }

  if (copy.name === name) return copy.id;
  try {
    const plan = await planEdit(provider, organization, String(copy.id), { rename: name });
    return await applyEdit(provider, organization, plan);
  } catch (err) {
    throw new Error(
      `Codacy made the copy as ${sanitizeText(copy.name)} (ID ${copy.id}), but didn't finish renaming it to ${sanitizeText(name)}. ${reasonOf(err)}. If the copy is still there, run 'codacy standard ${sanitizeText(provider)} ${sanitizeText(organization)} ${copy.id} --rename "${sanitizeText(name)}"' to finish.`,
    );
  }
}
