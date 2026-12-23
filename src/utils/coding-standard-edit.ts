import pluralize from "pluralize";
import { ApiError } from "../api/client/core/ApiError";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { OrganizationService } from "../api/client/services/OrganizationService";
import { ToolsService } from "../api/client/services/ToolsService";
import type { CodingStandard } from "../api/client/models/CodingStandard";
import type { ConfiguredParameter } from "../api/client/models/ConfiguredParameter";
import type { ConfiguredPattern } from "../api/client/models/ConfiguredPattern";
import type { Tool } from "../api/client/models/Tool";
import {
  allNames,
  draftsOf,
  fetchStandardPatterns,
  fetchStandardRepositories,
  fetchStandards,
  refuseDraft,
  refuseInBoth,
  resolveStandard,
} from "./coding-standards";
import { errorReason } from "./error";
import { ToolCatalog } from "./ignore-rules";
import { mapWithConcurrency } from "./repo-tree";
import { sanitizeText } from "./sanitize";

// A live coding standard can't be edited. Codacy copies it to a draft, the
// changes go to the draft, and publishing the draft replaces the live standard.

const CONCURRENCY = 10;

/** The names are the command's options. */
export interface EditRequest {
  enableTools?: string[];
  disableTools?: string[];
  enablePatterns?: string[];
  disablePatterns?: string[];
  /** For the only pattern in `enablePatterns`. */
  parameter?: ConfiguredParameter[];
}

export interface ToolChange {
  uuid: string;
  name: string;
  enabled: boolean;
}

export interface PatternChange {
  id: string;
  toolUuid: string;
  tool: string;
  /** Left out when only parameters change. */
  enabled?: boolean;
  parameters?: ConfiguredParameter[];
}

export interface Edits {
  tools: ToolChange[];
  patterns: PatternChange[];
}

export interface EditPlan {
  standard: CodingStandard;
  /** On or off, for every tool the standard has an entry for. */
  current: Map<string, boolean>;
  changes: Edits;
  unchanged: Edits;
  /** Linked now, and still linked after the edit. */
  repositories: string[];
  /** Linked now, but Codacy leaves them out of the draft. */
  unlinkedRepositories: string[];
  /** Tools the draft adds and would turn on. The edit turns them off again. */
  keptOff: Array<{ uuid: string; name: string }>;
  /** Drafts with the same name. Publishing deletes the ones copied from this standard. */
  draftIds: number[];
}

/** Read everything the edit needs and check it. Writes nothing. */
export async function planEdit(
  provider: string,
  organization: string,
  nameOrId: string,
  request: EditRequest,
): Promise<EditPlan> {
  const standards = await fetchStandards(provider, organization);
  const standard = resolveStandard(standards, nameOrId, `codacy standards ${provider} ${organization}`);
  refuseDraft(standard);

  // First, because it tells members that they need Write.
  const current = await fetchToolStates(provider, organization, standard.id);
  const resolver = new ToolCatalog();
  const catalog = new Map((await resolver.all()).map((t) => [t.uuid, t]));

  const tools = await planTools(standard, current, resolver, catalog, request);
  const patterns = await planPatterns(
    provider,
    organization,
    standard,
    current,
    catalog,
    tools.changes,
    request,
  );
  const plan: EditPlan = {
    standard,
    current,
    changes: { tools: tools.changes, patterns: patterns.changes },
    unchanged: { tools: tools.unchanged, patterns: patterns.unchanged },
    repositories: [],
    unlinkedRepositories: [],
    keptOff: [],
    draftIds: draftsOf(standard, standards).map((d) => d.id),
  };
  // Without a change there is no draft, so nothing below would happen.
  if (isEmptyEdit(plan.changes)) return plan;

  const linked = await fetchStandardRepositories(provider, organization, standard.id);
  const unlinked = await repositoriesWithoutLanguage(provider, organization, standard, linked);
  const requested = new Set(tools.changes.map((t) => t.uuid));
  return {
    ...plan,
    repositories: linked.filter((r) => !unlinked.has(r)),
    unlinkedRepositories: linked.filter((r) => unlinked.has(r)),
    // Codacy decides what is on in a compliance standard.
    keptOff: standard.complianceType
      ? []
      : [...catalog.values()]
          .filter((t) => !current.has(t.uuid) && !requested.has(t.uuid) && t.enabledByDefault && supports(t, standard))
          .map(({ uuid, name }) => ({ uuid, name })),
  };
}

export const isEmptyEdit = ({ tools, patterns }: Edits): boolean =>
  tools.length + patterns.length === 0;

/** Codacy adds to a draft every tool that supports one of its languages. */
const supports = (tool: Tool, standard: CodingStandard): boolean =>
  tool.languages.some((l) => standard.languages.includes(l));

/** On or off, for every tool the standard has an entry for. */
async function fetchToolStates(
  provider: string,
  organization: string,
  standardId: number,
): Promise<Map<string, boolean>> {
  const { data } = await CodingStandardsService.listCodingStandardTools(
    provider,
    organization,
    standardId,
  );
  return new Map(data.map((t) => [t.uuid, t.isEnabled]));
}

async function planTools(
  standard: CodingStandard,
  current: Map<string, boolean>,
  resolver: ToolCatalog,
  catalog: Map<string, Tool>,
  request: EditRequest,
): Promise<{ changes: ToolChange[]; unchanged: ToolChange[] }> {
  const resolve = async (inputs: string[] = []) => [
    ...new Set((await resolver.resolve(inputs)).map((uuid) => uuid.toLowerCase())),
  ];
  const enable = await resolve(request.enableTools);
  const disable = await resolve(request.disableTools);
  const nameOf = (uuid: string) => catalog.get(uuid)?.name ?? uuid;

  // A UUID passes through `resolve` unchecked, so a typo is caught here.
  const unknown = [...enable, ...disable].filter((u) => !catalog.has(u) && !current.has(u));
  if (unknown.length > 0) {
    throw new Error(`${pluralize("Tool", unknown.length)} not found: ${allNames(unknown)}.`);
  }
  refuseInBoth("--enable-tools and --disable-tools", enable, disable, nameOf);
  // Codacy ignores a tool that isn't in the draft, without an error.
  const unsupported = enable.filter((uuid) => {
    const tool = catalog.get(uuid);
    return !current.has(uuid) && tool !== undefined && !supports(tool, standard);
  });
  if (unsupported.length > 0) {
    throw new Error(
      `${allNames(unsupported.map(nameOf))} ${unsupported.length === 1 ? "doesn't" : "don't"} support any language of ${sanitizeText(standard.name)}.`,
    );
  }

  const requested = [
    ...enable.map((uuid) => ({ uuid, name: nameOf(uuid), enabled: true })),
    ...disable.map((uuid) => ({ uuid, name: nameOf(uuid), enabled: false })),
  ];
  const isChange = (t: ToolChange) => (current.get(t.uuid) ?? false) !== t.enabled;
  const changes = requested.filter(isChange);
  if (changes.length > 0) refuseCompliance(standard);
  return { changes, unchanged: requested.filter((t) => !isChange(t)) };
}

async function planPatterns(
  provider: string,
  organization: string,
  standard: CodingStandard,
  current: Map<string, boolean>,
  catalog: Map<string, Tool>,
  toolChanges: ToolChange[],
  request: EditRequest,
): Promise<{ changes: PatternChange[]; unchanged: PatternChange[] }> {
  const enable = [...new Set(request.enablePatterns)];
  const disable = [...new Set(request.disablePatterns)];
  refuseInBoth("--enable-patterns and --disable-patterns", enable, disable);

  const found = await findPatterns(
    provider,
    organization,
    standard,
    [...enable, ...disable],
    current,
    catalog,
  );
  const plans = found.map(({ id, toolUuid, pattern }) =>
    planPattern(
      { id, toolUuid, tool: catalog.get(toolUuid)?.name ?? toolUuid },
      pattern,
      enable.includes(id),
      enable.includes(id) ? (request.parameter ?? []) : [],
    ),
  );
  const changes = plans.flatMap((p) => p.change ?? []);
  if (changes.some((p) => p.enabled !== undefined)) refuseCompliance(standard);

  const isOn = (uuid: string) =>
    toolChanges.find((t) => t.uuid === uuid)?.enabled ?? current.get(uuid);
  // A pattern that is on doesn't run while its tool is off, so "already on" would mislead.
  const needsTool = plans.flatMap((p) => p.change ?? (p.unchanged?.enabled ? p.unchanged : []));
  const offTools = [...new Set(needsTool.filter((p) => !isOn(p.toolUuid)).map((p) => p.tool))];
  if (offTools.length > 0) {
    throw new Error(
      `The patterns of ${allNames(offTools)} can't be changed while the ${pluralize("tool", offTools.length)} ${offTools.length === 1 ? "is" : "are"} off. To change them, turn on the ${pluralize("tool", offTools.length)} with --enable-tools.`,
    );
  }
  return { changes, unchanged: plans.flatMap((p) => p.unchanged ?? []) };
}

/** Split what is asked of one pattern into what changes and what is in place. */
function planPattern(
  target: { id: string; toolUuid: string; tool: string },
  pattern: PatternState,
  enabled: boolean,
  requested: ConfiguredParameter[],
): { change?: PatternChange; unchanged?: PatternChange } {
  const [newParameters, sameParameters] = splitParameters(pattern, requested);
  const switches = pattern.enabled !== enabled;
  const part = (hasSwitch: boolean, parameters: ConfiguredParameter[]) =>
    hasSwitch || parameters.length > 0
      ? {
          ...target,
          ...(hasSwitch && { enabled }),
          ...(parameters.length > 0 && { parameters }),
        }
      : undefined;
  return {
    change: part(switches, newParameters),
    unchanged: part(!switches, sameParameters),
  };
}

type PatternState = Pick<ConfiguredPattern, "patternDefinition" | "enabled" | "parameters">;

interface FoundPattern {
  id: string;
  toolUuid: string;
  pattern: PatternState;
}

/**
 * Codacy ignores an unknown pattern without an error, so look up every one.
 * Patterns newer than the standard are only in the draft, so those are read
 * from the platform.
 */
async function findPatterns(
  provider: string,
  organization: string,
  standard: CodingStandard,
  ids: string[],
  current: Map<string, boolean>,
  catalog: Map<string, Tool>,
): Promise<FoundPattern[]> {
  const newTools = [...catalog.values()]
    .filter((t) => !current.has(t.uuid) && supports(t, standard))
    .map((t) => t.uuid);
  const toolUuids = [...current.keys(), ...newTools];
  const found = new Map<string, FoundPattern>();
  await mapWithConcurrency(ids, CONCURRENCY, async (id) => {
    for (const toolUuid of toolsThatCanHave(id, toolUuids, catalog)) {
      const isInStandard = current.has(toolUuid);
      const pattern =
        (isInStandard
          ? await findPattern(provider, organization, standard.id, toolUuid, id)
          : undefined) ?? (await findNewPattern(toolUuid, id, !isInStandard));
      if (pattern) {
        found.set(id, { id, toolUuid, pattern });
        return;
      }
    }
  });
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new Error(
      `${pluralize("Pattern", missing.length)} not found in ${sanitizeText(standard.name)}: ${allNames(missing)}. Pattern IDs are case-sensitive, and the tool has to support a language of the coding standard. Run 'codacy standard --help' to see how to find them.`,
    );
  }
  return ids.flatMap((id) => found.get(id) ?? []);
}

/** Tools whose patterns can have this ID. Some tools have no prefix to go by. */
function toolsThatCanHave(
  patternId: string,
  uuids: string[],
  catalog: Map<string, Tool>,
): string[] {
  const prefixOf = (uuid: string) => catalog.get(uuid)?.prefix;
  const byPrefix = uuids.filter((u) => prefixOf(u) && patternId.startsWith(prefixOf(u)!));
  return byPrefix.length > 0 ? byPrefix : uuids.filter((u) => !prefixOf(u));
}

/** The search matches any part of a pattern, so look for the exact ID. */
async function findPattern(
  provider: string,
  organization: string,
  standardId: number,
  toolUuid: string,
  id: string,
): Promise<ConfiguredPattern | undefined> {
  const patterns = await fetchStandardPatterns(provider, organization, standardId, toolUuid, { search: id });
  return patterns.find((p) => p.patternDefinition.id === id);
}

/**
 * A pattern the standard doesn't have yet, as the draft will have it: off in a
 * tool that the standard has, and in the platform's default state in a new tool.
 */
async function findNewPattern(
  toolUuid: string,
  id: string,
  isNewTool: boolean,
): Promise<PatternState | undefined> {
  try {
    const { data } = await ToolsService.getPattern(toolUuid, id);
    return {
      patternDefinition: data,
      enabled: isNewTool && data.enabled,
      parameters: data.parameters.map((p) => ({ name: p.name, value: p.default })),
    };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return undefined;
    throw err;
  }
}

/** The requested parameters: first the ones that change, then the ones already set. */
function splitParameters(
  { patternDefinition, parameters }: PatternState,
  requested: ConfiguredParameter[],
): [ConfiguredParameter[], ConfiguredParameter[]] {
  // Codacy ignores an unknown parameter without an error.
  const known = patternDefinition.parameters.map((p) => p.name);
  const unknown = requested.filter((p) => !known.includes(p.name));
  if (unknown.length > 0) {
    const has = known.length > 0 ? `Its parameters are: ${allNames(known)}.` : "It has no parameters.";
    throw new Error(
      `${sanitizeText(patternDefinition.id)} has no parameter named ${allNames(unknown.map((p) => p.name))}. ${has}`,
    );
  }
  const isSet = (p: ConfiguredParameter) =>
    parameters.some((c) => c.name === p.name && c.value === p.value);
  return [requested.filter((p) => !isSet(p)), requested.filter(isSet)];
}

function refuseCompliance(standard: CodingStandard): void {
  if (!standard.complianceType) return;
  throw new Error(
    `Codacy decides which tools and patterns are on in ${sanitizeText(standard.name)}. Only the parameters of its patterns can be changed.`,
  );
}

/** The draft keeps only the repositories that have one of its languages. */
async function repositoriesWithoutLanguage(
  provider: string,
  organization: string,
  standard: CodingStandard,
  linked: string[],
): Promise<Set<string>> {
  const left = new Set(linked);
  let cursor: string | undefined;
  while (left.size > 0) {
    const { data, pagination } = await OrganizationService.listOrganizationRepositories(
      provider,
      organization,
      cursor,
      100,
      undefined,
      "AllSynced",
      standard.languages.join(","),
    );
    for (const repository of data) left.delete(repository.name);
    cursor = pagination?.cursor;
    if (!cursor) break;
  }
  return left;
}

/**
 * Make the draft, change it, check it and publish it. Returns the new ID.
 *
 * Until the publish, a failure deletes the draft and the live standard is
 * untouched.
 */
export async function applyEdit(
  provider: string,
  organization: string,
  plan: EditPlan,
): Promise<number> {
  const { standard } = plan;
  const draftId = await createDraft(provider, organization, standard);

  try {
    const tools = await changeDraft(provider, organization, draftId, plan);
    await checkDraft(provider, organization, draftId, plan, tools);
  } catch (err) {
    throw await afterDiscarding(provider, organization, draftId, err);
  }
  await publishDraft(provider, organization, draftId, standard.name);
  return draftId;
}

/** After an error the publish can still have worked. The draft is then live. */
async function publishDraft(
  provider: string,
  organization: string,
  draftId: number,
  name: string,
): Promise<void> {
  try {
    await CodingStandardsService.promoteDraftCodingStandard(provider, organization, draftId);
  } catch (err) {
    const isLive = await CodingStandardsService.getCodingStandard(provider, organization, draftId)
      .then(({ data }) => !data.isDraft, () => false);
    if (isLive) return;
    if (isRefusal(err)) throw await afterDiscarding(provider, organization, draftId, err);
    throw new Error(
      `Codacy didn't confirm that it published ${sanitizeText(name)}: ${reasonOf(err)}. Run 'codacy standard ${sanitizeText(provider)} ${sanitizeText(organization)} ${draftId}' to check it. If it still says Draft, nothing was changed.`,
    );
  }
}

/** Only a 4xx says that Codacy refused. After a timeout or a 5xx, it can still have worked. */
const isRefusal = (err: unknown): boolean =>
  err instanceof ApiError && err.status >= 400 && err.status < 500;

async function createDraft(
  provider: string,
  organization: string,
  { id, name, languages }: CodingStandard,
): Promise<number> {
  try {
    const { data } = await CodingStandardsService.createCodingStandard(
      provider,
      organization,
      { name, languages },
      undefined,
      id,
    );
    return data.id;
  } catch (err) {
    const list = `codacy standards ${sanitizeText(provider)} ${sanitizeText(organization)}`;
    // Codacy only says that the name is in use, but the user didn't choose one.
    if (err instanceof ApiError && err.status === 409) {
      throw new Error(
        `Nothing was changed. Someone else just updated ${sanitizeText(name)}, or another coding standard has the same name. Run '${list}' to check.`,
      );
    }
    if (isRefusal(err)) throw err;
    throw new Error(
      `${reasonOf(err)}. ${sanitizeText(name)} wasn't changed, but Codacy may have left a draft of it. Run '${list} --drafts' to check.`,
    );
  }
}

/** Returns the state asked for each tool, so that `checkDraft` can compare. */
async function changeDraft(
  provider: string,
  organization: string,
  draftId: number,
  { standard, current, changes }: EditPlan,
): Promise<Map<string, boolean>> {
  const inDraft = await fetchToolStates(provider, organization, draftId);
  const tools = new Map(changes.tools.map((t) => [t.uuid, t.enabled]));
  if (!standard.complianceType) {
    for (const [uuid, isOn] of inDraft) {
      if (isOn && !current.has(uuid) && !tools.has(uuid)) tools.set(uuid, false);
    }
  }

  const uuids = new Set([...tools.keys(), ...changes.patterns.map((p) => p.toolUuid)]);
  for (const uuid of uuids) {
    await CodingStandardsService.updateCodingStandardToolConfiguration(
      provider,
      organization,
      draftId,
      uuid,
      {
        enabled: tools.get(uuid),
        patterns: changes.patterns
          .filter((p) => p.toolUuid === uuid)
          .map(({ id, enabled, parameters }) => ({ id, enabled, parameters })),
      },
    );
  }
  return tools;
}

/** Codacy accepts some changes and ignores them, so read the draft back. */
async function checkDraft(
  provider: string,
  organization: string,
  draftId: number,
  { standard, changes, keptOff, unlinkedRepositories }: EditPlan,
  tools: Map<string, boolean>,
): Promise<void> {
  const [states, inDraft, inLive] = await Promise.all([
    fetchToolStates(provider, organization, draftId),
    fetchStandardRepositories(provider, organization, draftId),
    fetchStandardRepositories(provider, organization, standard.id),
  ]);
  const names = new Map([...changes.tools, ...keptOff].map((t) => [t.uuid, t.name]));
  const wrong = [...tools]
    .filter(([uuid, enabled]) => (states.get(uuid) ?? false) !== enabled)
    .map(([uuid]) => names.get(uuid) ?? uuid);

  await mapWithConcurrency(changes.patterns, CONCURRENCY, async (change) => {
    const saved = await findPattern(provider, organization, draftId, change.toolUuid, change.id);
    const isSaved =
      saved !== undefined &&
      (change.enabled === undefined || saved.enabled === change.enabled) &&
      (change.parameters ?? []).every((p) =>
        saved.parameters.some((s) => s.name === p.name && s.value === p.value),
      );
    if (!isSaved) wrong.push(change.id);
  });
  if (wrong.length > 0) {
    throw new Error(`Codacy didn't save the changes to ${allNames(wrong)}.`);
  }

  // Codacy copies the links when it makes the draft. Someone can change the live
  // ones after that, and publishing would undo it. The plan didn't show these.
  const moved = [
    ...inLive.filter((r) => !inDraft.includes(r) && !unlinkedRepositories.includes(r)),
    ...inDraft.filter((r) => !inLive.includes(r)),
  ];
  if (moved.length > 0) {
    throw new Error(
      `The update would also change which repositories use ${sanitizeText(standard.name)}: ${allNames(moved)}.`,
    );
  }
}

const reasonOf = (err: unknown): string => sanitizeText(errorReason(err)).replace(/\.$/, "");

/** Delete the draft this edit made, and say what is left in the error. */
async function afterDiscarding(
  provider: string,
  organization: string,
  draftId: number,
  cause: unknown,
): Promise<Error> {
  const reason = reasonOf(cause);
  try {
    // A draft that is live now is the coding standard itself. Never delete it.
    const { data } = await CodingStandardsService.getCodingStandard(provider, organization, draftId);
    if (!data.isDraft) {
      return new Error(`${reason}. The coding standard was published with ID ${draftId}.`);
    }
    await CodingStandardsService.deleteCodingStandard(provider, organization, draftId);
    return new Error(`${reason}. Nothing was changed.`);
  } catch (err) {
    // Publishing another draft of the same standard deletes this one.
    if (err instanceof ApiError && err.status === 404) {
      return new Error(
        "Nothing was changed. Someone else deleted the draft, or published another one of the same coding standard. Run the command again.",
      );
    }
    return new Error(
      `${reason}. Nothing was changed, but the draft with ID ${draftId} couldn't be deleted.`,
    );
  }
}
