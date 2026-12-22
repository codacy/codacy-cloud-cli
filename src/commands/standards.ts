import { Command } from "commander";
import ora from "ora";
import ansis from "ansis";
import pluralize from "pluralize";
import { repositoryTokenOption, resolveAccountAuth } from "../utils/auth";
import { handleError } from "../utils/error";
import { createTable, getOutputFormat, printJson } from "../utils/output";
import { sanitizeText } from "../utils/sanitize";
import { formatExactCount as exact } from "../utils/formatting";
import {
  ACCOUNT_TOKEN_REASON,
  draftsOf,
  fetchStandards,
  standardJson,
} from "../utils/coding-standards";
import type { CodingStandard } from "../api/client/models/CodingStandard";

export function registerStandardsCommand(program: Command) {
  program
    .command("standards")
    .alias("stds")
    .description("List the coding standards of an organization")
    .argument("<provider>", "git provider (gh, gl, or bb)")
    .argument("<organization>", "organization name")
    .option("-d, --drafts", "list the draft coding standards instead of the live ones")
    .addOption(repositoryTokenOption())
    .addHelpText(
      "after",
      `
Examples:
  $ codacy standards gh my-org
  $ codacy standards gh my-org --drafts
  $ codacy standards gh my-org --output json`,
    )
    .action(async function (
      this: Command,
      provider: string,
      organization: string,
      options: { drafts?: boolean },
    ) {
      try {
        resolveAccountAuth(this, ACCOUNT_TOKEN_REASON);
        const drafts = Boolean(options.drafts);

        const spinner = ora("Fetching coding standards...").start();
        const standards = await fetchStandards(provider, organization).finally(
          () => spinner.stop(),
        );
        const listed = defaultsFirst(
          standards.filter((s) => s.isDraft === drafts),
        );

        if (getOutputFormat(this) === "json") {
          printJson(listed.map((s) => standardJson(s, standards)));
          return;
        }
        printStandards(provider, organization, listed, standards, drafts);
      } catch (err) {
        handleError(err);
      }
    });
}

// The API returns the newest first. The sort is stable, so that order stays.
function defaultsFirst(standards: CodingStandard[]): CodingStandard[] {
  return [...standards].sort(
    (a, b) => Number(b.isDefault) - Number(a.isDefault),
  );
}

function printStandards(
  provider: string,
  organization: string,
  listed: CodingStandard[],
  standards: CodingStandard[],
  drafts: boolean,
): void {
  const draftCount = standards.filter((s) => s.isDraft).length;
  const org = sanitizeText(organization);

  if (listed.length === 0) {
    console.log(
      ansis.dim(`\nNo ${drafts ? "draft" : "live"} coding standards in ${org}.`),
    );
  } else {
    const label = drafts ? "Draft coding standards" : "Coding standards";
    console.log(
      ansis.bold(`\n${label} for ${org} (${provider}) — Found ${listed.length}\n`),
    );
    console.log(renderTable(listed, standards, drafts));
    console.log(
      ansis.dim(
        `\nRun 'codacy standard ${provider} ${org}' with a name or ID to see the tools and repositories of a coding standard.`,
      ),
    );
  }

  if (!drafts && draftCount > 0) {
    console.log(
      ansis.dim(
        `${draftCount} ${pluralize("draft", draftCount)} not listed. Use --drafts to list them. The Drafts column counts drafts with the same name.`,
      ),
    );
  }
}

function renderTable(
  listed: CodingStandard[],
  standards: CodingStandard[],
  drafts: boolean,
): string {
  const table = createTable({
    head: [
      "ID",
      "Name",
      "Default",
      "Languages",
      "Tools",
      "Patterns",
      "Repositories",
      ...(drafts ? [] : ["Drafts"]),
    ],
  });

  for (const standard of listed) {
    const { meta } = standard;
    const row = [
      String(standard.id),
      sanitizeText(standard.name),
      standard.isDefault ? ansis.green("✓") : ansis.dim("-"),
      exact(standard.languages.length),
      exact(meta.enabledToolsCount),
      exact(meta.enabledPatternsCount),
      exact(meta.linkedRepositoriesCount),
    ];
    if (!drafts) {
      const count = draftsOf(standard, standards).length;
      row.push(count > 0 ? exact(count) : ansis.dim("-"));
    }
    table.push(row);
  }
  return table.toString();
}
