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

// The exact ignore rules output of an import with every kind of row; an agent skill parses it.
const DRY_RUN_BLOCK = [
  "2 ignore rules would be added, 1 for every tool and 1 for specific tools.",
  "  src/generated/**   every tool",
  "  **/__tests__/**    ESLint",
  "3 already on Codacy.",
  "  docs/**       every tool        added by user",
  "  legacy/**     every tool        added by auto-configuration",
  "  fixtures/**   ESLint, Semgrep   added by autoconfig (other)",
  "1 already ignored by Codacy's defaults.",
  "  node_modules/**",
  "2 other ignore rules from auto-configuration:",
  "  old/**   every tool",
  "  tmp/**   uuid-gone",
  "3 exclude patterns won't be imported:",
  "Pattern    Tools   Reason",
  "/vendor/** All     A leading / matches nothing in the Codacy Analysis CLI. Write vendor/** instead.",
  "scripts/** All     This path already has a rule for ESLint. Make that rule apply to every tool on Codacy.",
  "e2e/**     Semgrep This path already has a rule for ESLint. Add the tool to that rule on Codacy.",
  "",
  "Dry run, nothing was changed.",
].join("\n");

const REAL_RUN_BLOCK = DRY_RUN_BLOCK.replace("2 ignore rules would be added", "✓ 2 ignore rules added")
  .replace("won't be imported", "weren't imported")
  .replace("Dry run, nothing was changed.", "✓ Configuration imported successfully.");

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
      vi.mocked(RepositoryService.listRepositoryIgnoreRules).mockReset();
      vi.mocked(RepositoryService.listRepositoryIgnoreRules).mockResolvedValue({
        hasCodacyConfigurationFile: false,
        data: [],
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

    describe("--ignore-rules-report", () => {
      const reportPath = "/tmp/test-ignore-rules-report.json";
      const readReport = () => JSON.parse(fs.readFileSync(reportPath, "utf8"));
      const run = (...args: string[]) =>
        createProgram().parseAsync([
          "node", "test", "tools", "gh", "test-org", "test-repo",
          "--import", tmpConfigPath, "--ignore-rules-report", reportPath, ...args,
        ]);
      const conflict409 = () =>
        new ApiError(
          { method: "POST", url: "/ignore-rules" } as any,
          { url: "/ignore-rules", ok: false, status: 409, statusText: "Conflict", body: {} },
          "Conflict",
        );

      beforeEach(() => {
        if (fs.existsSync(reportPath)) fs.unlinkSync(reportPath);
      });
      afterEach(() => {
        if (fs.existsSync(reportPath)) fs.unlinkSync(reportPath);
      });

      it("writes the dry run's rules to wouldAdd", async () => {
        await run("--dry-run");

        expect(readReport()).toEqual({
          dryRun: true,
          configurationFile: false,
          wouldAdd: [
            { path: "src/generated/**", tools: [] },
            { path: "**/__tests__/**", tools: ["ESLint"] },
          ],
          pathChanges: [],
          conflicts: [],
          fixable: [
            {
              pattern: "/vendor/**",
              tools: [],
              reason: "A leading / matches nothing in the Codacy Analysis CLI. Write vendor/** instead.",
            },
          ],
        });
      });

      it("writes the real run's added rules to pathChanges, from the real request", async () => {
        vi.mocked(RepositoryService.addRepositoryIgnoreRules)
          .mockResolvedValueOnce({ successful: [], failed: [] })
          .mockResolvedValueOnce({
            successful: [],
            failed: [{ path: "**/__tests__/**", type: "glob", error: "LimitReached", message: "Limit of 1000 rules." }],
          });

        await run("-y");

        const report = readReport();
        expect(report.dryRun).toBe(false);
        expect(report.wouldAdd).toEqual([]);
        expect(report.pathChanges).toEqual([{ path: "src/generated/**", tools: [] }]);
        expect(report.conflicts).toEqual([
          { toolName: "ESLint", conflict: "LimitReached", paths: ["**/__tests__/**"], reason: "Limit of 1000 rules." },
        ]);
      });

      it("writes the file when the tool import has errors", async () => {
        vi.mocked(AnalysisService.configureTool).mockRejectedValue(new Error("Conflict"));

        await run("-y");

        expect(getAllOutput()).toContain("Import completed with");
        expect(readReport().pathChanges).toEqual([
          { path: "src/generated/**", tools: [] },
          { path: "**/__tests__/**", tools: ["ESLint"] },
        ]);
      });

      it("lists the paths as ConfigurationFile conflicts for a repository with a .codacy.yaml", async () => {
        vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockRejectedValue(conflict409());

        await run("-y");

        expect(addCalls()).toHaveLength(1);
        const report = readReport();
        expect(report.configurationFile).toBe(true);
        expect(report.pathChanges).toEqual([]);
        expect(report.conflicts.map((c: any) => [c.toolName, c.conflict, c.paths])).toEqual([
          ["", "ConfigurationFile", ["src/generated/**"]],
          ["ESLint", "ConfigurationFile", ["**/__tests__/**"]],
        ]);
        expect(report.fixable.map((f: any) => f.pattern)).toEqual(["/vendor/**"]);
      });

      it("writes an empty report for a config without exclude", async () => {
        fs.writeFileSync(tmpConfigPath, JSON.stringify({ version: 1, tools: [{ toolId: "ESLint", patterns: [] }] }));

        await run("-y");

        expect(readReport()).toEqual({
          dryRun: false,
          configurationFile: false,
          wouldAdd: [],
          pathChanges: [],
          conflicts: [],
          fixable: [],
        });
      });

      it("refuses --ignore-rules-report without --import", async () => {
        vi.spyOn(process, "exit").mockImplementation(() => {
          throw new Error("process.exit called");
        });

        await expect(
          createProgram().parseAsync([
            "node", "test", "tools", "gh", "test-org", "test-repo", "--ignore-rules-report", reportPath,
          ]),
        ).rejects.toThrow("process.exit called");
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining("--ignore-rules-report only applies to --import."),
        );
        expect(fs.existsSync(reportPath)).toBe(false);
      });

      it("case 2: adds only the broader rule of the same import, and prints the covered one", async () => {
        fs.writeFileSync(
          tmpConfigPath,
          JSON.stringify({ version: 1, exclude: ["bulma-customizer/**", "bulma-customizer/index.css"], tools: [] }),
        );

        await run("-y");

        expect(addCalls()[0][3].rules.map((r) => r.path)).toEqual(["bulma-customizer/**", "bulma-customizer/index.css"]);
        expect(addCalls()[1][3].rules.map((r) => r.path)).toEqual(["bulma-customizer/**"]);
        const output = getAllOutput().replace(/\x1b\[[0-9;]*m/g, "");
        expect(output).toContain(
          "1 already covered by a broader rule.\n  bulma-customizer/index.css   every tool   covered by bulma-customizer/**",
        );
        expect(readReport().pathChanges).toEqual([{ path: "bulma-customizer/**", tools: [] }]);
      });

      it("case 4: still sends a path when the broader rule of the same import is refused", async () => {
        fs.writeFileSync(tmpConfigPath, JSON.stringify({ version: 1, exclude: ["a/**", "a/b.js"], tools: [] }));
        vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({
          successful: [],
          failed: [{ path: "a/**", type: "glob", error: "LimitReached", message: "Limit of 1000 rules." }],
        });

        await run("-y");

        expect(addCalls()[1][3].rules.map((r) => r.path)).toEqual(["a/**", "a/b.js"]);
        expect(getAllOutput()).not.toContain("covered by a broader rule");
        expect(readReport().pathChanges).toEqual([{ path: "a/b.js", tools: [] }]);
      });

      it("case 1: sends no rule for a path a stored rule covers", async () => {
        fs.writeFileSync(tmpConfigPath, JSON.stringify({ version: 1, exclude: ["legacy/old/file.js"], tools: [] }));
        vi.mocked(RepositoryService.listRepositoryIgnoreRules).mockResolvedValue({
          hasCodacyConfigurationFile: false,
          data: [{ path: "legacy/**", type: "glob", tools: [], source: "user" }],
        } as any);

        await run("--dry-run");

        expect(RepositoryService.addRepositoryIgnoreRules).not.toHaveBeenCalled();
        expect(readReport()).toMatchObject({ wouldAdd: [], pathChanges: [], conflicts: [] });
      });
    });

    describe("against the stored rules", () => {
      const semgrepTool = { ...eslintTool, uuid: "uuid-semgrep", name: "Semgrep", shortName: "semgrep", prefix: "Semgrep_" };
      const listCalls = () => vi.mocked(RepositoryService.listRepositoryIgnoreRules).mock.calls;
      const stored = (path: string, tools: string[], source: "user" | "autoconfig" | "default", reason?: string) => ({
        path,
        type: "glob" as const,
        tools,
        source,
        scope: source === "default" ? ("organization" as const) : ("repository" as const),
        reason,
      });

      function writeFullConfig() {
        fs.writeFileSync(
          tmpConfigPath,
          JSON.stringify({
            version: 1,
            exclude: ["src/generated/**", "docs/**", "legacy/**", "scripts/**", "node_modules/**", "/vendor/**"],
            tools: [
              { toolId: "ESLint", patterns: [], exclude: ["**/__tests__/**", "fixtures/**", "e2e/**"] },
              { toolId: "Semgrep", patterns: [], exclude: ["fixtures/**", "e2e/**"] },
            ],
          }),
        );
      }

      // Two pages: the CLI must follow the cursor, and skip the Codacy defaults.
      function mockStoredRules() {
        vi.mocked(RepositoryService.listRepositoryIgnoreRules)
          .mockResolvedValueOnce({
            hasCodacyConfigurationFile: false,
            data: [
              stored("docs/**", [], "user", "Imported from codacy.config.json"),
              stored("legacy/**", [], "autoconfig", "Auto-configuration"),
              stored("fixtures/**", ["uuid-eslint", "uuid-semgrep"], "autoconfig", "Repository setup"),
              stored("scripts/**", ["uuid-eslint"], "user"),
            ],
            pagination: { cursor: "2", limit: 4 },
          } as any)
          .mockResolvedValueOnce({
            hasCodacyConfigurationFile: false,
            data: [
              stored("e2e/**", ["uuid-eslint"], "user"),
              stored("old/**", [], "autoconfig", "Auto-configuration"),
              stored("tmp/**", ["uuid-gone"], "autoconfig", "Auto-configuration"),
              stored("**/node_modules/**", [], "default", "Dependencies"),
            ],
          } as any);
      }

      beforeEach(() => {
        writeFullConfig();
        mockStoredRules();
        vi.spyOn(importConfig, "fetchAllTools").mockResolvedValue([eslintTool, semgrepTool] as any);
        vi.spyOn(importConfig, "getLocalSupportedToolIds").mockResolvedValue(["ESLint", "Semgrep"]);
      });

      // Without the color codes, which cli-table3 adds per cell.
      const plainOutput = () => getAllOutput().replace(/\x1b\[[0-9;]*m/g, "");

      // The ignore rules block, from its first line to the end, without trailing spaces.
      const rulesBlock = (first: string) => {
        const lines = plainOutput().split("\n").map((l) => l.trimEnd());
        return lines.slice(lines.findIndex((l) => l.includes(first))).join("\n");
      };

      it("prints every kind of row in the dry run, and sends only the new rules", async () => {
        await createProgram().parseAsync([
          "node", "test", "tools", "gh", "test-org", "test-repo",
          "--import", tmpConfigPath, "--source", "autoconfig", "--dry-run",
        ]);

        expect(listCalls().map((c) => c[3])).toEqual([undefined, "2"]);
        expect(addCalls()).toHaveLength(1);
        expect(addCalls()[0][3].rules.map((r) => [r.path, r.tools])).toEqual([
          ["src/generated/**", []],
          ["**/__tests__/**", ["uuid-eslint"]],
        ]);
        expect(rulesBlock("ignore rules would be added")).toBe(DRY_RUN_BLOCK);
      });

      it("reads the stored rules once and prints the same rows after the real request", async () => {
        await createProgram().parseAsync([
          "node", "test", "tools", "gh", "test-org", "test-repo",
          "--import", tmpConfigPath, "--source", "autoconfig", "-y",
        ]);

        expect(listCalls()).toHaveLength(2); // one read, two pages
        expect(addCalls().map((c) => c[4])).toEqual([true, false]);
        expect(addCalls()[1][3].rules.map((r) => r.path)).toEqual(["src/generated/**", "**/__tests__/**"]);
        expect(rulesBlock("ignore rules added")).toBe(REAL_RUN_BLOCK);
      });

      it("prints no rules from auto-configuration without --source autoconfig", async () => {
        await createProgram().parseAsync([
          "node", "test", "tools", "gh", "test-org", "test-repo",
          "--import", tmpConfigPath, "--dry-run",
        ]);

        const output = plainOutput();
        expect(output).toContain("3 already on Codacy.");
        expect(output).not.toContain("from auto-configuration");
        expect(output).not.toContain("old/**");
      });

      it("lists earlier auto-configuration rules with --source autoconfig even for a config without exclude", async () => {
        fs.writeFileSync(tmpConfigPath, JSON.stringify({ version: 1, tools: [{ toolId: "ESLint", patterns: [] }] }));

        await createProgram().parseAsync([
          "node", "test", "tools", "gh", "test-org", "test-repo",
          "--import", tmpConfigPath, "--source", "autoconfig", "-y",
        ]);

        expect(RepositoryService.addRepositoryIgnoreRules).not.toHaveBeenCalled();
        const output = plainOutput();
        expect(output).toContain("0 ignore rules would be added.");
        expect(output).toContain("3 other ignore rules from auto-configuration:");
        expect(output).toContain("  legacy/**   every tool");
      });

      it("adds nothing and still prints the rows when every rule is on Codacy", async () => {
        fs.writeFileSync(tmpConfigPath, JSON.stringify({ version: 1, exclude: ["docs/**"], tools: [] }));

        await createProgram().parseAsync([
          "node", "test", "tools", "gh", "test-org", "test-repo",
          "--import", tmpConfigPath, "-y",
        ]);

        expect(RepositoryService.addRepositoryIgnoreRules).not.toHaveBeenCalled();
        const output = plainOutput();
        expect(output).toContain("0 ignore rules would be added.");
        expect(output).toContain("0 ignore rules added.");
        expect(output.match(/1 already on Codacy\.\n {2}docs\/\*\* {3}every tool {3}added by user/g)).toHaveLength(2);
      });

      it("keeps the configuration file path when the stored rules say there is one", async () => {
        vi.mocked(RepositoryService.listRepositoryIgnoreRules).mockReset();
        vi.mocked(RepositoryService.listRepositoryIgnoreRules).mockResolvedValue({
          hasCodacyConfigurationFile: true,
          data: [stored("docs/**", [], "user")],
        });
        vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockRejectedValue(
          new ApiError(
            { method: "POST", url: "/ignore-rules" } as any,
            { url: "/ignore-rules", ok: false, status: 409, statusText: "Conflict", body: {} },
            "Conflict",
          ),
        );

        await createProgram().parseAsync([
          "node", "test", "tools", "gh", "test-org", "test-repo",
          "--import", tmpConfigPath, "-y",
        ]);

        expect(addCalls()).toHaveLength(1);
        expect(getAllOutput()).toContain("The 7 exclude patterns in");
      });

      it("stops with an error before any change when the stored rules can't be read", async () => {
        vi.mocked(RepositoryService.listRepositoryIgnoreRules).mockReset();
        vi.mocked(RepositoryService.listRepositoryIgnoreRules).mockRejectedValue(
          new ApiError(
            { method: "GET", url: "/ignore-rules" } as any,
            { url: "/ignore-rules", ok: false, status: 500, statusText: "", body: { message: "boom" } },
            "Internal Server Error",
          ),
        );
        vi.spyOn(process, "exit").mockImplementation(() => {
          throw new Error("process.exit called");
        });
        const confirm = vi.spyOn(prompt, "confirmAction");

        await expect(
          createProgram().parseAsync([
            "node", "test", "tools", "gh", "test-org", "test-repo",
            "--import", tmpConfigPath, "-y",
          ]),
        ).rejects.toThrow("process.exit called");

        expect(console.error).toHaveBeenCalledWith(expect.stringContaining("boom"));
        expect(RepositoryService.addRepositoryIgnoreRules).not.toHaveBeenCalled();
        expect(AnalysisService.configureTool).not.toHaveBeenCalled();
        expect(AnalysisService.updateRepositoryToolPatterns).not.toHaveBeenCalled();
        expect(confirm).not.toHaveBeenCalled();
        expect(getAllOutput()).not.toContain("ignore rules would be added");
      });
    });
  });
});
