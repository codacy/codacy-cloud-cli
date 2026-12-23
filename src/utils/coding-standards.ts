import ansis from "ansis";
import pluralize from "pluralize";
import { formatExactCount } from "./formatting";
import { ToolCatalog } from "./ignore-rules";
import { confirmAction } from "./prompt";
import { mapWithConcurrency } from "./repo-tree";
import { pickDeep, printJson } from "./output";
import { fetchAllPages } from "./pagination";
import { sanitizeText } from "./sanitize";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import type { CodingStandard } from "../api/client/models/CodingStandard";
import type { ConfiguredPattern } from "../api/client/models/ConfiguredPattern";

// The API returns at most 100 items per page.
const PAGE_SIZE = 100;

// One request per enabled tool, and a broad standard enables more than 30.
const TOOL_CONCURRENCY = 10;

const ABORT_HINT = "Pass --skip-confirmation (-y) to bypass this prompt in CI or scripts.";

export const ACCOUNT_TOKEN_REASON =
  "coding standards are managed at the organization level";

export interface StandardTool {
  uuid: string;
  name: string;
  enabledPatterns: number;
  totalPatterns: number;
}

// Every standard, live and draft. The endpoint has no pages.
export async function fetchStandards(
  provider: string,
  organization: string,
): Promise<CodingStandard[]> {
  return (
    await CodingStandardsService.listCodingStandards(provider, organization)
  ).data;
}

export const normalizeName = (name: string): string => name.trim().toLowerCase();

/**
 * The drafts that share a live standard's name. The API doesn't say which
 * standard a draft was copied from, so a renamed draft is missed.
 */
export function draftsOf(
  standard: CodingStandard,
  standards: CodingStandard[],
): CodingStandard[] {
  if (standard.isDraft) return [];
  const name = normalizeName(standard.name);
  return standards.filter((s) => s.isDraft && normalizeName(s.name) === name);
}

/**
 * Find a standard by ID or by name (case-insensitive).
 *
 * An ID wins over a name made of digits. A live standard wins over its drafts,
 * which normally carry the same name. Names aren't unique, so a name that still
 * matches several standards is refused instead of picking one.
 *
 * @param listCommand the command that lists the names, for the not-found error
 */
export function resolveStandard(
  standards: CodingStandard[],
  input: string,
  listCommand: string,
): CodingStandard {
  const trimmed = input.trim();
  const byId = /^\d+$/.test(trimmed)
    ? standards.find((s) => s.id === Number(trimmed))
    : undefined;
  if (byId) return byId;

  const named = standards.filter(
    (s) => normalizeName(s.name) === normalizeName(input),
  );
  const live = named.filter((s) => !s.isDraft);
  const matches = live.length > 0 ? live : named;

  const label = sanitizeText(input);
  if (matches.length === 0) {
    throw new Error(
      `Coding standard "${label}" not found. Run '${sanitizeText(listCommand)}' to see the names and IDs.`,
    );
  }
  if (matches.length > 1) {
    const kind = live.length > 0 ? "coding standards" : "drafts";
    throw new Error(
      `${matches.length} ${kind} are named "${label}". Use an ID instead: ${matches.map((s) => s.id).join(", ")}.`,
    );
  }
  return matches[0];
}

/** Stops a change to a draft: it does nothing until someone publishes it. */
export function refuseDraft(standard: CodingStandard): void {
  if (!standard.isDraft) return;
  throw new Error(
    `${sanitizeText(standard.name)} (ID ${standard.id}) is a draft. Only live coding standards can be changed here.`,
  );
}

/** @param flags the two flags, for the error */
export function refuseInBoth(
  flags: string,
  a: string[],
  b: string[],
  nameOf = (item: string) => item,
): void {
  const inBoth = a.filter((item) => b.includes(item));
  if (inBoth.length > 0) throw new Error(`${flags} both name ${allNames(inBoth.map(nameOf))}.`);
}

// Every page: the linked repositories are what a standard reaches.
export async function fetchStandardRepositories(
  provider: string,
  organization: string,
  standardId: number,
): Promise<string[]> {
  const repositories = await fetchAllPages((cursor) =>
    CodingStandardsService.listCodingStandardRepositories(
      provider,
      organization,
      standardId,
      cursor,
      PAGE_SIZE,
    ),
  );
  return repositories
    .map((r) => r.name)
    .sort((a, b) => a.localeCompare(b));
}

/** The tools a standard turns on, with their pattern counts, sorted by name. */
export async function fetchStandardTools(
  provider: string,
  organization: string,
  standardId: number,
): Promise<StandardTool[]> {
  const [response, names] = await Promise.all([
    CodingStandardsService.listCodingStandardTools(
      provider,
      organization,
      standardId,
    ),
    new ToolCatalog().names(),
  ]);

  const tools: StandardTool[] = [];
  await mapWithConcurrency(
    response.data.filter((t) => t.isEnabled),
    TOOL_CONCURRENCY,
    async ({ uuid }) => {
      const { counts } = (
        await CodingStandardsService.codingStandardToolPatternsOverview(
          provider,
          organization,
          standardId,
          uuid,
        )
      ).data;
      tools.push({
        uuid,
        name: names.get(uuid) ?? uuid,
        enabledPatterns: counts.totalEnabled,
        // A pattern has one category, but can have several languages or tags.
        totalPatterns: counts.categories.reduce((sum, c) => sum + c.total, 0),
      });
    },
  );
  return tools.sort((a, b) => a.name.localeCompare(b.name));
}

// Every page, so the list never looks complete when it isn't. The search matches
// any part of a pattern.
export async function fetchStandardPatterns(
  provider: string,
  organization: string,
  standardId: number,
  toolUuid: string,
  { search, enabled }: { search?: string; enabled?: boolean },
): Promise<ConfiguredPattern[]> {
  return fetchAllPages((cursor) =>
    CodingStandardsService.listCodingStandardPatterns(
      provider,
      organization,
      standardId,
      toolUuid,
      undefined,
      undefined,
      undefined,
      undefined,
      search,
      enabled,
      undefined,
      undefined,
      undefined,
      cursor,
      PAGE_SIZE,
    ),
  );
}

/** The fields `--output json` promises for a standard, in both commands. */
export function standardJson(
  standard: CodingStandard,
  standards: CodingStandard[],
) {
  return {
    ...pickDeep(standard, [
      "id",
      "name",
      "isDraft",
      "isDefault",
      "complianceType",
      "languages",
      "meta.enabledToolsCount",
      "meta.enabledPatternsCount",
      "meta.linkedRepositoriesCount",
    ]),
    draftIds: draftsOf(standard, standards).map((s) => s.id),
  };
}

/** `a, b, c`, cut after `max` names with the number left out. */
export function formatNameList(names: string[], max = 10): string {
  if (names.length === 0) return ansis.dim("None");
  const shown = names.slice(0, max).map((n) => sanitizeText(n)).join(", ");
  const rest = names.length - max;
  return rest > 0 ? `${shown} ${ansis.dim(`and ${rest} more`)}` : shown;
}

export const allNames = (names: string[]): string => formatNameList(names, Infinity);

export const withCount = (names: string[], max?: number): string =>
  names.length === 0
    ? formatNameList(names)
    : `${formatExactCount(names.length)}: ${formatNameList(names, max)}`;

export function printStandardHeader(
  standard: CodingStandard,
  print = console.log,
): void {
  const tags = [
    ...(standard.isDraft ? [ansis.yellow("Draft")] : []),
    ...(standard.isDefault ? [ansis.green("Default")] : []),
  ];
  print(
    `\n${[`${ansis.bold(sanitizeText(standard.name))} ${ansis.dim(`(ID ${standard.id})`)}`, ...tags].join(" | ")}\n`,
  );
}

/** Codacy deletes these drafts too, and someone may still need them. */
export function printDraftWarning(
  name: string,
  draftIds: number[],
  action: string,
  print: (text: string) => void,
): void {
  if (draftIds.length === 0) return;
  const isOne = draftIds.length === 1;
  print(
    ansis.yellow(
      `${sanitizeText(name)} has ${pluralize("open draft", draftIds.length, true)} (${isOne ? "ID" : "IDs"} ${draftIds.join(", ")}). ${action} will delete ${isOne ? "it" : "them"}.\n`,
    ),
  );
}

/** Prints the JSON document of a change. `extra` says how it ended. */
export const planReporter =
  (standard: Partial<Pick<CodingStandard, "id" | "name">>, dryRun: boolean, plan: object) =>
  (extra: object = {}): void =>
    printJson({
      standard: pickDeep(standard, ["id", "name"]),
      dryRun,
      applied: false,
      ...plan,
      ...extra,
    });

/**
 * Show a plan and ask. Returns true only when the changes can be sent. In every
 * other case this has already printed the outcome.
 */
export async function confirmPlan(plan: {
  json: boolean;
  dryRun: boolean;
  skipConfirmation: boolean;
  isEmpty: boolean;
  question: string;
  print: (print: (text: string) => void) => void;
  report: (extra?: object) => void;
}): Promise<boolean> {
  const { json, dryRun, skipConfirmation, isEmpty, question, print, report } = plan;
  if (!json) print(console.log);

  if (isEmpty || dryRun) {
    if (json) report();
    else if (isEmpty) console.log(ansis.dim("Nothing to change."));
    else console.log(ansis.dim("Dry run — nothing was changed. Drop --dry-run to apply."));
    return false;
  }

  // stdout is for the JSON document, so the plan goes next to the question.
  if (json && !skipConfirmation) print(console.error);
  if (skipConfirmation || (await confirmAction(question))) return true;

  if (json) report({ aborted: true });
  else console.log(ansis.dim(`Aborted — nothing was changed. ${ABORT_HINT}`));
  return false;
}
