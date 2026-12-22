import ansis from "ansis";
import { ToolCatalog } from "./ignore-rules";
import { mapWithConcurrency } from "./repo-tree";
import { pickDeep } from "./output";
import { sanitizeText } from "./sanitize";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import type { CodingStandard } from "../api/client/models/CodingStandard";
import type { ConfiguredPattern } from "../api/client/models/ConfiguredPattern";

// The API returns at most 100 items per page.
const PAGE_SIZE = 100;

// One request per enabled tool, and a broad standard enables more than 30.
const TOOL_CONCURRENCY = 10;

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

const normalizeName = (name: string): string => name.trim().toLowerCase();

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

// Every page: the linked repositories are what a standard reaches.
export async function fetchStandardRepositories(
  provider: string,
  organization: string,
  standardId: number,
): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const response = await CodingStandardsService.listCodingStandardRepositories(
      provider,
      organization,
      standardId,
      cursor,
      PAGE_SIZE,
    );
    names.push(...response.data.map((r) => r.name));
    cursor = response.pagination?.cursor;
  } while (cursor);
  return names.sort((a, b) => a.localeCompare(b));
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

// Every page, so the list never looks complete when it isn't.
export async function fetchEnabledPatterns(
  provider: string,
  organization: string,
  standardId: number,
  toolUuid: string,
): Promise<ConfiguredPattern[]> {
  const patterns: ConfiguredPattern[] = [];
  let cursor: string | undefined;
  do {
    const response = await CodingStandardsService.listCodingStandardPatterns(
      provider,
      organization,
      standardId,
      toolUuid,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      cursor,
      PAGE_SIZE,
    );
    patterns.push(...response.data);
    cursor = response.pagination?.cursor;
  } while (cursor);
  return patterns;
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
