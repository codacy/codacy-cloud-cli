import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Command } from "commander";
import { registerToolsCommand } from "./tools";
import * as fs from "fs";
import { AnalysisService } from "../api/client/services/AnalysisService";
import { ToolsService } from "../api/client/services/ToolsService";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { ApiError } from "../api/client/core/ApiError";
import * as importConfig from "../utils/import-config";
import * as prompt from "../utils/prompt";

vi.mock("../api/client/services/AnalysisService");
vi.mock("../api/client/services/CodingStandardsService");
vi.mock("../api/client/services/ToolsService");
vi.mock("../api/client/services/RepositoryService");
vi.mock("../utils/credentials", () => ({ loadCredentials: vi.fn(() => null) }));
vi.mock("../utils/git-remote", () => ({
  detectRepoContext: vi.fn(() => ({
    provider: "gh",
    organization: "auto-org",
    repository: "auto-repo",
  })),
}));
vi.spyOn(console, "log").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});

function createProgram(): Command {
  const program = new Command();
  program.option("-o, --output <format>", "output format", "table");
  registerToolsCommand(program);
  return program;
}

const mockTools = [
  {
    uuid: "uuid-eslint",
    name: "ESLint",
    isClientSide: false,
    settings: {
      isEnabled: true,
      followsStandard: false,
      isCustom: false,
      hasConfigurationFile: true,
      usesConfigurationFile: true,
      enabledBy: [{ name: "OWASP Top 10" }],
    },
  },
  {
    uuid: "uuid-semgrep",
    name: "Semgrep",
    isClientSide: false,
    settings: {
      isEnabled: true,
      followsStandard: false,
      isCustom: false,
      hasConfigurationFile: false,
      usesConfigurationFile: false,
      enabledBy: [{ name: "OWASP Top 10" }],
    },
  },
  {
    uuid: "uuid-trivy",
    name: "Trivy",
    isClientSide: true,
    settings: {
      isEnabled: false,
      followsStandard: false,
      isCustom: false,
      hasConfigurationFile: false,
      usesConfigurationFile: false,
      enabledBy: [],
    },
  },
];

function getAllOutput(): string {
  return (console.log as ReturnType<typeof vi.fn>).mock.calls
    .map((c) => c[0])
    .join("\n");
}

describe("tools command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CODACY_API_TOKEN = "test-token";
    vi.mocked(AnalysisService.listRepositoryTools).mockResolvedValue({
      data: mockTools,
      pagination: undefined,
    } as any);
  });

  it("should list enabled and disabled tool groups", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "test",
      "tools",
      "gh",
      "test-org",
      "test-repo",
    ]);

    expect(AnalysisService.listRepositoryTools).toHaveBeenCalledWith(
      "gh",
      "test-org",
      "test-repo",
    );

    const output = getAllOutput();
    expect(output).toContain("Enabled tools");
    expect(output).toContain("Disabled tools");
    expect(output).toContain("ESLint");
    expect(output).toContain("Semgrep");
    expect(output).toContain("Trivy");
  });

  it("should show config file status correctly", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "test",
      "tools",
      "gh",
      "test-org",
      "test-repo",
    ]);

    const output = getAllOutput();
    // ESLint uses a config file → Applied
    expect(output).toContain("Applied");
    // ESLint uses a config file → Applied; Semgrep has no config file → "—" (dim dash)
    expect(output).not.toContain("Not Available");
  });

  it("should show coding standards in Via Standard column", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "test",
      "tools",
      "gh",
      "test-org",
      "test-repo",
    ]);

    const output = getAllOutput();
    expect(output).toContain("OWASP Top 10");
  });

  it("should show client-side note for client-side tools", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "test",
      "tools",
      "gh",
      "test-org",
      "test-repo",
    ]);

    const output = getAllOutput();
    expect(output).toContain("Client-side tool");
  });

  it("should output JSON when --output json is specified", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "test",
      "--output",
      "json",
      "tools",
      "gh",
      "test-org",
      "test-repo",
    ]);

    const output = getAllOutput();
    expect(output).toContain('"ESLint"');
    expect(output).toContain('"uuid-eslint"');
  });

  it("should show 'Overwritten by file' in Via Standard when config file is applied", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "test",
      "tools",
      "gh",
      "test-org",
      "test-repo",
    ]);

    const output = getAllOutput();
    // ESLint uses a config file → Via Standard shows "Overwritten by file"
    expect(output).toContain("Overwritten by file");
  });

  it("should show 'Available' for tool with config file not applied", async () => {
    vi.mocked(AnalysisService.listRepositoryTools).mockResolvedValue({
      data: [
        {
          uuid: "uuid-pylint",
          name: "Pylint",
          isClientSide: false,
          settings: {
            isEnabled: true,
            followsStandard: false,
            isCustom: false,
            hasConfigurationFile: true,
            usesConfigurationFile: false,
            enabledBy: [],
          },
        },
      ],
      pagination: undefined,
    } as any);

    const program = createProgram();
    await program.parseAsync([
      "node",
      "test",
      "tools",
      "gh",
      "test-org",
      "test-repo",
    ]);

    const output = getAllOutput();
    expect(output).toContain("Available");
  });

  it("should fail when CODACY_API_TOKEN is not set", async () => {
    delete process.env.CODACY_API_TOKEN;

    const mockExit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit called");
    });

    const program = createProgram();
    await expect(
      program.parseAsync([
        "node",
        "test",
        "tools",
        "gh",
        "test-org",
        "test-repo",
      ]),
    ).rejects.toThrow("process.exit called");

    mockExit.mockRestore();
  });

  // ─── Import mode ──────────────────────────────────────────────────────

  describe("--import", () => {
    const configContent = JSON.stringify({
      version: 1,
      metadata: {
        repositoryId: null,
        repositoryName: null,
        createdAt: "2025-01-01",
        updatedAt: "2025-01-01",
        languages: ["TypeScript"],
      },
      tools: [
        {
          toolId: "ESLint",
          patterns: [{ patternId: "no-unused-vars" }],
        },
      ],
    });

    const tmpConfigPath = "/tmp/test-import-config.json";

    beforeEach(() => {
      fs.writeFileSync(tmpConfigPath, configContent);
      vi.mocked(AnalysisService.updateRepositoryToolPatterns).mockResolvedValue(undefined as any);
      vi.mocked(AnalysisService.configureTool).mockResolvedValue(undefined as any);
      vi.spyOn(importConfig, "fetchAllTools").mockResolvedValue([
        {
          uuid: "uuid-eslint",
          name: "ESLint",
          shortName: "eslint",
          prefix: "ESLint_",
          version: "1.0",
          needsCompilation: false,
          configurationFilenames: [],
          dockerImage: "docker/eslint",
          languages: ["TypeScript"],
          clientSide: false,
          standalone: false,
          enabledByDefault: false,
          configurable: true,
        },
      ] as any);
      vi.spyOn(importConfig, "getLocalSupportedToolIds").mockResolvedValue(["ESLint"]);
      vi.mocked(AnalysisService.getRepositoryWithAnalysis).mockResolvedValue({
        data: {
          repository: {
            provider: "gh",
            owner: "test-org",
            name: "test-repo",
            standards: [],
            languages: [],
            problems: [],
          },
        },
      } as any);
    });

    afterEach(() => {
      if (fs.existsSync(tmpConfigPath)) fs.unlinkSync(tmpConfigPath);
    });

    it("should import config with --skip-approval", async () => {
      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "-y",
      ]);

      const output = getAllOutput();
      expect(output).toContain("imported successfully");
    });

    it("prints the tools that unlinking coding standards changed beyond the preview", async () => {
      const pylint = {
        uuid: "uuid-pylint",
        name: "Pylint",
        shortName: "pylint",
        prefix: "Pylint_",
        version: "1.0",
        needsCompilation: false,
        configurationFilenames: [],
        dockerImage: "docker/pylint",
        languages: ["Python"],
        clientSide: false,
        standalone: false,
        enabledByDefault: true,
        configurable: true,
      };
      const allTools = await importConfig.fetchAllTools();
      vi.spyOn(importConfig, "fetchAllTools").mockResolvedValue([...allTools, pylint] as any);
      vi.spyOn(importConfig, "getLocalSupportedToolIds").mockResolvedValue(["ESLint", "Pylint"]);
      vi.mocked(CodingStandardsService.applyCodingStandardToRepositories).mockResolvedValue({} as any);
      vi.mocked(AnalysisService.getRepositoryWithAnalysis).mockResolvedValue({
        data: {
          repository: {
            provider: "gh",
            owner: "test-org",
            name: "test-repo",
            standards: [{ id: 100, name: "Our Default" }],
            languages: [],
            problems: [],
          },
        },
      } as any);
      // Unlinking the standard hands the tools to Codacy's defaults, which turn
      // on Pylint (supported locally) and SonarCSharp (cloud-only).
      const enabledByDefault = (uuid: string, name: string) => ({
        uuid,
        name,
        isClientSide: false,
        settings: { ...mockTools[0].settings, enabledBy: [] },
      });
      vi.mocked(AnalysisService.listRepositoryTools)
        .mockResolvedValueOnce({ data: mockTools } as any)
        .mockResolvedValueOnce({
          data: [
            ...mockTools,
            enabledByDefault("uuid-pylint", "Pylint"),
            enabledByDefault("uuid-sonar", "SonarCSharp"),
          ],
        } as any);

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "--force", "-y",
      ]);

      expect(AnalysisService.configureTool).toHaveBeenCalledWith(
        "gh", "test-org", "test-repo", "uuid-pylint", { enabled: false },
      );
      const output = getAllOutput();
      expect(output).toContain(
        "After unlinking coding standards, also disabled 1 tool not in the config: Pylint",
      );
      expect(output).toContain("enabled 1 cloud-only tool, left unchanged: SonarCSharp");
      expect(output).toContain("imported successfully");
    });

    it("should cancel import when user declines confirmation", async () => {
      vi.spyOn(prompt, "confirmAction").mockResolvedValue(false);

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath,
      ]);

      const output = getAllOutput();
      expect(output).toContain("cancelled");
      expect(AnalysisService.configureTool).not.toHaveBeenCalled();
    });

    it("should warn about coding standards", async () => {
      vi.mocked(AnalysisService.getRepositoryWithAnalysis).mockResolvedValue({
        data: {
          repository: {
            provider: "gh",
            owner: "test-org",
            name: "test-repo",
            standards: [{ id: 1, name: "Security" }],
            languages: [],
            problems: [],
          },
        },
      } as any);

      vi.spyOn(prompt, "confirmAction").mockResolvedValue(false);

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath,
      ]);

      const output = getAllOutput();
      expect(output).toContain("Security");
      expect(output).toContain("coding standard");
    });

    it("should unlink coding standards with --force", async () => {
      vi.mocked(CodingStandardsService.applyCodingStandardToRepositories).mockResolvedValue({} as any);
      vi.mocked(AnalysisService.getRepositoryWithAnalysis).mockResolvedValue({
        data: {
          repository: {
            provider: "gh",
            owner: "test-org",
            name: "test-repo",
            standards: [
              { id: 100, name: "Security" },
              { id: 200, name: "OWASP10" },
            ],
            languages: [],
            problems: [],
          },
        },
      } as any);

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "--force", "-y",
      ]);

      // Should unlink both standards
      expect(CodingStandardsService.applyCodingStandardToRepositories).toHaveBeenCalledWith(
        "gh", "test-org", 100, { link: [], unlink: ["test-repo"] },
      );
      expect(CodingStandardsService.applyCodingStandardToRepositories).toHaveBeenCalledWith(
        "gh", "test-org", 200, { link: [], unlink: ["test-repo"] },
      );

      const output = getAllOutput();
      expect(output).toContain("will stop following");
      expect(output).toContain("Security");
      expect(output).toContain("OWASP10");
      expect(output).toContain("imported successfully");
    });

    it("should report errors for failing tools", async () => {
      vi.mocked(AnalysisService.configureTool).mockRejectedValue(
        new Error("Conflict"),
      );

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "-y",
      ]);

      const output = getAllOutput();
      expect(output).toContain("error");
    });
  });

  describe("auto-detect from git remote", () => {
    it("should auto-detect provider/org/repo when no positional args are provided", async () => {
      const program = createProgram();
      await program.parseAsync(["node", "test", "tools"]);

      expect(AnalysisService.listRepositoryTools).toHaveBeenCalledWith(
        "gh",
        "auto-org",
        "auto-repo",
      );
    });
  });

  describe("with a repository token", () => {
    const configContent = JSON.stringify({
      version: 1,
      metadata: {
        repositoryId: null,
        repositoryName: null,
        createdAt: "2025-01-01",
        updatedAt: "2025-01-01",
        languages: ["TypeScript"],
      },
      tools: [{ toolId: "ESLint", patterns: [{ patternId: "no-unused-vars" }] }],
    });
    const tmpConfigPath = "/tmp/test-import-repo-token.json";

    /** Mocks the import flow, with `standards` controlling the --force path. */
    function setupImport(standards: { id: number; name: string }[]) {
      fs.writeFileSync(tmpConfigPath, configContent);
      vi.mocked(AnalysisService.updateRepositoryToolPatterns).mockResolvedValue(
        undefined as any,
      );
      vi.mocked(AnalysisService.configureTool).mockResolvedValue(undefined as any);
      vi.spyOn(importConfig, "fetchAllTools").mockResolvedValue([
        {
          uuid: "uuid-eslint",
          name: "ESLint",
          shortName: "eslint",
          prefix: "ESLint_",
          languages: ["TypeScript"],
          clientSide: false,
          standalone: false,
          configurable: true,
        },
      ] as any);
      vi.spyOn(importConfig, "getLocalSupportedToolIds").mockResolvedValue([
        "ESLint",
      ]);
      vi.mocked(AnalysisService.getRepositoryWithAnalysis).mockResolvedValue({
        data: {
          repository: {
            provider: "gh",
            owner: "test-org",
            name: "test-repo",
            standards,
            languages: [],
            problems: [],
          },
        },
      } as any);
    }

    afterEach(() => {
      if (fs.existsSync(tmpConfigPath)) fs.unlinkSync(tmpConfigPath);
    });

    it("lists tools — listRepositoryTools accepts a repository token", async () => {
      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--repository-token", "rt",
      ]);

      expect(AnalysisService.listRepositoryTools).toHaveBeenCalled();
    });

    it("imports a configuration — configureTool accepts a repository token", async () => {
      setupImport([]);

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "-y", "--repository-token", "rt",
      ]);

      expect(getAllOutput()).toContain("imported successfully");
    });

    it("refuses --force when standards would actually be unlinked", async () => {
      setupImport([{ id: 100, name: "Security" }]);
      vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit called");
      });

      const program = createProgram();
      await expect(
        program.parseAsync([
          "node", "test", "tools", "gh", "test-org", "test-repo",
          "--import", tmpConfigPath, "--force", "-y", "--repository-token", "rt",
        ]),
      ).rejects.toThrow("process.exit called");

      expect(
        CodingStandardsService.applyCodingStandardToRepositories,
      ).not.toHaveBeenCalled();
      // Nothing may be applied: the user must never approve — or half-execute —
      // a plan that says "will stop following", since leaving the standard in
      // place while reconfiguring tools is the exact state --force prevents.
      expect(AnalysisService.configureTool).not.toHaveBeenCalled();
      expect(getAllOutput()).not.toContain("will stop following");
    });

    it("warns but proceeds when --force has no standards to unlink", async () => {
      setupImport([]);

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "--force", "-y", "--repository-token", "rt",
      ]);

      const warnings = (console.error as ReturnType<typeof vi.fn>).mock.calls
        .flat()
        .join("\n");
      expect(warnings).toContain("--force ignored");
      expect(getAllOutput()).toContain("imported successfully");
    });

    it("points at Codacy rather than --force in the standards hint", async () => {
      setupImport([{ id: 100, name: "Security" }]);
      vi.spyOn(prompt, "confirmAction").mockResolvedValue(false);

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "--repository-token", "rt",
      ]);

      const output = getAllOutput();
      // Both remedies the default hint suggests are themselves refused here.
      expect(output).toContain("can't be unlinked with a repository token");
      expect(output).not.toContain("Use --force to unlink them");
    });
  });

  describe("--import with exclude patterns", () => {
    const tmpConfigPath = "/tmp/test-import-exclude.json";
    const eslintTool = {
      uuid: "uuid-eslint",
      name: "ESLint",
      shortName: "eslint",
      prefix: "ESLint_",
      languages: ["TypeScript"],
      clientSide: false,
      standalone: false,
      configurable: true,
    };

    function writeConfig(exclude?: string[]) {
      fs.writeFileSync(
        tmpConfigPath,
        JSON.stringify({
          version: 1,
          exclude,
          tools: [
            {
              toolId: "ESLint",
              patterns: [{ patternId: "no-unused-vars" }],
              exclude: ["**/__tests__/**"],
            },
          ],
        }),
      );
    }

    const addCalls = () => vi.mocked(RepositoryService.addRepositoryIgnoreRules).mock.calls;

    beforeEach(() => {
      writeConfig(["src/generated/**", "/vendor/**"]);
      vi.mocked(AnalysisService.updateRepositoryToolPatterns).mockResolvedValue(undefined as any);
      vi.mocked(AnalysisService.configureTool).mockResolvedValue(undefined as any);
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({
        successful: [],
        failed: [],
      });
      vi.spyOn(importConfig, "fetchAllTools").mockResolvedValue([eslintTool] as any);
      vi.spyOn(importConfig, "getLocalSupportedToolIds").mockResolvedValue(["ESLint"]);
      vi.mocked(AnalysisService.getRepositoryWithAnalysis).mockResolvedValue({
        data: {
          repository: {
            provider: "gh",
            owner: "test-org",
            name: "test-repo",
            standards: [],
            languages: [],
            problems: [],
          },
        },
      } as any);
    });

    afterEach(() => {
      if (fs.existsSync(tmpConfigPath)) fs.unlinkSync(tmpConfigPath);
    });

    it("previews with dryRun, then adds the same rules with the import reason", async () => {
      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "-y",
      ]);

      expect(addCalls().map((c) => c[4])).toEqual([true, false]);
      expect(addCalls()[1][3].rules).toEqual([
        { path: "src/generated/**", type: "glob", tools: [], source: "user", reason: "Imported from test-import-exclude.json" },
        { path: "**/__tests__/**", type: "glob", tools: ["uuid-eslint"], source: "user", reason: "Imported from test-import-exclude.json" },
      ]);
      const output = getAllOutput();
      expect(output).toContain("2 ignore rules would be added, 1 for every tool and 1 for specific tools.");
      expect(output).toContain("2 ignore rules added, 1 for every tool and 1 for specific tools.");
      expect(output).toContain("/vendor/**");
      expect(output).toContain("imported successfully");
    });

    it("--dry-run shows the whole import, writes nothing and doesn't prompt", async () => {
      const confirm = vi.spyOn(prompt, "confirmAction");

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "--dry-run",
      ]);

      expect(addCalls().map((c) => c[4])).toEqual([true]);
      expect(AnalysisService.configureTool).not.toHaveBeenCalled();
      expect(AnalysisService.updateRepositoryToolPatterns).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      const output = getAllOutput();
      expect(output).toContain("will be reconfigured: ESLint");
      expect(output).toContain("would be added");
      expect(output).toContain("Dry run, nothing was changed.");
    });

    it("--source autoconfig records the rules as added by auto-configuration", async () => {
      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "--source", "autoconfig", "-y",
      ]);

      for (const call of addCalls()) {
        expect(call[3].rules.every((r) => r.source === "autoconfig" && r.reason === "Auto-configuration")).toBe(true);
      }
    });

    it("refuses --source without --import, and a source other than user or autoconfig", async () => {
      vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit called");
      });

      await expect(
        createProgram().parseAsync(["node", "test", "tools", "gh", "test-org", "test-repo", "--source", "autoconfig"]),
      ).rejects.toThrow("process.exit called");
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining("--source only applies to --import."));

      const program = createProgram();
      program.exitOverride();
      program.commands[0].exitOverride();
      await expect(
        program.parseAsync([
          "node", "test", "tools", "gh", "test-org", "test-repo", "--import", tmpConfigPath, "--source", "default",
        ]),
      ).rejects.toThrow("Use user or autoconfig.");
      expect(RepositoryService.addRepositoryIgnoreRules).not.toHaveBeenCalled();
    });

    it("refuses --dry-run without --import", async () => {
      vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit called");
      });

      const program = createProgram();
      await expect(
        program.parseAsync(["node", "test", "tools", "gh", "test-org", "test-repo", "--dry-run"]),
      ).rejects.toThrow("process.exit called");

      expect(console.error).toHaveBeenCalledWith(expect.stringContaining("--dry-run only applies to --import."));
      expect(AnalysisService.listRepositoryTools).not.toHaveBeenCalled();
    });

    it("lists the rules already on Codacy on a second run and adds nothing", async () => {
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockImplementation(
        (_p, _o, _r, body) =>
          Promise.resolve({
            successful: [],
            failed: body.rules.map((r) => ({
              path: r.path,
              type: r.type,
              error: "AlreadyExists",
              message: "A rule for this path already exists.",
            })),
          }) as any,
      );

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "-y",
      ]);

      const output = getAllOutput();
      expect(output).toContain("0 ignore rules added.");
      expect(output).toContain("2 already on Codacy.");
      expect(output).toContain("imported successfully");
    });

    it("skips the rules with one line on a repository with a configuration file, and still imports the tools", async () => {
      vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockRejectedValue(
        new ApiError(
          { method: "POST", url: "/ignore-rules" } as any,
          { url: "/ignore-rules", ok: false, status: 409, statusText: "Conflict", body: {} },
          "Conflict",
        ),
      );

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "-y",
      ]);

      expect(addCalls()).toHaveLength(1);
      expect(AnalysisService.configureTool).toHaveBeenCalled();
      const output = getAllOutput();
      expect(output).toContain(
        `test-repo has a Codacy configuration file, so Codacy reads ignores from it. The 2 exclude patterns in ${tmpConfigPath} won't be imported.`,
      );
      expect(output).toContain("imported successfully");
    });

    it("counts a failed batch as an import error", async () => {
      vi.mocked(RepositoryService.addRepositoryIgnoreRules)
        .mockResolvedValueOnce({ successful: [], failed: [] })
        .mockRejectedValueOnce(new Error("network down"));

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "-y",
      ]);

      const output = getAllOutput();
      expect(output).toContain("Import completed with 1 error(s):");
      expect(output).toContain("2 ignore rules: network down");
    });

    it("makes no ignore rules call for a config without exclude", async () => {
      fs.writeFileSync(
        tmpConfigPath,
        JSON.stringify({ version: 1, tools: [{ toolId: "ESLint", patterns: [] }] }),
      );

      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "-y",
      ]);

      expect(RepositoryService.addRepositoryIgnoreRules).not.toHaveBeenCalled();
      expect(getAllOutput()).not.toContain("ignore rule");
    });

    it("imports the rules with a repository token", async () => {
      const program = createProgram();
      await program.parseAsync([
        "node", "test", "tools", "gh", "test-org", "test-repo",
        "--import", tmpConfigPath, "-y", "--repository-token", "rt",
      ]);

      expect(addCalls().map((c) => c[4])).toEqual([true, false]);
      expect(getAllOutput()).toContain("2 ignore rules added");
    });
  });
});
