import ora from "ora";
import ansis from "ansis";
import { isRefusal, reasonOf } from "../utils/coding-standard-edit";
import type { Org } from "../utils/coding-standard-links";
import {
  confirmPlan,
  draftsOf,
  fetchStandardRepositories,
  fetchStandards,
  planReporter,
  printDraftWarning,
  printStandardHeader,
  resolveStandard,
  withCount,
} from "../utils/coding-standards";
import { createTable } from "../utils/output";
import { sanitizeText } from "../utils/sanitize";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import type { CodingStandard } from "../api/client/models/CodingStandard";

// The part of `standard` that deletes one, live or draft.

interface DeletePlan {
  standard: CodingStandard;
  repositories: string[];
  /** Drafts with the same name. Codacy deletes the ones copied from this standard. */
  draftIds: number[];
}

export async function deleteStandard(
  org: Org,
  nameOrId: string,
  options: { dryRun?: boolean; skipConfirmation?: boolean },
  json: boolean,
): Promise<void> {
  const checking = ora("Checking the coding standard...").start();
  const plan = await planDelete(org, nameOrId).finally(() => checking.stop());
  const { standard, repositories, draftIds } = plan;
  const name = sanitizeText(standard.name);
  const dryRun = Boolean(options.dryRun);
  const { isDraft, isDefault } = standard;
  const report = planReporter(standard, dryRun, { isDraft, isDefault, repositories, draftIds });

  const confirmed = await confirmPlan({
    json,
    dryRun,
    skipConfirmation: Boolean(options.skipConfirmation),
    isEmpty: false,
    question: `Delete ${isDraft ? "the draft " : ""}${name} (ID ${standard.id})? This cannot be undone.`,
    print: (print) => printDelete(plan, print),
    report,
  });
  if (!confirmed) return;

  const deleting = ora("Deleting coding standard...").start();
  await sendDelete(org, standard).finally(() => deleting.stop());
  if (json) {
    report({ applied: true });
    return;
  }
  console.log(`${ansis.green("✓")} ${name} (ID ${standard.id}) deleted.`);
}

/** Reading the repositories also tells members that they need Write. */
async function planDelete({ provider, organization }: Org, nameOrId: string): Promise<DeletePlan> {
  const standards = await fetchStandards(provider, organization);
  const standard = resolveStandard(standards, nameOrId, `codacy standards ${provider} ${organization}`);
  return {
    standard,
    repositories: await fetchStandardRepositories(provider, organization, standard.id),
    draftIds: draftsOf(standard, standards).map((d) => d.id),
  };
}

async function sendDelete({ provider, organization }: Org, { id, name, isDraft }: CodingStandard): Promise<void> {
  // Publishing keeps the ID, so the draft can be a live standard by now.
  if (isDraft && !(await CodingStandardsService.getCodingStandard(provider, organization, id)).data.isDraft) {
    throw new Error(`${sanitizeText(name)} (ID ${id}) is live now: someone published the draft. Nothing was deleted.`);
  }
  try {
    await CodingStandardsService.deleteCodingStandard(provider, organization, id);
  } catch (err) {
    if (isRefusal(err)) throw err;
    throw new Error(
      `Codacy didn't confirm that ${sanitizeText(name)} was deleted: ${reasonOf(err)}. Run 'codacy standard ${sanitizeText(provider)} ${sanitizeText(organization)} ${id}' to check it.`,
    );
  }
}

function printDelete(
  { standard, repositories, draftIds }: DeletePlan,
  print: (text: string) => void,
): void {
  printStandardHeader(standard, print);
  if (standard.isDraft) {
    print("This draft will be deleted permanently. No repository uses a draft.\n");
    return;
  }

  const table = createTable();
  table.push({ Repositories: withCount(repositories) });
  print(`${table.toString()}\n`);
  print(
    [
      "This coding standard and any drafts made from it will be deleted permanently.",
      ...(repositories.length > 0
        ? ["Its repositories go back to their own settings for tools that no other coding standard covers."]
        : []),
      ...(standard.isDefault ? ["Repositories added from now on won't use it."] : []),
    ].join("\n") + "\n",
  );
  printDraftWarning(standard.name, draftIds, "Codacy", print);
}
