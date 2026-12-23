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
  normalizeName,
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
  rename?: string;
  /** Every language the standard should have. */
  languages?: string[];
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

export interface LanguageChange {
  add: string[];
  remove: string[];
}

interface Settings {
  /** The new name. */
  name?: string;
  languages?: LanguageChange;
}

export interface Edits extends Settings {
  tools: ToolChange[];
  patterns: PatternChange[];
}

export interface ToolName {
  uuid: string;
  name: string;
}

export interface EditPlan {
  standard: CodingStandard;
  /** What the draft is made with. */
  target: Pick<CodingStandard, "name" | "languages">;
  /** On or off, for every tool the standard has an entry for. */
  current: Map<string, boolean>;
  changes: Edits;
  unchanged: Edits;
  /** Linked now, and still linked after the edit. */
  repositories: string[];
  /** Linked now, but Codacy leaves them out of the draft. */
  unlinkedRepositories: string[];
  /** Tools the draft adds and would turn on. The edit turns them off again. */
  keptOff: ToolName[];
  /** Tools the draft turns on by default for a language that the edit adds. */
  addedTools: ToolName[];
  /** Tools that are on now, but support none of the languages after the edit. */
  removedTools: ToolName[];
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

  const settings = planSettings(standard, standards, catalog, request);
  const target = { ...standard, ...settings.target };
  // Codacy leaves a tool out of the draft if it supports none of the languages.
  const isKept = (uuid: string) => {
    const tool = catalog.get(uuid);
    return tool !== undefined && supports(tool, target.languages);
  };
  const kept = new Map([...current].filter(([uuid]) => isKept(uuid)));
  const removedTools = [...current]
    .filter(([uuid, isOn]) => isOn && !isKept(uuid))
    .map(([uuid]) => ({ uuid, name: catalog.get(uuid)?.name ?? uuid }));

  const tools = await planTools(target, kept, resolver, catalog, request);
  const { addedTools, keptOff } = planNewTools(target, current, catalog, settings.changes.languages?.add ?? [], tools);
  const states = new Map([
    ...kept,
    ...addedTools.map(({ uuid }) => [uuid, true] as const),
    ...tools.changes.map(({ uuid, enabled }) => [uuid, enabled] as const),
  ]);
  const patterns = await planPatterns(provider, organization, target, kept, catalog, states, request);
  const plan: EditPlan = {
    standard,
    target: settings.target,
    current,
    changes: { ...settings.changes, tools: tools.changes, patterns: patterns.changes },
    unchanged: {
      ...settings.unchanged,
      tools: tools.unchanged.filter((t) => !removedTools.some((r) => r.uuid === t.uuid)),
      patterns: patterns.unchanged,
    },
    repositories: [],
    unlinkedRepositories: [],
    keptOff: [],
    addedTools: [],
    removedTools: [],
    draftIds: draftsOf(standard, standards).map((d) => d.id),
  };
  // Without a change there is no draft, so nothing below would happen.
  if (isEmptyEdit(plan.changes)) return plan;

  const linked = await fetchStandardRepositories(provider, organization, standard.id);
  const unlinked = await repositoriesWithoutLanguage(provider, organization, target.languages, linked);
  return {
    ...plan,
    repositories: linked.filter((r) => !unlinked.has(r)),
    unlinkedRepositories: linked.filter((r) => unlinked.has(r)),
    keptOff,
    addedTools,
    removedTools,
  };
}

export const isEmptyEdit = ({ name, languages, tools, patterns }: Edits): boolean =>
  name === undefined && languages === undefined && tools.length + patterns.length === 0;

/** Codacy adds to a draft every tool that supports one of its languages. */
export const supports = (tool: Tool, languages: string[]): boolean =>
  tool.languages.some((l) => languages.includes(l));

/** Check the new name and languages, and leave out what is already in place. */
function planSettings(
  standard: CodingStandard,
  standards: CodingStandard[],
  catalog: Map<string, Tool>,
  request: EditRequest,
): { target: EditPlan["target"]; changes: Settings; unchanged: Settings } {
  const name = request.rename ?? standard.name;
  const languages = request.languages
    ? resolveLanguages(request.languages, catalog, standard.languages)
    : standard.languages;

  if (request.rename !== undefined) refuseNameInUse(standards, name, standard.id);

  const add = languages.filter((l) => !standard.languages.includes(l));
  const remove = standard.languages.filter((l) => !languages.includes(l));
  const changesLanguages = add.length + remove.length > 0;
  if (changesLanguages && standard.complianceType) {
    throw new Error(`The languages of ${sanitizeText(standard.name)} can't be changed. Codacy applies it to all languages.`);
  }
  return {
    target: { name, languages },
    changes: {
      ...(name !== standard.name && { name }),
      ...(changesLanguages && { languages: { add, remove } }),
    },
    unchanged: {
      ...(request.rename === standard.name && { name }),
      ...(request.languages && !changesLanguages && { languages: { add: languages, remove: [] } }),
    },
  };
}

/** Codacy refuses this too, but only on the real update. Drafts don't count. */
export function refuseNameInUse(standards: CodingStandard[], name: string, ownId?: number): void {
  const other = standards.find(
    (s) => !s.isDraft && s.id !== ownId && normalizeName(s.name) === normalizeName(name),
  );
  if (other) {
    throw new Error(`Another coding standard is already named ${sanitizeText(other.name)} (ID ${other.id}).`);
  }
}

/** Codacy accepts an unknown language without an error, so match every name. */
export function resolveLanguages(
  requested: string[],
  catalog: Map<string, Tool>,
  current: string[] = [],
): string[] {
  // An older standard can have languages that no tool supports now. They can stay.
  const supported = [...new Set([...catalog.values()].flatMap((t) => t.languages))];
  const known = new Map([...supported, ...current].map((l) => [l.toLowerCase(), l]));
  const unknown = requested.filter((l) => !known.has(l.toLowerCase()));
  if (unknown.length > 0) {
    throw new Error(
      `${pluralize("Language", unknown.length)} not found: ${allNames(unknown)}. Codacy has tools for: ${allNames(supported.sort((a, b) => a.localeCompare(b)))}.`,
    );
  }
  return [...new Set(requested.flatMap((l) => known.get(l.toLowerCase()) ?? []))];
}

/**
 * The tools that the draft adds and turns on by default. The ones for an added
 * language stay on, as in the app. The others are only newer than the standard.
 */
function planNewTools(
  { languages, complianceType }: CodingStandard,
  current: Map<string, boolean>,
  catalog: Map<string, Tool>,
  addedLanguages: string[],
  requested: { changes: ToolChange[]; unchanged: ToolChange[] },
): { addedTools: ToolName[]; keptOff: ToolName[] } {
  // Codacy decides what is on in a compliance standard.
  if (complianceType) return { addedTools: [], keptOff: [] };
  const isIn = (changes: ToolChange[], uuid: string) => changes.some((t) => t.uuid === uuid);
  const newTools = [...catalog.values()].filter(
    (t) => t.enabledByDefault && !current.has(t.uuid) && !isIn(requested.changes, t.uuid) && supports(t, languages),
  );
  // `unchanged` has the new tools that the user asked to turn off.
  const staysOn = (t: Tool) => supports(t, addedLanguages) && !isIn(requested.unchanged, t.uuid);
  const names = (tools: Tool[]) => tools.map(({ uuid, name }) => ({ uuid, name }));
  return {
    addedTools: names(newTools.filter(staysOn)),
    keptOff: names(newTools.filter((t) => !staysOn(t))),
  };
}

/** On or off, for every tool the standard has an entry for. */
export async function fetchToolStates(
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
    return !current.has(uuid) && tool !== undefined && !supports(tool, standard.languages);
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
  /** On or off after the edit. */
  states: Map<string, boolean>,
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

  // A pattern that is on doesn't run while its tool is off, so "already on" would mislead.
  const needsTool = plans.flatMap((p) => p.change ?? (p.unchanged?.enabled ? p.unchanged : []));
  const offTools = [...new Set(needsTool.filter((p) => !states.get(p.toolUuid)).map((p) => p.tool))];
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
    .filter((t) => !current.has(t.uuid) && supports(t, standard.languages))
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
  languages: string[],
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
      languages.join(","),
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
  const draftId = await createDraft(provider, organization, standard, plan.target);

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
export async function publishDraft(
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
export const isRefusal = (err: unknown): boolean =>
  err instanceof ApiError && err.status >= 400 && err.status < 500;

async function createDraft(
  provider: string,
  organization: string,
  { id, name }: CodingStandard,
  target: EditPlan["target"],
): Promise<number> {
  try {
    const { data } = await CodingStandardsService.createCodingStandard(
      provider,
      organization,
      { name: target.name, languages: target.languages },
      undefined,
      id,
    );
    return data.id;
  } catch (err) {
    const list = `codacy standards ${sanitizeText(provider)} ${sanitizeText(organization)}`;
    // Codacy only says that the name is in use, which doesn't help if the edit keeps it.
    if (err instanceof ApiError && err.status === 409 && target.name === name) {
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
  { standard, current, changes, addedTools }: EditPlan,
): Promise<Map<string, boolean>> {
  const inDraft = await fetchToolStates(provider, organization, draftId);
  const tools = new Map(changes.tools.map((t) => [t.uuid, t.enabled]));
  if (!standard.complianceType) {
    const staysOn = new Set(addedTools.map((t) => t.uuid));
    for (const [uuid, isOn] of inDraft) {
      if (isOn && !current.has(uuid) && !tools.has(uuid) && !staysOn.has(uuid)) tools.set(uuid, false);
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
  return new Map([...tools, ...addedTools.map(({ uuid }) => [uuid, true] as const)]);
}

/** Codacy accepts some changes and ignores them, so read the draft back. */
async function checkDraft(
  provider: string,
  organization: string,
  draftId: number,
  { standard, changes, keptOff, addedTools, unlinkedRepositories }: EditPlan,
  tools: Map<string, boolean>,
): Promise<void> {
  const [states, inDraft, inLive] = await Promise.all([
    fetchToolStates(provider, organization, draftId),
    fetchStandardRepositories(provider, organization, draftId),
    fetchStandardRepositories(provider, organization, standard.id),
  ]);
  const names = new Map([...changes.tools, ...keptOff, ...addedTools].map((t) => [t.uuid, t.name]));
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

export const reasonOf = (err: unknown): string => sanitizeText(errorReason(err)).replace(/\.$/, "");

/** Delete the draft this command made, and say what is left in the error. */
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
      `${reason}. Nothing was changed, but the draft with ID ${draftId} couldn't be deleted. Run 'codacy standard ${sanitizeText(provider)} ${sanitizeText(organization)} ${draftId} --delete' to delete it.`,
    );
  }
}
