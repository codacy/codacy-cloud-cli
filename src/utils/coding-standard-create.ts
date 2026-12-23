import { ApiError } from "../api/client/core/ApiError";
import { AnalysisService } from "../api/client/services/AnalysisService";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { RepositoryService } from "../api/client/services/RepositoryService";
import type { CodingStandard } from "../api/client/models/CodingStandard";
import type { Tool } from "../api/client/models/Tool";
import {
  ToolName,
  UnconfirmedPublishError,
  afterDiscarding,
  applyEdit,
  isRefusal,
  planEdit,
  reasonOf,
  refuseNameInUse,
  resolveLanguages,
  supports,
} from "./coding-standard-edit";
import {
  allNames,
  fetchStandardTools,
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

/** Read everything the new coding standard needs and check it. Writes nothing. */
export async function planCreate(
  org: Org,
  name: string,
  source: CreateSource,
): Promise<CreatePlan> {
  const standards = await fetchStandards(org.provider, org.organization);
  refuseNameInUse(standards, name);
  if (source.fromStandard !== undefined) {
    return planFromStandard(org, name, standards, source.fromStandard);
  }

  const catalog = await new ToolCatalog().all();
  if (source.fromRepository !== undefined) {
    return planFromRepository(org, name, standards, catalog, source.fromRepository);
  }
  const languages = resolveLanguages(source.languages ?? [], new Map(catalog.map((t) => [t.uuid, t])));
  return {
    name,
    languages,
    tools: toolNames(catalog.filter((t) => t.enabledByDefault && supports(t, languages))),
    configurationFileTools: [],
  };
}

const toolNames = (tools: ToolName[]): ToolName[] =>
  tools
    .map(({ uuid, name }) => ({ uuid, name }))
    .sort((a, b) => a.name.localeCompare(b.name));

async function planFromStandard(
  { provider, organization }: Org,
  name: string,
  standards: CodingStandard[],
  nameOrId: string,
): Promise<CreatePlan> {
  const standard = resolveStandard(standards, nameOrId, `codacy standards ${provider} ${organization}`);
  refuseDraft(standard);
  // An organization has one of each type, so Codacy refuses the copy.
  if (standard.complianceType) {
    throw new Error(`${sanitizeText(standard.name)} can't be copied. An organization can only have one.`);
  }
  return {
    name,
    languages: standard.languages,
    tools: toolNames(await fetchStandardTools(provider, organization, standard.id)),
    configurationFileTools: [],
    standard,
  };
}

/**
 * Codacy answers an unknown repository with a default coding standard and no
 * error, so `getRepository` has to come first.
 */
async function planFromRepository(
  { provider, organization }: Org,
  name: string,
  standards: CodingStandard[],
  catalog: Tool[],
  repository: string,
): Promise<CreatePlan> {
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
  const supported = catalog.filter((t) => supports(t, languages));
  if (supported.length === 0) {
    throw new Error(`Codacy has no tools for the languages of ${label}. Use --languages to choose them.`);
  }

  const tools = (await AnalysisService.listRepositoryTools(provider, organization, repository)).data;
  const settings = new Map(tools.map((t) => [t.uuid, t.settings]));
  // A tool that the repository has no setting for gets Codacy's default.
  const isOn = (t: Tool) => settings.get(t.uuid)?.isEnabled ?? t.enabledByDefault;
  const enabled = toolNames(supported.filter(isOn));
  return {
    name,
    languages,
    tools: enabled,
    configurationFileTools: enabled
      .filter((t) => settings.get(t.uuid)?.usesConfigurationFile)
      .map((t) => t.name),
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
  const label = sanitizeText(name);
  const org = `${sanitizeText(provider)} ${sanitizeText(organization)}`;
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
      `${reasonOf(err)}. ${label} wasn't created, but Codacy may have left a draft of it. Run 'codacy standards ${org} --drafts' to check.`,
    );
  }

  try {
    await CodingStandardsService.promoteDraftCodingStandard(provider, organization, id);
  } catch (err) {
    if (isRefusal(err)) throw await afterDiscarding(provider, organization, id, { name }, err);
    throw new Error(
      `Codacy didn't confirm that ${label} was created: ${reasonOf(err)}. Run 'codacy standard ${org} ${id}' to check it. If it still says Draft, it wasn't created.`,
    );
  }
  return id;
}

/**
 * `duplicate` makes a live copy with a name that Codacy chooses, so an edit
 * renames it. The edit also keeps off the tools that are newer than the source.
 */
async function copyStandard(
  { provider, organization }: Org,
  name: string,
  source: CodingStandard,
): Promise<number> {
  const org = `${sanitizeText(provider)} ${sanitizeText(organization)}`;
  let copy: CodingStandard;
  try {
    copy = (await CodingStandardsService.duplicateCodingStandard(provider, organization, source.id)).data;
  } catch (err) {
    if (isRefusal(err)) throw err;
    // Codacy also answers 500 at the limit of coding standards.
    throw new Error(
      `${reasonOf(err)}. Your organization may have reached its limit of coding standards. Run 'codacy standards ${org}' to check, and to see if Codacy left a copy of ${sanitizeText(source.name)}.`,
    );
  }

  if (copy.name === name) return copy.id;
  try {
    const plan = await planEdit(provider, organization, String(copy.id), {
      name,
      enableTools: [],
      disableTools: [],
      enablePatterns: [],
      disablePatterns: [],
      parameters: [],
    });
    return await applyEdit(provider, organization, plan);
  } catch (err) {
    if (err instanceof UnconfirmedPublishError) {
      throw new Error(
        `Codacy didn't confirm that ${sanitizeText(name)} was created. Run 'codacy standard ${org} ${err.draftId}' to check it. If it still says Draft, it wasn't created, and you can delete ${sanitizeText(copy.name)} (ID ${copy.id}) in Codacy.`,
      );
    }
    throw await afterDeletingCopy(provider, organization, copy, err);
  }
}

/** This command made the copy, and nothing uses it. */
async function afterDeletingCopy(
  provider: string,
  organization: string,
  copy: CodingStandard,
  cause: unknown,
): Promise<Error> {
  const reason = reasonOf(cause);
  try {
    await CodingStandardsService.deleteCodingStandard(provider, organization, copy.id);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 404)) {
      return new Error(
        `${reason}. The copy ${sanitizeText(copy.name)} (ID ${copy.id}) couldn't be deleted. Delete it in Codacy.`,
      );
    }
  }
  return new Error(`${reason}.`);
}
