import ora from "ora";
import pluralize from "pluralize";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { OrganizationService } from "../api/client/services/OrganizationService";
import { allNames } from "./coding-standards";
import { errorReason } from "./error";
import { mapWithConcurrency } from "./repo-tree";
import { sanitizeText } from "./sanitize";

// The changes that apply to a live coding standard directly, without a draft:
// its repositories and the default setting.

// Cap on concurrent repository lookups, one per name given.
const LOOKUP_CONCURRENCY = 10;

export interface Org {
  provider: string;
  organization: string;
}

/** What an update would do, after leaving out what is already in place. */
export interface Changes {
  link: string[];
  unlink: string[];
  isDefault?: boolean;
}

/**
 * The names without repeats, after checking that they all exist. Codacy refuses
 * unknown names too, but only on the real update: a dry run has to check them
 * itself.
 *
 * `AllSynced` lists every repository added to Codacy. `getRepository` would
 * answer 404 to organization managers for repositories they can't open on the
 * Git provider, although Codacy lets them link those.
 */
export async function resolveRepositories(
  provider: string,
  organization: string,
  requested: string[],
): Promise<string[]> {
  const names = [...new Set(requested)];
  const found = new Set<string>();
  await mapWithConcurrency(names, LOOKUP_CONCURRENCY, async (name) => {
    if (await repositoryExists(provider, organization, name)) found.add(name);
  });
  const missing = names.filter((name) => !found.has(name));
  if (missing.length > 0) {
    throw new Error(
      `${pluralize("Repository", missing.length)} not found in ${sanitizeText(organization)}: ${allNames(missing)}. Names are case-sensitive. Nothing was changed.`,
    );
  }
  return names.sort((a, b) => a.localeCompare(b));
}

/**
 * The search matches any part of a name, so look for the exact one. It refuses
 * characters such as `/` and spaces, so search for the longest part without them.
 */
async function repositoryExists(
  provider: string,
  organization: string,
  name: string,
): Promise<boolean> {
  const [search] = (name.match(/[A-Za-z0-9._-]+/g) ?? []).sort(
    (a, b) => b.length - a.length,
  );
  let cursor: string | undefined;
  do {
    const { data, pagination } =
      await OrganizationService.listOrganizationRepositories(
        provider,
        organization,
        cursor,
        100,
        search,
        "AllSynced",
      );
    if (data.some((repository) => repository.name === name)) return true;
    cursor = pagination?.cursor;
  } while (cursor);
  return false;
}

/** The changes in one line, for the confirmation. */
export function summarize({ link, unlink, isDefault }: Changes): string {
  const count = (n: number) => `${n} ${pluralize("repository", n)}`;
  return [
    ...(link.length > 0 ? [`link ${count(link.length)}`] : []),
    ...(unlink.length > 0 ? [`unlink ${count(unlink.length)}`] : []),
    ...(isDefault === true ? ["set as default"] : []),
    ...(isDefault === false ? ["unset as default"] : []),
  ].join(", ");
}

export const couldNotUpdate = (repositories: string[]): string =>
  `Codacy couldn't update these repositories: ${allNames(repositories)}.`;

/** Apply the changes and return the repositories Codacy couldn't update. */
export async function applyChanges(
  { provider, organization }: Org,
  standardId: number,
  { link, unlink, isDefault }: Changes,
): Promise<string[]> {
  const spinner = ora("Updating coding standard...").start();
  const changesRepositories = link.length + unlink.length > 0;
  try {
    let failed: string[] = [];
    if (changesRepositories) {
      const { data } =
        await CodingStandardsService.applyCodingStandardToRepositories(
          provider,
          organization,
          standardId,
          { link, unlink },
        );
      failed = data.failed;
    }
    if (isDefault !== undefined) {
      try {
        await CodingStandardsService.setDefaultCodingStandard(
          provider,
          organization,
          standardId,
          { isDefault },
        );
      } catch (err) {
        if (!changesRepositories) throw err;
        // The first request went through, so say what is left to do.
        const repositories =
          failed.length > 0
            ? `${couldNotUpdate(failed)} The default setting wasn't changed either`
            : "The repositories were updated, but the default setting wasn't";
        throw new Error(`${repositories}: ${sanitizeText(errorReason(err))}`);
      }
    }
    return failed;
  } finally {
    spinner.stop();
  }
}
