import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Command } from "commander";
import { registerIgnoreRulesCommand } from "./ignore-rules";
import { IgnoreRulesService } from "../api/client/services/IgnoreRulesService";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { ToolsService } from "../api/client/services/ToolsService";
import { ApiError } from "../api/client/core/ApiError";
import { AddIgnoreRulesBody } from "../api/client/models/AddIgnoreRulesBody";
import * as prompt from "../utils/prompt";

vi.mock("../api/client/services/IgnoreRulesService");
vi.mock("../api/client/services/RepositoryService");
vi.mock("../utils/git-remote", () => ({
  detectRepoContext: vi.fn(() => ({ provider: "gh", organization: "auto-org", repository: "auto-repo" })),
}));
vi.mock("../api/client/services/ToolsService");
vi.mock("../utils/credentials", () => ({ loadCredentials: vi.fn(() => null) }));
vi.spyOn(console, "log").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});

const ESLINT = "f8b29663-2cb2-498d-b923-a10c6a8c05cd";
const PMD = "9ed24812-b6ee-4a58-9004-0ed183c45b8f";
const REPO = ["gh", "test-org", "test-repo"];

function createProgram(): Command {
  const program = new Command();
  program.option("-o, --output <format>", "output format", "table");
  registerIgnoreRulesCommand(program);
  return program;
}

const run = (...args: string[]) =>
  createProgram().parseAsync(["node", "test", "ignore-rules", ...REPO, ...args]);

function output(): string {
  return (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join("\n");
}

function errors(): string {
  return (console.error as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
}

function jsonOutput(): any {
  return JSON.parse((console.log as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]);
}

function rule(overrides: Record<string, unknown> = {}) {
  return {
    id: 11,
    path: "docs/**",
    type: "glob",
    source: "user",
    scope: "repository",
    tools: [],
    reason: "Documentation",
    matchedFiles: 12,
    createdAt: "2026-11-02T10:00:00Z",
    createdByName: "Jane Doe",
    ...overrides,
  };
}

function mockListing(rules: unknown[], extra: Record<string, unknown> = {}) {
  vi.mocked(RepositoryService.listRepositoryIgnoreRules).mockResolvedValue({
    hasCodacyConfigurationFile: false,
    data: rules,
    pagination: {},
    ...extra,
  } as any);
}

function apiError(status: number, message: string) {
  return new ApiError(
    { method: "POST", url: "/x" } as any,
    { url: "/x", ok: false, status, statusText: "x", body: { message } } as any,
    "x",
  );
}

function expectExit() {
  return vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("process.exit called");
  });
}

describe("ignore-rules command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CODACY_API_TOKEN = "test-token";
    delete process.env.CODACY_PROJECT_TOKEN;
    vi.mocked(RepositoryService.listRepositoryIgnoreRuleTools).mockResolvedValue({
      data: [{ uuid: ESLINT, name: "ESLint" }, { uuid: PMD, name: "PMD" }],
    } as any);
    vi.mocked(ToolsService.listTools).mockResolvedValue({
      data: [
        { uuid: ESLINT, name: "ESLint", shortName: "eslint", prefix: "ESLint_" },
        { uuid: PMD, name: "PMD", shortName: "pmd", prefix: "PMD_" },
      ],
      pagination: {},
    } as any);
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  describe("list", () => {
    it("lists the rules with tool names, sources and matched files", async () => {
      mockListing([
        rule(),
        rule({ id: 12, path: "src/gen/api.ts", type: "file", source: "autoconfig", tools: [ESLINT], matchedFiles: 0 }),
        rule({ id: undefined, path: "**/node_modules/**", source: "default", reason: "Dependencies", createdAt: undefined, createdByName: undefined }),
      ], { hiddenDefaultsCount: 30 });

      await run();

      expect(RepositoryService.listRepositoryIgnoreRules).toHaveBeenCalledWith(
        "gh", "test-org", "test-repo", undefined, 100, undefined, undefined, undefined, undefined, undefined,
      );
      const out = output();
      expect(out).toContain("Ignore rules for test-repo — Found 3 rules");
      expect(out).toContain("docs/**");
      expect(out).toContain("Jane Doe");
      const generated = out.split("\n").find((l) => l.includes("src/gen/api.ts"))!;
      expect(generated).toContain("ESLint");
      expect(generated).toContain("autoconfig");
      expect(generated).toContain("file");
      const defaults = out.split("\n").find((l) => l.includes("node_modules"))!;
      expect(defaults).toContain("default");
      expect(defaults).toContain("All");
      expect(out).toContain("30 more Codacy defaults match no files and aren't shown.");
      expect(out).toContain("codacy ignore-rule gh test-org test-repo <id>");
    });

    it("follows the cursor to the last page", async () => {
      vi.mocked(RepositoryService.listRepositoryIgnoreRules)
        .mockResolvedValueOnce({ hasCodacyConfigurationFile: false, data: [rule()], pagination: { cursor: "c2" } } as any)
        .mockResolvedValueOnce({ hasCodacyConfigurationFile: false, data: [rule({ id: 12, path: "tmp/**" })], pagination: {} } as any);

      await run();

      expect(RepositoryService.listRepositoryIgnoreRules).toHaveBeenCalledTimes(2);
      expect(vi.mocked(RepositoryService.listRepositoryIgnoreRules).mock.calls[1][3]).toBe("c2");
      expect(output()).toContain("Found 2 rules");
    });

    it("passes the filters, with tool names resolved to UUIDs", async () => {
      mockListing([]);

      await run("--search", "docs", "--sources", "user,autoconfig", "--tools", "eslint");

      expect(RepositoryService.listRepositoryIgnoreRules).toHaveBeenCalledWith(
        "gh", "test-org", "test-repo", undefined, 100, "docs", ["user", "autoconfig"], undefined, [ESLINT], undefined,
      );
      expect(output()).toContain("No ignore rules match the filters for test-repo.");
    });

    it("warns that stored rules are inactive under a configuration file", async () => {
      mockListing([rule()], { hasCodacyConfigurationFile: true });

      await run();

      expect(output()).toContain("test-repo has a Codacy configuration file.");
      expect(output()).toContain("the repository's rules are inactive");
      expect(output()).toContain("Organization rules and Codacy defaults still apply, except to files in include_paths.");
    });

    it("shows the scope of each rule", async () => {
      mockListing([rule(), rule({ id: undefined, path: "org/**", scope: "organization" })]);

      await run();

      const row = (path: string) => output().split("\n").find((l) => l.includes(path))!;
      expect(output()).toContain("Scope");
      expect(row("docs/**")).toContain("repository");
      expect(row("org/**")).toContain("organization");
    });

    it("suggests ignore-rule only when a listed rule has an ID", async () => {
      mockListing([rule({ id: undefined, path: "org/**", scope: "organization" })]);
      await run();
      expect(output()).not.toContain("codacy ignore-rule ");
      expect(output()).toContain("use --organization-rules instead of a repository");

      vi.mocked(console.log).mockClear();
      mockListing([rule()]);
      await run();
      expect(output()).toContain("codacy ignore-rule gh test-org test-repo <id>");
      expect(output()).not.toContain("--organization-rules");
    });

    it("filters by scope", async () => {
      mockListing([]);

      await run("--scope", "organization");

      expect(vi.mocked(RepositoryService.listRepositoryIgnoreRules).mock.calls[0][9]).toEqual(["organization"]);
      expect(output()).toContain("No ignore rules match the filters for test-repo.");
    });

    it("prints JSON with tool UUIDs and names", async () => {
      mockListing([rule({ tools: [ESLINT] })], { hiddenDefaultsCount: 2 });

      await createProgram().parseAsync(["node", "test", "--output", "json", "ignore-rules", ...REPO]);

      expect(jsonOutput()).toEqual({
        hasCodacyConfigurationFile: false,
        hiddenDefaultsCount: 2,
        rules: [
          {
            id: 11,
            path: "docs/**",
            type: "glob",
            source: "user",
            scope: "repository",
            tools: [{ uuid: ESLINT, name: "ESLint" }],
            reason: "Documentation",
            matchedFiles: 12,
            createdAt: "2026-11-02T10:00:00Z",
            createdByName: "Jane Doe",
          },
        ],
      });
    });

    it("neutralizes escape sequences in paths and reasons", async () => {
      mockListing([rule({ path: "evil\u001b[2Jpath", reason: "why\u001b]52;c;x\u0007" })]);

      await run();

      expect(output()).not.toContain("\u001b[2J");
      expect(output()).not.toContain("\u001b]52");
    });

    it("rejects an unknown source before any request", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const program = createProgram();
      program.exitOverride();
      program.commands[0].exitOverride();

      await expect(
        program.parseAsync(["node", "test", "ignore-rules", ...REPO, "--sources", "user,bogus"]),
      ).rejects.toThrow("Use one or more of user, autoconfig, default.");

      expect(RepositoryService.listRepositoryIgnoreRules).not.toHaveBeenCalled();
    });
  });

  describe("--add", () => {
    beforeEach(() => {
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockImplementation(
        (async (_p: string, _o: string, _r: string, body: AddIgnoreRulesBody) => ({
          successful: body.rules.map((r, i) => ({ ...rule(), id: 100 + i, ...r, tools: r.tools ?? [] })),
          failed: [],
        })) as any,
      );
    });

    it("infers the rule type the way tools --import does", async () => {
      await run("--add", "docs/**", "--add", "src/gen/api.ts", "--add", "Makefile");

      expect(RepositoryService.addRepositoryIgnoreRules).toHaveBeenCalledWith(
        "gh", "test-org", "test-repo",
        {
          rules: [
            { path: "docs/**", type: "glob", tools: [] },
            { path: "src/gen/api.ts", type: "file", tools: [] },
            { path: "Makefile", type: "glob", tools: [] },
          ],
        },
        false,
      );
      expect(output()).toContain("3 ignore rules added.");
      expect(output()).toContain("src/gen/api.ts");
    });

    it("sends the tools, reason, source and an explicit type", async () => {
      await run("--add", "src/a.ts", "--type", "glob", "--tools", "eslint,PMD", "--reason", "Generated", "--source", "autoconfig");

      expect(vi.mocked(RepositoryService.addRepositoryIgnoreRules).mock.calls[0][3]).toEqual({
        rules: [{ path: "src/a.ts", type: "glob", tools: [ESLINT, PMD], reason: "Generated", source: "autoconfig" }],
      });
      expect(output()).toContain("ESLint, PMD");
    });

    it("checks with dryRun and says nothing was added", async () => {
      await run("--add", "docs/**", "--dry-run");

      expect(vi.mocked(RepositoryService.addRepositoryIgnoreRules).mock.calls[0][4]).toBe(true);
      expect(output()).toContain("1 ignore rule would be added.");
      expect(output()).toContain("Dry run — nothing was added.");
    });

    it("lists refused rules and fails the run, but not for an existing rule", async () => {
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({
        successful: [],
        failed: [
          { path: "docs/**", type: "glob", error: "AlreadyExists", message: "This rule already exists." },
          { path: "[bad", type: "glob", error: "InvalidPattern", message: "The pattern is not a valid glob." },
        ],
      } as any);

      await run("--add", "docs/**", "--add", "[bad");

      expect(output()).toContain("2 ignore rules weren't added:");
      expect(output()).toContain("The pattern is not a valid glob.");
      expect(process.exitCode).toBe(1);
    });

    it("succeeds when the existing rule already covers the tools", async () => {
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({
        successful: [],
        failed: [{ path: "docs/**", type: "glob", tools: [ESLINT], error: "AlreadyExists", message: "This rule already exists." }],
      } as any);
      mockListing([rule({ id: 11, tools: [] })]);

      await run("--add", "docs/**", "--tools", "eslint");

      expect(vi.mocked(RepositoryService.listRepositoryIgnoreRules).mock.calls[0][6]).toEqual(["user", "autoconfig"]);
      expect(output()).toContain("1 already on Codacy:");
      expect(output()).toContain("Already on Codacy as rule 11.");
      expect(output()).not.toContain("added:");
      expect(process.exitCode).toBeUndefined();
    });

    it("fails when the existing rule is for other tools", async () => {
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({
        successful: [],
        failed: [{ path: "docs/**", type: "glob", tools: [PMD], error: "AlreadyExists", message: "This rule already exists." }],
      } as any);
      mockListing([rule({ id: 11, tools: [ESLINT] })]);

      await run("--add", "docs/**", "--tools", "pmd");

      expect(output()).toContain("1 ignore rule wasn't added:");
      expect(output()).toContain("Rule 11 already ignores this path for ESLint.");
      expect(output()).toContain("codacy ignore-rule gh test-org test-repo 11 --tools <tools>");
      expect(process.exitCode).toBe(1);
    });

    it("fails when a rule for every tool is asked and the existing one has some tools", async () => {
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({
        successful: [],
        failed: [{ path: "docs/**", type: "glob", error: "AlreadyExists", message: "This rule already exists." }],
      } as any);
      mockListing([rule({ id: 11, tools: [ESLINT] })]);

      await createProgram().parseAsync(["node", "test", "-o", "json", "ignore-rules", ...REPO, "--add", "docs/**"]);

      const failed = jsonOutput().failed[0];
      expect(failed.covered).toBe(false);
      expect(failed.existing).toMatchObject({ id: 11, tools: [{ uuid: ESLINT, name: "ESLint" }] });
      expect(process.exitCode).toBe(1);
    });

    it("fails when an organization rule already covers the path, with the reason", async () => {
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({
        successful: [],
        failed: [
          {
            path: "docs/a.md",
            type: "file",
            error: "CoveredByOrganizationRule",
            message: "The organization rule `docs/**` already ignores this path.",
          },
        ],
      } as any);

      await run("--add", "docs/a.md");

      expect(output()).toContain("1 ignore rule wasn't added:");
      expect(output()).toContain("The organization rule `docs/**` already ignores this path.");
      expect(RepositoryService.listRepositoryIgnoreRules).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("refuses --scope before any request", async () => {
      const exit = expectExit();

      await expect(run("--add", "docs/**", "--scope", "repository")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("--scope filters the listing and doesn't apply to --add.");
      expect(RepositoryService.addRepositoryIgnoreRules).not.toHaveBeenCalled();
      exit.mockRestore();
    });

    it("keeps the refusal when the stored rules can't be read", async () => {
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({
        successful: [],
        failed: [{ path: "docs/**", type: "glob", error: "AlreadyExists", message: "This rule already exists." }],
      } as any);
      vi.mocked(RepositoryService.listRepositoryIgnoreRules).mockRejectedValue(new Error("boom"));

      await run("--add", "docs/**");

      expect(output()).toContain("This rule already exists.");
      expect(process.exitCode).toBe(1);
    });

    it("still reports added rules when the tool names can't be read", async () => {
      vi.mocked(ToolsService.listTools).mockRejectedValueOnce(new Error("boom"));

      await run("--add", "docs/**", "--tools", ESLINT);

      expect(output()).toContain("1 ignore rule added.");
      expect(output()).toContain(ESLINT);
      expect(process.exitCode).toBeUndefined();
    });

    it("prints JSON with the added and failed rules", async () => {
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({
        successful: [rule({ id: 100, reason: undefined, matchedFiles: undefined })],
        failed: [{ path: "[bad", type: "glob", error: "InvalidPattern", message: "Not a valid glob." }],
      } as any);

      await createProgram().parseAsync(["node", "test", "-o", "json", "ignore-rules", ...REPO, "--add", "docs/**", "--add", "[bad"]);

      const json = jsonOutput();
      expect(json.dryRun).toBe(false);
      expect(json.added[0]).toMatchObject({ id: 100, path: "docs/**", type: "glob", tools: [] });
      expect(json.failed).toEqual([{ path: "[bad", type: "glob", tools: [], error: "InvalidPattern", message: "Not a valid glob." }]);
    });

    it("explains a configuration file conflict", async () => {
      expectExit();
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockRejectedValue(apiError(409, "Conflict"));

      await expect(run("--add", "docs/**")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("test-repo has a Codacy configuration file.");
      expect(errors()).toContain("exclude_paths");
    });

    it("sends more than 100 rules in batches", async () => {
      const args = Array.from({ length: 150 }, (_, i) => ["--add", `dir${i}/**`]).flat();

      await run(...args);

      expect(RepositoryService.addRepositoryIgnoreRules).toHaveBeenCalledTimes(2);
      expect(vi.mocked(RepositoryService.addRepositoryIgnoreRules).mock.calls[1][3].rules).toHaveLength(50);
      expect(output()).toContain("150 ignore rules added.");
    });

    it.each([
      [["--add", "a/**", "--delete"], "--add and --delete can't be used together."],
      [["--type", "glob"], "--type only applies to --add."],
      [["--reason", "x"], "--reason only applies to --add."],
      [["--add", "a/**", "--search", "x"], "--search filters the listing and doesn't apply to --add."],
      [["--dry-run"], "--dry-run only applies to --add or --delete."],
    ])("refuses %j before any request", async (args, message) => {
      expectExit();

      await expect(run(...args)).rejects.toThrow("process.exit called");

      expect(errors()).toContain(message);
      expect(RepositoryService.addRepositoryIgnoreRules).not.toHaveBeenCalled();
      expect(RepositoryService.listRepositoryIgnoreRules).not.toHaveBeenCalled();
    });
  });

  describe("empty values", () => {
    it.each([
      [["--tools", " , "], "Name at least one tool."],
      [["--search", "  "], "Give the text to search for."],
    ])("rejects %j before any request, so --delete can't widen to every rule", async (args, message) => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const program = createProgram();
      program.exitOverride();
      program.commands[0].exitOverride();

      await expect(
        program.parseAsync(["node", "test", "ignore-rules", ...REPO, ...args, "--delete", "-y"]),
      ).rejects.toThrow(message);

      expect(RepositoryService.listRepositoryIgnoreRules).not.toHaveBeenCalled();
      expect(RepositoryService.deleteRepositoryIgnoreRules).not.toHaveBeenCalled();
    });
  });

  describe("--delete", () => {
    it("reports the rules already deleted in JSON when a later batch fails", async () => {
      expectExit();
      mockListing(Array.from({ length: 120 }, (_, i) => rule({ id: i + 1 })));
      vi.mocked(RepositoryService.deleteRepositoryIgnoreRules)
        .mockResolvedValueOnce(undefined as any)
        .mockRejectedValueOnce(new Error("boom"));

      await expect(
        createProgram().parseAsync(["node", "test", "-o", "json", "ignore-rules", ...REPO, "--delete", "-y"]),
      ).rejects.toThrow("process.exit called");

      const json = jsonOutput();
      expect(json.deleted).toHaveLength(100);
      expect(json.error).toBe("boom");
    });

    it("deletes the stored rules that match, after confirming", async () => {
      mockListing([rule(), rule({ id: 12, path: "tmp/**", source: "autoconfig" })]);
      const confirm = vi.spyOn(prompt, "confirmAction").mockResolvedValue(true);

      await run("--sources", "autoconfig", "--delete");

      expect(vi.mocked(RepositoryService.listRepositoryIgnoreRules).mock.calls[0][6]).toEqual(["autoconfig"]);
      expect(confirm).toHaveBeenCalledWith("Delete 2 ignore rules in test-repo? This cannot be undone.");
      expect(RepositoryService.deleteRepositoryIgnoreRules).toHaveBeenCalledWith("gh", "test-org", "test-repo", { ids: [11, 12] });
      expect(output()).toContain("Deleted 2 ignore rules in test-repo.");
    });

    it("only fetches the repository's own rules", async () => {
      mockListing([rule()]);

      await run("--delete", "-y");

      expect(vi.mocked(RepositoryService.listRepositoryIgnoreRules).mock.calls[0][9]).toEqual(["repository"]);
    });

    it("refuses --scope organization before any request", async () => {
      const exit = expectExit();

      await expect(run("--delete", "-y", "--scope", "organization")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("Organization rules can't be deleted from a repository.");
      expect(RepositoryService.listRepositoryIgnoreRules).not.toHaveBeenCalled();
      exit.mockRestore();
    });

    it("never fetches Codacy defaults when no source is given", async () => {
      mockListing([rule()]);

      await run("--delete", "-y");

      expect(vi.mocked(RepositoryService.listRepositoryIgnoreRules).mock.calls[0][6]).toEqual(["user", "autoconfig"]);
      expect(RepositoryService.deleteRepositoryIgnoreRules).toHaveBeenCalledWith("gh", "test-org", "test-repo", { ids: [11] });
    });

    it("skips the prompt with -y", async () => {
      mockListing([rule()]);
      const confirm = vi.spyOn(prompt, "confirmAction");

      await run("--delete", "-y");

      expect(confirm).not.toHaveBeenCalled();
      expect(RepositoryService.deleteRepositoryIgnoreRules).toHaveBeenCalled();
    });

    it("deletes nothing when the prompt is declined", async () => {
      mockListing([rule()]);
      vi.spyOn(prompt, "confirmAction").mockResolvedValue(false);

      await run("--delete");

      expect(RepositoryService.deleteRepositoryIgnoreRules).not.toHaveBeenCalled();
      expect(output()).toContain("Aborted — nothing was changed.");
    });

    it("shows what would go on a dry run, without a prompt", async () => {
      mockListing([rule()]);
      const confirm = vi.spyOn(prompt, "confirmAction");

      await run("--delete", "--dry-run");

      expect(confirm).not.toHaveBeenCalled();
      expect(RepositoryService.deleteRepositoryIgnoreRules).not.toHaveBeenCalled();
      expect(output()).toContain("Would delete");
      expect(output()).toContain("Dry run — nothing was changed.");
    });

    it("prints the deleted rules as JSON", async () => {
      mockListing([rule()]);

      await createProgram().parseAsync(["node", "test", "-o", "json", "ignore-rules", ...REPO, "--delete", "-y"]);

      const json = jsonOutput();
      expect(json.dryRun).toBe(false);
      expect(json.deleted.map((r: any) => r.id)).toEqual([11]);
    });

    it("says so when nothing matches", async () => {
      mockListing([]);

      await run("--search", "nothing", "--delete", "-y");

      expect(RepositoryService.deleteRepositoryIgnoreRules).not.toHaveBeenCalled();
      expect(output()).toContain("No stored ignore rules match");
    });

    it("deletes more than 100 rules in batches", async () => {
      mockListing(Array.from({ length: 120 }, (_, i) => rule({ id: i + 1 })));

      await run("--delete", "-y");

      expect(RepositoryService.deleteRepositoryIgnoreRules).toHaveBeenCalledTimes(2);
      expect(vi.mocked(RepositoryService.deleteRepositoryIgnoreRules).mock.calls[1][3].ids).toHaveLength(20);
    });

    describe("with --tools", () => {
      beforeEach(() => {
        mockListing([
          rule({ id: 1, path: "a/**", tools: [ESLINT] }),
          rule({ id: 2, path: "b/**", tools: [ESLINT, PMD] }),
          rule({ id: 3, path: "c/**", tools: [] }),
        ]);
        vi.mocked(RepositoryService.updateRepositoryIgnoreRule).mockImplementation(
          (async (_p: string, _o: string, _r: string, id: number, body: { tools: string[] }) => ({
            data: rule({ id, path: "b/**", tools: body.tools }),
          })) as any,
        );
      });

      it("removes the tool, deletes rules left with none and leaves rules for every tool", async () => {
        const confirm = vi.spyOn(prompt, "confirmAction").mockResolvedValue(true);

        await run("--tools", "eslint", "--delete");

        expect(confirm).toHaveBeenCalledWith(
          "Delete 1 ignore rule and remove ESLint from 1 more in test-repo? This cannot be undone.",
        );
        expect(RepositoryService.deleteRepositoryIgnoreRules).toHaveBeenCalledWith("gh", "test-org", "test-repo", { ids: [1] });
        expect(RepositoryService.updateRepositoryIgnoreRule).toHaveBeenCalledWith("gh", "test-org", "test-repo", 2, { tools: [PMD] });
        expect(RepositoryService.updateRepositoryIgnoreRule).toHaveBeenCalledTimes(1);
        const out = output();
        expect(out).toContain("1 rule for every tool left alone (3).");
        expect(out).toContain("Removing ESLint from 1 ignore rule:");
        expect(out).toContain("Deleted 1 ignore rule and removed ESLint from 1 more in test-repo.");
      });

      it("shows the plan as JSON on a dry run, changing nothing", async () => {
        await createProgram().parseAsync(["node", "test", "-o", "json", "ignore-rules", ...REPO, "--tools", "eslint", "--delete", "--dry-run"]);

        const json = jsonOutput();
        expect(json.deleted.map((r: any) => r.id)).toEqual([1]);
        expect(json.changed).toMatchObject([{ id: 2, tools: [{ uuid: PMD, name: "PMD" }] }]);
        expect(json.leftAlone.map((r: any) => r.id)).toEqual([3]);
        expect(RepositoryService.deleteRepositoryIgnoreRules).not.toHaveBeenCalled();
        expect(RepositoryService.updateRepositoryIgnoreRule).not.toHaveBeenCalled();
      });

      it("changes nothing when only rules for every tool match", async () => {
        mockListing([rule({ id: 3, tools: [] })]);
        const confirm = vi.spyOn(prompt, "confirmAction");

        await run("--tools", "eslint", "--delete");

        expect(confirm).not.toHaveBeenCalled();
        expect(output()).toContain("No stored ignore rules match");
        expect(output()).toContain("1 rule for every tool left alone (3).");
      });

      it("reports the configuration file when an update is refused", async () => {
        expectExit();
        vi.mocked(RepositoryService.updateRepositoryIgnoreRule).mockRejectedValue(apiError(409, "Conflict"));

        await expect(run("--tools", "eslint", "--delete", "-y")).rejects.toThrow("process.exit called");

        expect(output()).toContain("Deleted 1 and changed 0 ignore rules before the error.");
        expect(errors()).toContain("test-repo has a Codacy configuration file.");
      });
    });

    it("refuses to delete Codacy defaults before any request", async () => {
      expectExit();

      await expect(run("--sources", "default", "--delete")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("Codacy defaults can't be deleted.");
      expect(RepositoryService.listRepositoryIgnoreRules).not.toHaveBeenCalled();
    });
  });

  it("works with a repository token", async () => {
    delete process.env.CODACY_API_TOKEN;
    process.env.CODACY_PROJECT_TOKEN = "repo-token";
    mockListing([rule()]);

    await run();

    expect(output()).toContain("docs/**");
  });

  describe("--organization-rules", () => {
    const runOrg = (...args: string[]) =>
      createProgram().parseAsync(["node", "test", "ignore-rules", "gh", "test-org", "--organization-rules", ...args]);
    const orgRule = (overrides: Record<string, unknown> = {}) =>
      rule({ id: 87, path: "vendor/**", scope: "organization", matchedFiles: undefined, ...overrides });
    const mockOrgListing = (...pages: unknown[][]) =>
      pages.forEach((data, i) =>
        vi.mocked(IgnoreRulesService.listOrganizationIgnoreRules).mockResolvedValueOnce({
          data,
          pagination: i < pages.length - 1 ? { cursor: `c${i + 1}` } : {},
        } as any),
      );
    const refusal = (error: string, message: string) => ({
      successful: [],
      failed: [{ path: "vendor/**", type: "glob", error, message }],
    });

    beforeEach(() => {
      vi.mocked(IgnoreRulesService.listOrganizationIgnoreRules).mockReset();
      vi.mocked(IgnoreRulesService.listOrganizationIgnoreRuleTools).mockResolvedValue({
        data: [{ uuid: ESLINT, name: "ESLint" }, { uuid: PMD, name: "PMD" }],
      } as any);
    });

    afterEach(() => {
      for (const operation of [
        RepositoryService.listRepositoryIgnoreRules,
        RepositoryService.addRepositoryIgnoreRules,
        RepositoryService.updateRepositoryIgnoreRule,
        RepositoryService.deleteRepositoryIgnoreRules,
      ]) {
        expect(operation).not.toHaveBeenCalled();
      }
    });

    it("lists every page with the filters, and how to change a rule", async () => {
      mockOrgListing([orgRule()], [orgRule({ id: 88, path: "gen/**", tools: [ESLINT] })]);

      await runOrg("--search", "n", "--sources", "user", "--tools", "eslint");

      const calls = vi.mocked(IgnoreRulesService.listOrganizationIgnoreRules).mock.calls;
      expect(calls).toEqual([
        ["gh", "test-org", undefined, 100, "n", ["user"], undefined, [ESLINT]],
        ["gh", "test-org", "c1", 100, "n", ["user"], undefined, [ESLINT]],
      ]);
      const out = output();
      expect(out).toContain("Ignore rules for the organization test-org — Found 2 rules");
      expect(out).toContain("ESLint");
      expect(out).not.toContain("Scope");
      expect(out).not.toContain("Files");
      expect(out).toContain("codacy ignore-rule gh test-org <id> --organization-rules");
    });

    it("prints JSON with IDs and no configuration file fields", async () => {
      mockOrgListing([orgRule({ tools: [PMD] })]);

      await runOrg("--output", "json");

      expect(jsonOutput()).toEqual({
        rules: [
          {
            id: 87,
            path: "vendor/**",
            type: "glob",
            source: "user",
            scope: "organization",
            tools: [{ uuid: PMD, name: "PMD" }],
            reason: "Documentation",
            createdAt: "2026-11-02T10:00:00Z",
            createdByName: "Jane Doe",
          },
        ],
      });
    });

    it("takes the organization from the git remote", async () => {
      mockOrgListing([]);

      await createProgram().parseAsync(["node", "test", "ignore-rules", "--organization-rules"]);

      expect(vi.mocked(IgnoreRulesService.listOrganizationIgnoreRules).mock.calls[0].slice(0, 2)).toEqual(["gh", "auto-org"]);
      expect(errors()).toContain("Using gh / auto-org (from git remote)");
    });

    it.each([false, true])("adds rules (dry run: %s)", async (dryRun) => {
      vi.mocked(IgnoreRulesService.addOrganizationIgnoreRules).mockResolvedValue({
        successful: [orgRule({ id: dryRun ? undefined : 87 })],
        failed: [],
      } as any);

      await runOrg("--add", "vendor/**", "--tools", "eslint", "--reason", "Vendored", ...(dryRun ? ["--dry-run"] : []));

      expect(IgnoreRulesService.addOrganizationIgnoreRules).toHaveBeenCalledWith(
        "gh",
        "test-org",
        { rules: [{ path: "vendor/**", type: "glob", tools: [ESLINT], reason: "Vendored" }] },
        dryRun,
      );
      expect(output()).toContain(dryRun ? "1 ignore rule would be added." : "1 ignore rule added.");
      expect(output().includes("applies this on its next analysis")).toBe(!dryRun);
    });

    it("succeeds when an existing rule covers the tools", async () => {
      vi.mocked(IgnoreRulesService.addOrganizationIgnoreRules).mockResolvedValue(refusal("AlreadyExists", "Exists.") as any);
      mockOrgListing([orgRule()]);

      await runOrg("--add", "vendor/**");

      expect(output()).toContain("Already on Codacy as rule 87.");
      expect(process.exitCode).toBeUndefined();
    });

    it("fails when an existing rule is for other tools, with the command that changes it", async () => {
      vi.mocked(IgnoreRulesService.addOrganizationIgnoreRules).mockResolvedValue(refusal("AlreadyExists", "Exists.") as any);
      mockOrgListing([orgRule({ tools: [ESLINT] })]);

      await runOrg("--add", "vendor/**");

      expect(output()).toContain("codacy ignore-rule gh test-org 87 --organization-rules --tools <tools>");
      expect(process.exitCode).toBe(1);
    });

    it("deletes the rules that match after a question that names the impact", async () => {
      const confirm = vi.spyOn(prompt, "confirmAction").mockResolvedValue(true);
      mockOrgListing([orgRule()]);

      await runOrg("--search", "vendor", "--delete");

      expect(confirm).toHaveBeenCalledWith(
        "Delete 1 ignore rule in the organization test-org? This affects every repository of the organization. This cannot be undone.",
      );
      expect(IgnoreRulesService.deleteOrganizationIgnoreRules).toHaveBeenCalledWith("gh", "test-org", { ids: [87] });
      expect(output()).toContain("Deleted 1 ignore rule in the organization test-org.");
    });

    it("changes nothing when the question is declined, or on a dry run", async () => {
      vi.spyOn(prompt, "confirmAction").mockResolvedValue(false);
      mockOrgListing([orgRule()]);
      await runOrg("--delete");
      mockOrgListing([orgRule()]);
      await runOrg("--delete", "--dry-run");

      expect(IgnoreRulesService.deleteOrganizationIgnoreRules).not.toHaveBeenCalled();
    });

    it("removes tools from the rules with --tools --delete", async () => {
      mockOrgListing([orgRule({ tools: [ESLINT, PMD] }), orgRule({ id: 88, path: "gen/**" })]);
      vi.mocked(IgnoreRulesService.updateOrganizationIgnoreRule).mockResolvedValue({ data: orgRule({ tools: [PMD] }) } as any);

      await runOrg("--tools", "eslint", "--delete", "-y");

      expect(IgnoreRulesService.updateOrganizationIgnoreRule).toHaveBeenCalledExactlyOnceWith("gh", "test-org", 87, { tools: [PMD] });
      expect(IgnoreRulesService.deleteOrganizationIgnoreRules).not.toHaveBeenCalled();
      expect(output()).toContain("codacy ignore-rule gh test-org <id> --organization-rules --tools <tools>");
    });

    it.each([
      [["--scope", "organization"], "--scope filters a repository's list"],
      [["--add", "a/**", "--source", "autoconfig"], "--source doesn't apply to --organization-rules."],
      [["--sources", "default"], "Codacy defaults aren't organization rules."],
    ])("refuses %j before any request", async (args, message) => {
      expectExit();

      await expect(runOrg(...args)).rejects.toThrow("process.exit called");

      expect(errors()).toContain(message);
      expect(IgnoreRulesService.listOrganizationIgnoreRules).not.toHaveBeenCalled();
      expect(IgnoreRulesService.addOrganizationIgnoreRules).not.toHaveBeenCalled();
    });

    it("refuses a repository argument", async () => {
      expectExit();

      await expect(run("--organization-rules", "--delete", "-y")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("It takes an organization and no repository.");
      expect(IgnoreRulesService.listOrganizationIgnoreRules).not.toHaveBeenCalled();
    });
  });
});
