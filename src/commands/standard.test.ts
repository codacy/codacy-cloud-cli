import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Command } from "commander";
import { registerStandardCommand } from "./standard";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { ApiError } from "../api/client/core/ApiError";
import { ToolsService } from "../api/client/services/ToolsService";
import { consoleOutput } from "../test-support";

vi.mock("../api/client/services/CodingStandardsService");
vi.mock("../api/client/services/ToolsService");
vi.mock("../utils/credentials", () => ({ loadCredentials: vi.fn(() => null) }));
const BANDIT = "11111111-1111-1111-1111-111111111111";
const PYLINT = "22222222-2222-2222-2222-222222222222";
const UNKNOWN = "33333333-3333-3333-3333-333333333333";

const backend = {
  id: 10,
  name: "Backend",
  isDraft: false,
  isDefault: true,
  languages: ["Python", "Java"],
  meta: { enabledToolsCount: 2, enabledPatternsCount: 70, linkedRepositoriesCount: 2 },
};
const draft = { ...backend, id: 11, isDraft: true, isDefault: false };

const overview = (enabled: number, ...categories: number[]) => ({
  data: {
    counts: {
      totalEnabled: enabled,
      // Bigger than the real total: a pattern can have several languages.
      languages: [{ name: "Python", total: 999 }],
      categories: categories.map((total, i) => ({ name: `C${i}`, total })),
      severities: [],
      tags: [],
    },
  },
});

const pattern = (id: string, severityLevel = "High") => ({
  enabled: true,
  isCustom: false,
  parameters: [{ name: "max", value: "10" }],
  enabledBy: [],
  patternDefinition: {
    id,
    title: `Title of ${id}`,
    category: "Security",
    severityLevel,
    enabled: false,
    parameters: [],
    explanation: "long text",
  },
});

const api = vi.mocked(CodingStandardsService, { deep: true });

async function run(...args: string[]): Promise<string> {
  const program = new Command();
  program.option("-o, --output <format>", "output format", "table");
  registerStandardCommand(program);
  await program.parseAsync(["node", "test", "standard", "gh", "test-org", ...args]);
  return consoleOutput();
}

describe("standard command", () => {
  let exit: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.CODACY_API_TOKEN = "test-token";
    delete process.env.CODACY_PROJECT_TOKEN;
    exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit called");
    });

    api.listCodingStandards.mockResolvedValue({ data: [draft, backend] } as any);
    api.listCodingStandardTools.mockResolvedValue({
      data: [
        { codingStandardId: 10, uuid: PYLINT, isEnabled: false },
        { codingStandardId: 10, uuid: UNKNOWN, isEnabled: true },
        { codingStandardId: 10, uuid: BANDIT, isEnabled: true },
      ],
    } as any);
    api.codingStandardToolPatternsOverview.mockImplementation(
      ((_p: string, _o: string, _id: number, uuid: string) =>
        Promise.resolve(uuid === BANDIT ? overview(68, 50, 31) : overview(2, 1200))) as any,
    );
    api.listCodingStandardRepositories.mockResolvedValue({
      data: [{ repositoryId: 2, name: "billing" }, { repositoryId: 1, name: "api" }],
      pagination: { limit: 100, total: 2 },
    } as any);
    vi.mocked(ToolsService.listTools).mockResolvedValue({
      data: [
        { uuid: BANDIT, name: "Bandit", shortName: "bandit", prefix: "Bandit_" },
        { uuid: PYLINT, name: "Pylint", shortName: "pylint", prefix: "PyLint_" },
      ],
    } as any);
  });

  afterEach(() => exit.mockRestore());

  const apiError = (status: number, message: string) =>
    new ApiError(
      { method: "GET", url: "/x" } as any,
      { url: "/x", ok: false, status, statusText: "Error", body: { message } } as any,
      "Error",
    );

  describe("for an organization member who can only list standards", () => {
    beforeEach(() => {
      const forbidden = apiError(403, "No Write permission on Organization");
      api.listCodingStandardTools.mockRejectedValue(forbidden as any);
      api.listCodingStandardRepositories.mockRejectedValue(forbidden as any);
    });

    it("shows the languages, the drafts and the counts", async () => {
      const output = await run("Backend");
      expect(output).toContain("Backend (ID 10) | Default");
      expect(output).toMatch(/Languages\s+2: Java, Python/);
      expect(output).toMatch(/Repositories\s+2/);
      expect(output).toMatch(/Drafts\s+1 with the same name/);
      expect(output).toMatch(/Enabled tools\s+2/);
      expect(output).toMatch(/Enabled patterns\s+70/);
      expect(output).toContain(
        "Your account doesn't have permissions to see the names of the repositories and tools in this coding standard.",
      );
      // `--tool` needs the same permission.
      expect(output).not.toContain("--tool");
    });

    it("keeps the arrays in JSON and says what is unavailable", async () => {
      const json = JSON.parse(await run("Backend", "--output", "json"));
      expect(json.standard.meta.linkedRepositoriesCount).toBe(2);
      expect(json).toMatchObject({
        repositories: [],
        tools: [],
        unavailable: ["repositories", "tools"],
      });
    });

    it("fails with the API's message for --tool", async () => {
      await expect(run("Backend", "--tool", "bandit")).rejects.toThrow("process.exit called");
      expect(errors()).toContain("No Write permission on Organization (HTTP 403)");
    });
  });

  it("shows the tools when only the repositories are forbidden", async () => {
    api.listCodingStandardRepositories.mockRejectedValue(apiError(403, "No") as any);
    const output = await run("Backend");
    expect(output).toContain("Bandit");
    expect(output).toContain("Your account doesn't have permissions to see the names of the repositories in this");
  });

  it("still fails on any other error", async () => {
    api.listCodingStandardRepositories.mockRejectedValue(apiError(500, "Server trouble") as any);
    await expect(run("Backend")).rejects.toThrow("process.exit called");
    expect(errors()).toContain("Server trouble");
    expect(console.log).not.toHaveBeenCalled();
  });

  it("leaves `unavailable` out of JSON when everything loads", async () => {
    expect(JSON.parse(await run("Backend", "--output", "json"))).not.toHaveProperty("unavailable");
  });

  const errors = () => vi.mocked(console.error).mock.calls.flat().join("\n");

  it("shows the live standard with its languages, repositories, drafts and tools", async () => {
    const output = await run("backend");

    expect(output).toContain("Backend (ID 10) | Default");
    expect(output).toMatch(/Languages\s+2: Java, Python/);
    expect(output).toMatch(/Repositories\s+2: api, billing/);
    expect(output).toMatch(/Drafts\s+1 with the same name \(ID 11\)/);
    expect(output).toMatch(/Bandit\s+68 of 81/);
    expect(output).not.toContain("Pylint");
  });

  it("asks for pattern counts of the enabled tools only", async () => {
    await run("10");
    const uuids = api.codingStandardToolPatternsOverview.mock.calls.map((c) => c[3]);
    expect(uuids.sort()).toEqual([BANDIT, UNKNOWN]);
  });

  it("shows the UUID of a tool that isn't in the catalog", async () => {
    expect(await run("10")).toMatch(new RegExp(`${UNKNOWN}\\s+2 of 1,200`));
  });

  it("marks a draft, and doesn't list drafts of a draft", async () => {
    const output = await run("11");
    expect(output).toContain("Backend (ID 11) | Draft");
    expect(output).not.toContain("with the same name");
    expect(api.listCodingStandardTools).toHaveBeenCalledWith("gh", "test-org", 11);
  });

  it("reads every page of repositories, and cuts the list on screen only", async () => {
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        repositoryId: from + i,
        name: `repo-${String(from + i).padStart(3, "0")}`,
      }));
    api.listCodingStandardRepositories.mockImplementation(((
      _p: string, _o: string, _id: number, cursor?: string,
    ) =>
      Promise.resolve(
        cursor === undefined
          ? { data: page(0, 100), pagination: { cursor: "2" } }
          : { data: page(100, 5), pagination: {} },
      )) as any);

    const output = await run("Backend");
    expect(output).toMatch(/Repositories\s+105: repo-000, .*repo-009 and 95 more/);
    expect(output).not.toContain("repo-010");

    vi.mocked(console.log).mockClear();
    const json = JSON.parse(await run("Backend", "--output", "json"));
    expect(json.repositories).toHaveLength(105);
  });

  it("handles a standard without repositories or enabled tools", async () => {
    api.listCodingStandardRepositories.mockResolvedValue({ data: [] } as any);
    api.listCodingStandardTools.mockResolvedValue({ data: [] } as any);
    const output = await run("Backend");
    expect(output).toMatch(/Repositories\s+None/);
    expect(output).toContain("No tools are enabled in this coding standard.");
  });

  it("prints JSON", async () => {
    expect(JSON.parse(await run("Backend", "--output", "json"))).toEqual({
      standard: { ...backend, draftIds: [11] },
      repositories: ["api", "billing"],
      tools: [
        { uuid: UNKNOWN, name: UNKNOWN, enabledPatterns: 2, totalPatterns: 1200 },
        { uuid: BANDIT, name: "Bandit", enabledPatterns: 68, totalPatterns: 81 },
      ],
    });
  });

  it("stops with an error when the name isn't found", async () => {
    await expect(run("Nope")).rejects.toThrow("process.exit called");
    expect(errors()).toContain(
      `Coding standard "Nope" not found. Run 'codacy standards gh test-org'`,
    );
    expect(api.listCodingStandardTools).not.toHaveBeenCalled();
  });

  it("fails instead of showing partial counts when one tool can't be read", async () => {
    api.codingStandardToolPatternsOverview.mockRejectedValue(new Error("Boom") as any);
    await expect(run("Backend")).rejects.toThrow("process.exit called");
    expect(errors()).toContain("Boom");
    expect(consoleOutput()).toBe("");
  });

  it("neutralizes control characters in names", async () => {
    api.listCodingStandards.mockResolvedValue({
      data: [{ ...backend, name: "bad\x1b[2J" }],
    } as any);
    api.listCodingStandardRepositories.mockResolvedValue({
      data: [{ repositoryId: 1, name: "repo\x1b]0;x" }],
    } as any);
    const output = await run("10");
    expect(output).toContain("bad^[[2J");
    expect(output).toContain("repo^[]0;x");
  });

  describe("--tool", () => {
    it("lists every page of enabled patterns, most severe first", async () => {
      api.listCodingStandardPatterns.mockResolvedValueOnce({
        data: [pattern("Bandit_B2", "Info")],
        pagination: { cursor: "2" },
      } as any).mockResolvedValueOnce({
        data: [pattern("Bandit_B1", "Error")],
        pagination: {},
      } as any);

      const output = await run("Backend", "--tool", "bandit");

      expect(output).toContain("Bandit: 2 enabled patterns");
      expect(output.indexOf("Bandit_B1")).toBeLessThan(output.indexOf("Bandit_B2"));
      expect(output).toContain("max = 10");
      const calls = api.listCodingStandardPatterns.mock.calls;
      expect(calls.map((c) => c[13])).toEqual([undefined, "2"]);
      // `enabled` is the tenth argument: disabled patterns are never requested.
      expect(calls[0].slice(0, 4)).toEqual(["gh", "test-org", 10, BANDIT]);
      expect(calls[0][9]).toBe(true);
    });

    it("says so when the tool is off, and doesn't ask for its patterns", async () => {
      const output = await run("Backend", "--tool", "pylint");
      expect(output).toContain("Pylint is not enabled in this coding standard.");
      expect(api.listCodingStandardPatterns).not.toHaveBeenCalled();
    });

    it("prints JSON", async () => {
      api.listCodingStandardPatterns.mockResolvedValue({
        data: [pattern("Bandit_B1")],
      } as any);
      const json = JSON.parse(await run("Backend", "-t", "bandit", "--output", "json"));
      expect(json.standard).toEqual({ id: 10, name: "Backend" });
      expect(json.tool).toEqual({ uuid: BANDIT, name: "Bandit", isEnabled: true });
      expect(json.patterns[0].patternDefinition.id).toBe("Bandit_B1");
      expect(json.patterns[0].parameters).toEqual([{ name: "max", value: "10" }]);
      expect(json.patterns[0].patternDefinition.explanation).toBeUndefined();
    });

    it("accepts a tool UUID in any case", async () => {
      const uuid = "abcdefab-1111-1111-1111-111111111111";
      api.listCodingStandardTools.mockResolvedValue({
        data: [{ codingStandardId: 10, uuid, isEnabled: true }],
      } as any);
      api.listCodingStandardPatterns.mockResolvedValue({ data: [pattern("P1")] } as any);
      expect(await run("Backend", "--tool", uuid.toUpperCase())).toContain("1 enabled pattern");
      expect(api.listCodingStandardPatterns.mock.calls[0][3]).toBe(uuid);
    });

    it("stops with an error when no tool has the UUID", async () => {
      const uuid = "99999999-9999-9999-9999-999999999999";
      await expect(run("Backend", "--tool", uuid)).rejects.toThrow("process.exit called");
      expect(errors()).toContain(`Tool "${uuid}" not found.`);
    });

    it("neutralizes control characters in the pattern cards", async () => {
      const bad = "x\x1b[2J";
      const p = pattern(bad);
      api.listCodingStandardPatterns.mockResolvedValue({
        data: [{
          ...p,
          parameters: [{ name: bad, value: bad }],
          enabledBy: [{ id: 1, name: bad }],
          patternDefinition: {
            ...p.patternDefinition,
            title: bad, category: bad, subCategory: bad, languages: [bad], tags: [bad],
            description: bad, rationale: bad, solution: bad,
          },
        }],
      } as any);
      const output = await run("Backend", "--tool", "bandit");
      expect(output).not.toContain("\x1b");
      expect(output.split("x^[[2J").length - 1).toBe(12);
    });

    it("stops with an error when the tool isn't known", async () => {
      await expect(run("Backend", "--tool", "nope")).rejects.toThrow("process.exit called");
      expect(errors()).toContain('Tool "nope" not found.');
    });
  });
});
