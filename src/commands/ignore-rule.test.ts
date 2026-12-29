import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Command } from "commander";
import { registerIgnoreRuleCommand } from "./ignore-rule";
import { IgnoreRulesService } from "../api/client/services/IgnoreRulesService";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { ToolsService } from "../api/client/services/ToolsService";
import { ApiError } from "../api/client/core/ApiError";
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
  registerIgnoreRuleCommand(program);
  return program;
}

const run = (...args: string[]) =>
  createProgram().parseAsync(["node", "test", "ignore-rule", ...REPO, ...args]);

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
    tools: [ESLINT],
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

function expectExit() {
  return vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("process.exit called");
  });
}

describe("ignore-rule command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CODACY_API_TOKEN = "test-token";
    delete process.env.CODACY_PROJECT_TOKEN;
    vi.mocked(RepositoryService.listRepositoryIgnoreRuleTools).mockResolvedValue({
      data: [{ uuid: ESLINT, name: "ESLint" }],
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
    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  describe("show", () => {
    it("finds the rule across pages and prints it", async () => {
      vi.mocked(RepositoryService.listRepositoryIgnoreRules)
        .mockResolvedValueOnce({ hasCodacyConfigurationFile: false, data: [rule({ id: 10, path: "a/**" })], pagination: { cursor: "c2" } } as any)
        .mockResolvedValueOnce({ hasCodacyConfigurationFile: false, data: [rule()], pagination: {} } as any);

      await run("11");

      expect(vi.mocked(RepositoryService.listRepositoryIgnoreRules).mock.calls[0][9]).toEqual(["repository"]);

      expect(vi.mocked(RepositoryService.listRepositoryIgnoreRules).mock.calls[0][6]).toEqual(["user", "autoconfig"]);
      const out = output();
      expect(out).toContain("docs/**");
      expect(out).toContain("ESLint");
      expect(out).toContain("Documentation");
      expect(out).toContain("Jane Doe");
      expect(out).not.toContain("a/**");
    });

    it("prints JSON", async () => {
      mockListing([rule()], { hasCodacyConfigurationFile: true });

      await createProgram().parseAsync(["node", "test", "-o", "json", "ignore-rule", ...REPO, "11"]);

      expect(jsonOutput()).toMatchObject({
        hasCodacyConfigurationFile: true,
        rule: { id: 11, path: "docs/**", tools: [{ uuid: ESLINT, name: "ESLint" }] },
      });
    });

    it("errors when the rule doesn't exist", async () => {
      expectExit();
      mockListing([rule()]);

      await expect(run("99")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("Ignore rule 99 not found in test-repo.");
    });

    it("rejects an ID that isn't a number before any request", async () => {
      expectExit();

      await expect(run("12abc")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("Invalid ignore rule ID: 12abc");
      expect(RepositoryService.listRepositoryIgnoreRules).not.toHaveBeenCalled();
    });
  });

  describe("update", () => {
    beforeEach(() => {
      vi.mocked(RepositoryService.updateRepositoryIgnoreRule).mockImplementation(
        (async (_p: string, _o: string, _r: string, id: number, body: object) => ({ data: rule({ id, ...body }) })) as any,
      );
    });

    it("sets the tools by name", async () => {
      await run("11", "--tools", "eslint,pmd");

      expect(RepositoryService.updateRepositoryIgnoreRule).toHaveBeenCalledWith(
        "gh", "test-org", "test-repo", 11, { tools: [ESLINT, PMD] },
      );
      expect(output()).toContain("Ignore rule 11 updated.");
      expect(output()).toContain("ESLint, PMD");
    });

    it("makes the rule apply to every tool and changes the reason", async () => {
      await run("11", "--all-tools", "--reason", "Generated code");

      expect(RepositoryService.updateRepositoryIgnoreRule).toHaveBeenCalledWith(
        "gh", "test-org", "test-repo", 11, { tools: [], reason: "Generated code" },
      );
      expect(output()).toContain("All");
    });

    it("changes only the reason, keeping the tools", async () => {
      await run("11", "--reason", "Docs");

      expect(vi.mocked(RepositoryService.updateRepositoryIgnoreRule).mock.calls[0][4]).toEqual({ reason: "Docs" });
    });

    it("explains a configuration file conflict", async () => {
      expectExit();
      vi.mocked(RepositoryService.updateRepositoryIgnoreRule).mockRejectedValue(
        new ApiError({ method: "PATCH", url: "/x" } as any, { url: "/x", ok: false, status: 409, statusText: "Conflict", body: {} } as any, "Conflict"),
      );

      await expect(run("11", "--reason", "x")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("test-repo has a Codacy configuration file.");
    });

    it("reports the update when the tool names can't be read", async () => {
      vi.mocked(ToolsService.listTools).mockRejectedValue(new Error("boom"));

      await run("11", "--tools", ESLINT);

      expect(RepositoryService.updateRepositoryIgnoreRule).toHaveBeenCalled();
      expect(output()).toContain("Ignore rule 11 updated.");
      expect(output()).toContain(ESLINT);
    });

    it("refuses --tools with --all-tools", async () => {
      expectExit();

      await expect(run("11", "--tools", "eslint", "--all-tools")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("--tools and --all-tools can't be used together.");
      expect(RepositoryService.updateRepositoryIgnoreRule).not.toHaveBeenCalled();
    });
  });

  describe("--delete", () => {
    it("deletes the rule after confirming with its path", async () => {
      mockListing([rule()]);
      const confirm = vi.spyOn(prompt, "confirmAction").mockResolvedValue(true);

      await run("11", "--delete");

      expect(confirm).toHaveBeenCalledWith("Delete ignore rule 11 (docs/**) from test-repo? This cannot be undone.");
      expect(RepositoryService.deleteRepositoryIgnoreRules).toHaveBeenCalledWith("gh", "test-org", "test-repo", { ids: [11] });
      expect(output()).toContain("Deleted ignore rule 11 (docs/**) from test-repo.");
    });

    it("deletes nothing when the prompt is declined", async () => {
      mockListing([rule()]);
      vi.spyOn(prompt, "confirmAction").mockResolvedValue(false);

      await run("11", "--delete");

      expect(RepositoryService.deleteRepositoryIgnoreRules).not.toHaveBeenCalled();
      expect(output()).toContain("Aborted — nothing was deleted.");
    });

    it("skips the prompt with -y and prints JSON", async () => {
      mockListing([rule()]);
      const confirm = vi.spyOn(prompt, "confirmAction");

      await createProgram().parseAsync(["node", "test", "-o", "json", "ignore-rule", ...REPO, "11", "--delete", "-y"]);

      expect(confirm).not.toHaveBeenCalled();
      expect(jsonOutput().deleted).toMatchObject({ id: 11, path: "docs/**" });
    });

    it("errors instead of sending a no-op for an unknown ID", async () => {
      expectExit();
      mockListing([rule()]);

      await expect(run("99", "--delete", "-y")).rejects.toThrow("process.exit called");

      expect(RepositoryService.deleteRepositoryIgnoreRules).not.toHaveBeenCalled();
    });

    it("refuses --delete with an update flag", async () => {
      expectExit();

      await expect(run("11", "--delete", "--reason", "x")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("--delete can't be combined with --tools, --all-tools or --reason.");
    });
  });

  describe("--organization-rules", () => {
    const runOrg = (...args: string[]) =>
      createProgram().parseAsync(["node", "test", "ignore-rule", "gh", "test-org", "87", "--organization-rules", ...args]);
    const orgRule = (overrides: Record<string, unknown> = {}) =>
      rule({ id: 87, path: "vendor/**", scope: "organization", matchedFiles: undefined, ...overrides });

    beforeEach(() => {
      vi.mocked(IgnoreRulesService.listOrganizationIgnoreRules).mockResolvedValue({ data: [orgRule()], pagination: {} } as any);
      vi.mocked(IgnoreRulesService.listOrganizationIgnoreRuleTools).mockResolvedValue({
        data: [{ uuid: ESLINT, name: "ESLint" }],
      } as any);
    });

    afterEach(() => {
      expect(RepositoryService.listRepositoryIgnoreRules).not.toHaveBeenCalled();
      expect(RepositoryService.updateRepositoryIgnoreRule).not.toHaveBeenCalled();
      expect(RepositoryService.deleteRepositoryIgnoreRules).not.toHaveBeenCalled();
    });

    it("shows the rule", async () => {
      await runOrg();

      expect(output()).toContain("vendor/**");
      expect(output()).toContain("ESLint");
      expect(output()).not.toContain("Matched files");
    });

    it("takes the organization from the git remote", async () => {
      await createProgram().parseAsync(["node", "test", "ignore-rule", "87", "--organization-rules"]);

      expect(vi.mocked(IgnoreRulesService.listOrganizationIgnoreRules).mock.calls[0].slice(0, 2)).toEqual(["gh", "auto-org"]);
    });

    it("changes the tools and the reason", async () => {
      vi.mocked(IgnoreRulesService.updateOrganizationIgnoreRule).mockResolvedValue({ data: orgRule({ tools: [] }) } as any);

      await runOrg("--all-tools", "--reason", "Vendored");

      expect(IgnoreRulesService.updateOrganizationIgnoreRule).toHaveBeenCalledWith("gh", "test-org", 87, {
        tools: [],
        reason: "Vendored",
      });
      expect(output()).toContain("Ignore rule 87 updated.");
      expect(output()).toContain("applies this on its next analysis");
    });

    it("deletes the rule after a question that names the impact", async () => {
      const confirm = vi.spyOn(prompt, "confirmAction").mockResolvedValue(true);

      await runOrg("--delete");

      expect(confirm.mock.calls[0][0]).toContain("This affects every repository of the organization.");
      expect(IgnoreRulesService.deleteOrganizationIgnoreRules).toHaveBeenCalledWith("gh", "test-org", { ids: [87] });
    });

    it("fails for an unknown ID and deletes nothing", async () => {
      vi.mocked(IgnoreRulesService.listOrganizationIgnoreRules).mockResolvedValue({ data: [], pagination: {} } as any);
      expectExit();

      await expect(runOrg("--delete", "-y")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("Ignore rule 87 not found in the organization test-org. Run 'codacy ignore-rules gh test-org --organization-rules'");
      expect(IgnoreRulesService.deleteOrganizationIgnoreRules).not.toHaveBeenCalled();
    });

    it("refuses a repository argument", async () => {
      expectExit();

      await expect(run("87", "--organization-rules", "--delete", "-y")).rejects.toThrow("process.exit called");

      expect(errors()).toContain("It takes an organization and no repository.");
      expect(IgnoreRulesService.deleteOrganizationIgnoreRules).not.toHaveBeenCalled();
    });
  });
});
