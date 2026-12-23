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
  allNames,
  confirmPlan,
  planReporter,
  printStandardHeader,
  withCount,
} from "../utils/coding-standards";
import { createTable } from "../utils/output";
import { sanitizeText } from "../utils/sanitize";
import type { ConfiguredParameter } from "../api/client/models/ConfiguredParameter";

// The part of `standard` that changes the name, languages, tools and patterns.

interface EditOptions {
  rename?: string;
  languages?: string[];
  enableTools?: string[];
  disableTools?: string[];
  enablePatterns?: string[];
  disablePatterns?: string[];
  parameter?: ConfiguredParameter[];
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
    name: options.rename,
    languages: options.languages,
    enableTools: options.enableTools ?? [],
    disableTools: options.disableTools ?? [],
    enablePatterns: options.enablePatterns ?? [],
    disablePatterns: options.disablePatterns ?? [],
    parameters: options.parameter ?? [],
  }).finally(() => checking.stop());

  const { standard, changes, unchanged } = plan;
  const dryRun = Boolean(options.dryRun);
  const isEmpty = isEmptyEdit(changes);
  const name = sanitizeText(standard.name);

  const report = planReporter(standard, dryRun, {
    changes,
    unchanged,
    repositories: plan.repositories,
    unlinkedRepositories: plan.unlinkedRepositories,
    keptOff: plan.keptOff,
    addedTools: plan.addedTools,
    removedTools: plan.removedTools,
    draftIds: plan.draftIds,
  });

  const confirmed = await confirmPlan({
    json,
    dryRun,
    skipConfirmation: Boolean(options.skipConfirmation),
    isEmpty,
    question: `Update ${name}: ${summarize(changes)}?`,
    print: (print) => printEdit(plan, print),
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
    `${ansis.green("✓")} ${sanitizeText(plan.target.name)} updated. New ID: ${ansis.bold(String(newId))} (was ${standard.id})`,
  );
  console.log(ansis.dim("Repositories use the changes from their next analysis."));
}

function printEdit(
  plan: EditPlan,
  print: (text: string) => void,
): void {
  const { standard, changes, unchanged } = plan;
  printStandardHeader(standard, print);

  // Every name: these are the changes the command is about to make.
  const table = createTable();
  const row = (label: string, names: string[], max = Infinity) => {
    if (names.length > 0) table.push({ [label]: withCount(names, max) });
  };
  if (changes.name !== undefined) table.push({ "Rename to": sanitizeText(changes.name) });
  row("Add languages", changes.languages?.add ?? []);
  row("Remove languages", changes.languages?.remove ?? []);
  row("Add tools", plan.addedTools.map((t) => t.name));
  row("Remove tools", plan.removedTools.map((t) => t.name));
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
    if (names.length > 0) notes.push(`${label}: ${allNames(names)}`);
  };
  if (unchanged.name !== undefined) notes.push(`Already named ${sanitizeText(unchanged.name)}`);
  note("Already covers", unchanged.languages?.add ?? []);
  note("Already on", [...toolNames(unchanged, true), ...patternIds(unchanged, true)]);
  note("Already off", [...toolNames(unchanged, false), ...patternIds(unchanged, false)]);
  note("Already set", unchanged.patterns.flatMap(parameterNames));
  notes.push(...automaticChanges(plan));
  if (notes.length > 0) print(ansis.dim(`${notes.join("\n")}\n`));

  // Publishing deletes them, and someone may still need them.
  const drafts = plan.draftIds.length;
  if (drafts > 0 && !isEmptyEdit(changes)) {
    print(
      ansis.yellow(
        `${sanitizeText(standard.name)} has ${pluralize("open draft", drafts, true)} (${drafts === 1 ? "ID" : "IDs"} ${plan.draftIds.join(", ")}). This update will delete ${drafts === 1 ? "it" : "them"}.\n`,
      ),
    );
  }
}

/** What Codacy does by itself in this update. */
function automaticChanges({ standard, changes, addedTools, removedTools, unlinkedRepositories, keptOff }: EditPlan): string[] {
  return [
    ...(addedTools.length > 0 ? ["Codacy turns on the default tools of the languages you add."] : []),
    ...(removedTools.length > 0
      ? ["Codacy removes tools that support none of the coding standard's languages. Their settings are lost."]
      : []),
    ...(unlinkedRepositories.length > 0
      ? ["Codacy unlinks repositories that have none of the coding standard's languages."]
      : []),
    ...(keptOff.length > 0 ? [`New tools that stay off: ${allNames(keptOff.map((t) => t.name))}`] : []),
    ...(standard.complianceType && !isEmptyEdit(changes)
      ? ["Codacy decides what is on in this coding standard. An update can also turn on its newest patterns."]
      : []),
  ];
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
    ...(changes.name === undefined ? [] : [`rename to ${sanitizeText(changes.name)}`]),
    ...part("add", "language", changes.languages?.add.length ?? 0),
    ...part("remove", "language", changes.languages?.remove.length ?? 0),
    ...part("turn on", "tool", toolNames(changes, true).length),
    ...part("turn off", "tool", toolNames(changes, false).length),
    ...part("turn on", "pattern", patternIds(changes, true).length),
    ...part("turn off", "pattern", patternIds(changes, false).length),
    ...part("set", "parameter", changes.patterns.flatMap(parameterNames).length),
  ].join(", ");
}
