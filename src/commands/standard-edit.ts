import ora from "ora";
import ansis from "ansis";
import pluralize from "pluralize";
import {
  EditPlan,
  Edits,
  PatternChange,
  applyEdit,
  isEmptyEdit,
  planEdit,
} from "../utils/coding-standard-edit";
import {
  confirmPlan,
  formatNameList,
  printStandardHeader,
  withCount,
} from "../utils/coding-standards";
import { createTable, pickDeep, printJson } from "../utils/output";
import { sanitizeText } from "../utils/sanitize";
import type { ConfiguredParameter } from "../api/client/models/ConfiguredParameter";

// The part of `standard` that changes tools and patterns.

interface EditOptions {
  enableTool?: string[];
  disableTool?: string[];
  enablePattern?: string[];
  disablePattern?: string[];
  parameter?: ConfiguredParameter[];
  discardDrafts?: boolean;
  dryRun?: boolean;
  skipConfirmation?: boolean;
}

export async function editStandard(
  provider: string,
  organization: string,
  nameOrId: string,
  options: EditOptions,
  json: boolean,
): Promise<void> {
  const checking = ora("Checking the changes...").start();
  const plan = await planEdit(provider, organization, nameOrId, {
    enableTools: options.enableTool ?? [],
    disableTools: options.disableTool ?? [],
    enablePatterns: options.enablePattern ?? [],
    disablePatterns: options.disablePattern ?? [],
    parameters: options.parameter ?? [],
  }).finally(() => checking.stop());

  const { standard, changes, unchanged } = plan;
  const dryRun = Boolean(options.dryRun);
  const isEmpty = isEmptyEdit(changes);
  const name = sanitizeText(standard.name);
  const blockedByDrafts =
    !isEmpty && plan.draftIds.length > 0 && !options.discardDrafts;
  if (blockedByDrafts && !dryRun) throw new Error(draftsNotice(plan));

  const report = (extra: object = {}) =>
    printJson({
      standard: pickDeep(standard, ["id", "name"]),
      dryRun,
      applied: false,
      changes,
      unchanged,
      repositories: plan.repositories,
      unlinkedRepositories: plan.unlinkedRepositories,
      keptOff: plan.keptOff,
      draftIds: plan.draftIds,
      ...extra,
    });

  const confirmed = await confirmPlan({
    json,
    dryRun,
    skipConfirmation: Boolean(options.skipConfirmation),
    isEmpty,
    question: `Update ${name}: ${summarize(changes)}?`,
    print: (print) => printEdit(plan, blockedByDrafts, print),
    report,
  });
  if (!confirmed) return;

  const updating = ora("Updating coding standard...").start();
  const newId = await applyEdit(provider, organization, plan).finally(() =>
    updating.stop(),
  );
  if (json) {
    report({ applied: true, newId });
    return;
  }
  console.log(
    `${ansis.green("✓")} ${name} updated. New ID: ${ansis.bold(String(newId))} (was ${standard.id})`,
  );
  console.log(ansis.dim("Repositories use the changes from their next analysis."));
}

/** Publishing deletes a standard's other drafts, and someone may still need them. */
function draftsNotice({ standard, draftIds }: EditPlan): string {
  const one = draftIds.length === 1;
  return (
    `${sanitizeText(standard.name)} has ${pluralize("open draft", draftIds.length, true)} (${one ? "ID" : "IDs"} ${draftIds.join(", ")}). ` +
    `This update can delete ${one ? "it" : "them"}. Add --discard-drafts to continue.`
  );
}

function printEdit(
  plan: EditPlan,
  blockedByDrafts: boolean,
  print: (text: string) => void,
): void {
  const { standard, changes, unchanged } = plan;
  printStandardHeader(standard, print);

  // Every name: these are the changes the command is about to make.
  const table = createTable();
  const row = (label: string, names: string[], max = Infinity) => {
    if (names.length > 0) table.push({ [label]: withCount(names, max) });
  };
  for (const [label, enabled] of [["on", true], ["off", false]] as const) {
    row(`Turn ${label} tools`, toolNames(changes, enabled));
    row(`Turn ${label} patterns`, patternIds(changes, enabled));
  }
  row("Set parameters", changes.patterns.flatMap(parameterNames));
  row("Unlink", plan.unlinkedRepositories);
  if (table.length > 0) {
    table.push({ "Applies to": pluralize("repository", plan.repositories.length, true) });
    print(`${table.toString()}\n`);
  }

  const notes: string[] = [];
  const note = (label: string, names: string[]) => {
    if (names.length > 0) notes.push(`${label}: ${formatNameList(names, Infinity)}`);
  };
  note("Already on", [...toolNames(unchanged, true), ...patternIds(unchanged, true)]);
  note("Already off", [...toolNames(unchanged, false), ...patternIds(unchanged, false)]);
  note("Already set", unchanged.patterns.flatMap(parameterNames));
  if (plan.unlinkedRepositories.length > 0) {
    notes.push("Codacy unlinks repositories that have none of the coding standard's languages.");
  }
  note("New tools that stay off", plan.keptOff.map((t) => t.name));
  if (standard.complianceType && !isEmptyEdit(changes)) {
    notes.push("Codacy decides what is on in this coding standard. An update can also turn on its newest patterns.");
  }
  if (notes.length > 0) print(ansis.dim(`${notes.join("\n")}\n`));

  if (blockedByDrafts) print(ansis.yellow(`${draftsNotice(plan)}\n`));
  else if (!isEmptyEdit(changes) && plan.draftIds.length > 0) {
    print(ansis.yellow(`This update can delete ${pluralize("open draft", plan.draftIds.length, true)}: ${plan.draftIds.join(", ")}\n`));
  }
}

const toolNames = ({ tools }: Edits, enabled: boolean): string[] =>
  tools.filter((t) => t.enabled === enabled).map((t) => t.name);

const patternIds = ({ patterns }: Edits, enabled: boolean): string[] =>
  patterns.filter((p) => p.enabled === enabled).map((p) => p.id);

const parameterNames = ({ id, parameters = [] }: PatternChange): string[] =>
  parameters.map((p) => `${id} ${p.name}=${p.value}`);

/** The changes in one line, for the confirmation. */
function summarize(changes: Edits): string {
  const part = (action: string, noun: string, n: number) =>
    n > 0 ? [`${action} ${pluralize(noun, n, true)}`] : [];
  return [
    ...part("turn on", "tool", toolNames(changes, true).length),
    ...part("turn off", "tool", toolNames(changes, false).length),
    ...part("turn on", "pattern", patternIds(changes, true).length),
    ...part("turn off", "pattern", patternIds(changes, false).length),
    ...part("set", "parameter", changes.patterns.flatMap(parameterNames).length),
  ].join(", ");
}
