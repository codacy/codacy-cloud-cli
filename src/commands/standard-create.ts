import ora from "ora";
import ansis from "ansis";
import { ApiError } from "../api/client/core/ApiError";
import {
  CreatePlan,
  CreateSource,
  applyCreate,
  planCreate,
} from "../utils/coding-standard-create";
import {
  Changes,
  Org,
  applyChanges,
  couldNotUpdate,
  resolveRepositories,
  summarize,
} from "../utils/coding-standard-links";
import {
  allNames,
  confirmPlan,
  planReporter,
  withCount,
} from "../utils/coding-standards";
import { errorReason } from "../utils/error";
import { createTable } from "../utils/output";
import { sanitizeText } from "../utils/sanitize";

// The part of `standard` that creates one.

interface CreateOptions extends CreateSource {
  linkRepos?: string[];
  setDefault?: boolean;
  dryRun?: boolean;
  skipConfirmation?: boolean;
}

export async function createStandard(
  org: Org,
  newName: string,
  options: CreateOptions,
  json: boolean,
): Promise<void> {
  const checking = ora("Checking the new coding standard...").start();
  const check = async () => {
    const plan = await planCreate(org, newName, options);
    const link = await resolveRepositories(org.provider, org.organization, options.linkRepos ?? []);
    return { plan, link };
  };
  const { plan, link } = await check().finally(() => checking.stop());

  const changes: Changes = { link, unlink: [], isDefault: options.setDefault };
  const extras = summarize(changes);
  const name = sanitizeText(plan.name);
  const report = planReporter({ name: plan.name }, Boolean(options.dryRun), {
    source: { repository: plan.repository, standardId: plan.standard?.id },
    languages: plan.languages,
    tools: plan.tools,
    repositories: link,
    isDefault: Boolean(options.setDefault),
  });

  const confirmed = await confirmPlan({
    json,
    dryRun: Boolean(options.dryRun),
    skipConfirmation: Boolean(options.skipConfirmation),
    isEmpty: false,
    question: extras ? `Create ${name}, ${extras}?` : `Create ${name}?`,
    print: (print) => printCreate(plan, changes, print),
    report,
  });
  if (!confirmed) return;

  const creating = ora("Creating coding standard...").start();
  const newId = await applyCreate(org, plan)
    .catch((err) => {
      // A plain API error means that Codacy created nothing, so nothing was skipped.
      if (!extras || err instanceof ApiError) throw err;
      throw new Error(`${errorReason(err)} Not done either: ${extras}.`);
    })
    .finally(() => creating.stop());
  const failed = extras ? await applyExtras(org, name, newId, changes) : [];
  if (failed.length > 0) process.exitCode = 1;

  if (json) {
    report({ applied: true, newId, failed });
    return;
  }
  console.log(`${ansis.green("✓")} ${name} created. ID: ${ansis.bold(String(newId))}`);
  if (failed.length > 0) console.log(ansis.red(`✗ ${couldNotUpdate(failed)}`));
}

/** The coding standard exists by now, so an error has to say so. */
async function applyExtras(org: Org, name: string, newId: number, changes: Changes): Promise<string[]> {
  try {
    return await applyChanges(org, newId, changes);
  } catch (err) {
    throw new Error(
      `${name} was created with ID ${newId}, but Codacy didn't confirm the rest (${summarize(changes)}): ${sanitizeText(errorReason(err))}`,
    );
  }
}

function printCreate(
  { name, languages, tools, repository, standard, configurationFileTools }: CreatePlan,
  { link, isDefault }: Changes,
  print: (text: string) => void,
): void {
  print(`\n${ansis.bold(sanitizeText(name))} ${ansis.dim("(new)")}\n`);

  const table = createTable();
  if (repository !== undefined) table.push({ "Copy of": `Repository ${sanitizeText(repository)}` });
  if (standard) table.push({ "Copy of": `${sanitizeText(standard.name)} (ID ${standard.id})` });
  table.push(
    { Languages: withCount([...languages].sort((a, b) => a.localeCompare(b))) },
    { "Tools that are on": withCount(tools.map((t) => t.name), Infinity) },
  );
  if (link.length > 0) table.push({ Link: withCount(link, Infinity) });
  if (isDefault) {
    table.push({ Default: "On. Repositories added from now on will use this coding standard" });
  }
  print(`${table.toString()}\n`);

  const notes = [
    ...(repository === undefined && !standard ? ["It starts with Codacy's default tools and patterns for these languages."] : []),
    ...(configurationFileTools.length > 0
      ? [`These tools use a configuration file in ${sanitizeText(repository ?? "")}, which isn't copied: ${allNames(configurationFileTools)}`]
      : []),
    ...(link.length === 0 ? ["No repositories will use it until you link them."] : []),
  ];
  if (notes.length > 0) print(ansis.dim(`${notes.join("\n")}\n`));
}
