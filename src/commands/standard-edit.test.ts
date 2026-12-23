import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Command } from "commander";
import { registerStandardCommand } from "./standard";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { OrganizationService } from "../api/client/services/OrganizationService";
import { ToolsService } from "../api/client/services/ToolsService";
import { ApiError } from "../api/client/core/ApiError";
import { confirmAction } from "../utils/prompt";
import { consoleOutput } from "../test-support";

vi.mock("../api/client/services/CodingStandardsService");
vi.mock("../api/client/services/OrganizationService");
vi.mock("../api/client/services/ToolsService");
vi.mock("../utils/prompt", () => ({ confirmAction: vi.fn() }));
vi.mock("../utils/credentials", () => ({ loadCredentials: vi.fn(() => null) }));

const uuid = (n: number) => `${n}`.repeat(8) + "-1111-1111-1111-111111111111";
const BANDIT = uuid(1);
const PYLINT = uuid(2);
const BRAKEMAN = uuid(3);
const LIZARD = uuid(4);
const ESLINT = uuid(5);

const catalog = [
  { uuid: BANDIT, name: "Bandit", shortName: "bandit", prefix: "Bandit_", languages: ["Python"], enabledByDefault: true },
  { uuid: PYLINT, name: "Pylint", shortName: "pylint", prefix: "PyLint_", languages: ["Python"], enabledByDefault: true },
  // Some tools have no prefix.
  { uuid: BRAKEMAN, name: "Brakeman", shortName: "brakeman", languages: ["Python"], enabledByDefault: true },
  // Newer than the standard, so only a draft has it.
  { uuid: LIZARD, name: "Lizard", shortName: "lizard", prefix: "Lizard_", languages: ["Python", "Go"], enabledByDefault: true },
  { uuid: ESLINT, name: "ESLint", shortName: "eslint", prefix: "ESLint8_", languages: ["Javascript"], enabledByDefault: true },
];

/** Newer than the standard, so only a draft has them. The switch is the platform's default. */
const newPatterns: Record<string, Record<string, FakePattern>> = {
  [BANDIT]: { Bandit_B415: { enabled: true, parameters: { max: "5" } } },
  [LIZARD]: {
    Lizard_ccn: { enabled: true, parameters: {} },
    Lizard_nloc: { enabled: false, parameters: { threshold: "50" } },
  },
};

interface FakePattern {
  enabled: boolean;
  parameters: Record<string, string>;
}
interface FakeStandard {
  id: number;
  name: string;
  isDraft: boolean;
  isDefault: boolean;
  complianceType?: string;
  languages: string[];
  source?: number;
  tools: Record<string, { on: boolean; patterns: Record<string, FakePattern> }>;
  repositories: string[];
}

const api = vi.mocked(CodingStandardsService, { deep: true });

describe("standard command: editing", () => {
  /** What Codacy has stored. */
  let standards: FakeStandard[];
  let repositoryLanguages: Record<string, string>;
  let exit: ReturnType<typeof vi.spyOn>;

  const apiError = (status: number, message: string) =>
    new ApiError(
      { method: "GET", url: "/x" } as any,
      { url: "/x", ok: false, status, statusText: "x", body: { message } } as any,
      "x",
    );
  const get = (id: number): FakeStandard => {
    const found = standards.find((s) => s.id === id);
    if (!found) throw apiError(404, `Standard ${id} not found`);
    return found;
  };
  const stored = (id: number, tool: string, pattern: string) =>
    get(id).tools[tool].patterns[pattern];

  const run = async (...args: string[]): Promise<string> => {
    const program = new Command();
    program.option("-o, --output <format>", "output format", "table");
    registerStandardCommand(program);
    await program.parseAsync(["node", "test", "standard", "gh", "test-org", "Backend", ...args]);
    return consoleOutput();
  };
  const fails = async (...args: string[]): Promise<string> => {
    await expect(run(...args)).rejects.toThrow("process.exit called");
    return vi.mocked(console.error).mock.calls.flat().join("\n");
  };
  const nothingWritten = () => {
    expect(api.createCodingStandard).not.toHaveBeenCalled();
    expect(api.updateCodingStandardToolConfiguration).not.toHaveBeenCalled();
    expect(api.promoteDraftCodingStandard).not.toHaveBeenCalled();
    expect(api.deleteCodingStandard).not.toHaveBeenCalled();
  };
  /** The live standard is as it was, and the edit left no draft. */
  const liveIsUntouched = () => {
    expect(standards.map((s) => s.id)).toEqual([10]);
    expect(get(10).tools[PYLINT].on).toBe(true);
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.CODACY_API_TOKEN = "test-token";
    delete process.env.CODACY_PROJECT_TOKEN;
    exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit called");
    });
    vi.mocked(confirmAction).mockResolvedValue(true);

    repositoryLanguages = { api: "Python", billing: "Python", web: "Javascript" };
    standards = [
      {
        id: 10,
        name: "Backend",
        isDraft: false,
        isDefault: true,
        languages: ["Python"],
        tools: {
          [BANDIT]: {
            on: true,
            patterns: {
              Bandit_B101: { enabled: false, parameters: {} },
              Bandit_B102: { enabled: true, parameters: { max: "10", min: "1" } },
            },
          },
          [PYLINT]: { on: true, patterns: { PyLint_E1: { enabled: true, parameters: {} } } },
          [BRAKEMAN]: { on: false, patterns: { DivideByZero: { enabled: false, parameters: {} } } },
        },
        repositories: ["billing", "api"],
      },
    ];

    vi.mocked(ToolsService.listTools).mockResolvedValue({ data: catalog } as any);
    vi.mocked(ToolsService.getPattern).mockImplementation((async (tool: string, id: string) => {
      const pattern = newPatterns[tool]?.[id];
      if (!pattern) throw apiError(404, `Failed to fetch pattern ${id}`);
      const parameters = Object.entries(pattern.parameters).map(([name, value]) => ({ name, default: value }));
      return { data: { id, enabled: pattern.enabled, parameters } };
    }) as any);
    vi.mocked(OrganizationService, { deep: true }).listOrganizationRepositories.mockImplementation((async (
      _p: string, _o: string, _cursor: string, _limit: number, _search: string, _filter: string, languages: string,
    ) => ({
      data: Object.keys(repositoryLanguages)
        .filter((name) => languages.split(",").includes(repositoryLanguages[name]))
        .map((name) => ({ name })),
    })) as any);

    api.listCodingStandards.mockImplementation((async () => ({
      data: standards.map((s) => ({ ...s, meta: {} })),
    })) as any);
    api.getCodingStandard.mockImplementation((async (_p: string, _o: string, id: number) => ({
      data: get(id),
    })) as any);
    api.listCodingStandardTools.mockImplementation((async (_p: string, _o: string, id: number) => ({
      data: Object.entries(get(id).tools).map(([tool, { on }]) => ({
        codingStandardId: id,
        uuid: tool,
        isEnabled: on,
      })),
    })) as any);
    api.listCodingStandardRepositories.mockImplementation((async (_p: string, _o: string, id: number) => ({
      data: get(id).repositories.map((name, i) => ({ repositoryId: i, name })),
    })) as any);
    // The search is the ninth argument.
    api.listCodingStandardPatterns.mockImplementation((async (
      _p: string, _o: string, id: number, tool: string, ...filters: string[]
    ) => ({
      data: Object.entries(get(id).tools[tool].patterns)
        .filter(([patternId]) => patternId.includes(filters[4]))
        .map(([patternId, { enabled, parameters }]) => ({
          enabled,
          parameters: Object.entries(parameters).map(([name, value]) => ({ name, value })),
          patternDefinition: {
            id: patternId,
            parameters: Object.keys(parameters).map((name) => ({ name, default: "0" })),
          },
        })),
    })) as any);
    // A draft gets the platform's current tools and patterns, and loses tools and
    // repositories without one of its languages. A new pattern is off in a tool
    // that the standard has, and in its default state in a new tool.
    api.createCodingStandard.mockImplementation((async (
      _p: string, _o: string, body: { name: string; languages: string[] }, _repository: string, source: number,
    ) => {
      const draft = structuredClone(get(source));
      Object.assign(draft, body, { id: 20, isDraft: true, source });
      for (const uuid of Object.keys(draft.tools)) {
        const tool = catalog.find((t) => t.uuid === uuid);
        if (!tool?.languages.some((l) => body.languages.includes(l))) delete draft.tools[uuid];
      }
      for (const tool of catalog) {
        if (tool.languages.some((l) => body.languages.includes(l))) {
          const isNew = !draft.tools[tool.uuid];
          const entry = (draft.tools[tool.uuid] ??= { on: tool.enabledByDefault, patterns: {} });
          for (const [id, pattern] of Object.entries(newPatterns[tool.uuid] ?? {})) {
            entry.patterns[id] ??= { ...structuredClone(pattern), enabled: isNew && pattern.enabled };
          }
        }
      }
      draft.repositories = draft.repositories.filter((r) => body.languages.includes(repositoryLanguages[r]));
      standards.push(draft);
      return { data: draft };
    }) as any);
    // Unknown tools, patterns and parameters are ignored without an error.
    api.updateCodingStandardToolConfiguration.mockImplementation((async (
      _p: string, _o: string, id: number, tool: string,
      body: { enabled?: boolean; patterns: Array<{ id: string; enabled?: boolean; parameters?: Array<{ name: string; value: string }> }> },
    ) => {
      const draft = get(id);
      if (!draft.isDraft) throw apiError(409, "Cannot update non-draft standard");
      if (draft.complianceType && (body.enabled !== undefined || body.patterns.some((p) => p.enabled !== undefined))) {
        throw apiError(500, "Failed to update standard");
      }
      const entry = draft.tools[tool];
      if (!entry) return;
      if (body.enabled !== undefined) entry.on = body.enabled;
      for (const { id: patternId, enabled, parameters = [] } of body.patterns) {
        const pattern = entry.patterns[patternId];
        if (!pattern) continue;
        if (enabled !== undefined) pattern.enabled = enabled;
        for (const { name, value } of parameters) {
          if (name in pattern.parameters) pattern.parameters[name] = value;
        }
      }
    }) as any);
    api.promoteDraftCodingStandard.mockImplementation((async (_p: string, _o: string, id: number) => {
      const draft = get(id);
      standards = standards.filter((s) => s.id === id || (s.id !== draft.source && s.source !== draft.source));
      draft.isDraft = false;
      delete draft.source;
      return { data: { successful: [], failed: [] } };
    }) as any);
    api.deleteCodingStandard.mockImplementation((async (_p: string, _o: string, id: number) => {
      standards = standards.filter((s) => s.id !== id);
    }) as any);
  });

  afterEach(() => exit.mockRestore());

  it("changes tools and patterns in one publish and prints the new ID", async () => {
    const output = await run("--disable-tools", "pylint", "--enable-patterns", "Bandit_B101", "--disable-patterns", "Bandit_B102");

    expect(output).toMatch(/Turn off tools\s+1: Pylint/);
    expect(output).toMatch(/Turn on patterns\s+1: Bandit_B101/);
    expect(output).toMatch(/Turn off patterns\s+1: Bandit_B102/);
    expect(output).toMatch(/Applies to\s+2 repositories/);
    expect(vi.mocked(confirmAction)).toHaveBeenCalledExactlyOnceWith(
      "Update Backend: turn off 1 tool, turn on 1 pattern, turn off 1 pattern?",
    );
    expect(output).toContain("Backend updated. New ID: 20 (was 10)");

    expect(standards.map((s) => s.id)).toEqual([20]);
    expect(get(20)).toMatchObject({ isDraft: false, isDefault: true, name: "Backend", languages: ["Python"] });
    expect(get(20).repositories).toEqual(["billing", "api"]);
    expect(get(20).tools[PYLINT].on).toBe(false);
    expect(stored(20, BANDIT, "Bandit_B101").enabled).toBe(true);
    expect(stored(20, BANDIT, "Bandit_B102").enabled).toBe(false);
    expect(api.deleteCodingStandard).not.toHaveBeenCalled();
  });

  it("keeps off the tools that a draft would turn on, and says so first", async () => {
    const output = await run("--disable-tools", "pylint", "-y");
    expect(output).toContain("New tools that stay off: Lizard");
    expect(get(20).tools[LIZARD].on).toBe(false);
    expect(get(20).tools[BANDIT].on).toBe(true);
  });

  it("turns on a tool that the coding standard doesn't have yet", async () => {
    const output = await run("--enable-tools", "lizard", "-y");
    expect(output).not.toContain("New tools that stay off");
    expect(get(20).tools[LIZARD].on).toBe(true);
  });

  it("changes a parameter, keeps the others and leaves the switch alone", async () => {
    const output = await run("--enable-patterns", "Bandit_B102", "--parameter", "max=80", "-y");
    expect(output).toMatch(/Set parameters\s+1: Bandit_B102 max=80/);
    expect(output).toContain("Already on: Bandit_B102");
    expect(stored(20, BANDIT, "Bandit_B102")).toEqual({ enabled: true, parameters: { max: "80", min: "1" } });
  });

  it("changes patterns of a tool that the same command turns on, also without a prefix", async () => {
    await run("--enable-tools", "brakeman", "--enable-patterns", "DivideByZero", "-y");
    expect(get(20).tools[BRAKEMAN].on).toBe(true);
    expect(stored(20, BRAKEMAN, "DivideByZero").enabled).toBe(true);
  });

  describe("patterns that are newer than the coding standard", () => {
    it("turns one on in a tool that the coding standard has", async () => {
      const output = await run("--enable-patterns", "Bandit_B415", "-p", "max=9", "-y");
      expect(output).toMatch(/Turn on patterns\s+1: Bandit_B415/);
      expect(stored(20, BANDIT, "Bandit_B415")).toEqual({ enabled: true, parameters: { max: "9" } });
    });

    it("leaves the others off", async () => {
      expect(await run("--disable-patterns", "Bandit_B415")).toContain("Already off: Bandit_B415");
      nothingWritten();
      await run("--disable-tools", "pylint", "-y");
      expect(stored(20, BANDIT, "Bandit_B415").enabled).toBe(false);
    });

    it("changes patterns of a new tool that the same command turns on", async () => {
      const output = await run(
        "--enable-tools", "lizard", "--enable-patterns", "Lizard_nloc", "-p", "threshold=80", "--disable-patterns", "Lizard_ccn", "-y",
      );
      expect(output).toMatch(/Turn on tools\s+1: Lizard/);
      expect(get(20).tools[LIZARD]).toEqual({
        on: true,
        patterns: {
          Lizard_ccn: { enabled: false, parameters: {} },
          Lizard_nloc: { enabled: true, parameters: { threshold: "80" } },
        },
      });
    });

    it.each(["Lizard_nloc", "Lizard_ccn"])("needs the new tool on for %s", async (pattern) => {
      expect(await fails("--enable-patterns", pattern, "-y")).toContain(
        "The patterns of Lizard can't be changed while the tool is off. To change them, turn on the tool with --enable-tools.",
      );
      nothingWritten();
    });

    it("doesn't call a pattern unknown when the lookup fails", async () => {
      vi.mocked(ToolsService.getPattern).mockRejectedValue(apiError(500, "Trouble"));
      const message = await fails("--enable-patterns", "Bandit_B415", "-y");
      expect(message).toContain("Trouble");
      expect(message).not.toContain("not found");
      nothingWritten();
    });
  });

  it("writes nothing in a dry run", async () => {
    const output = await run("--disable-tools", "pylint", "--dry-run");
    expect(output).toContain("Dry run — nothing was changed.");
    expect(vi.mocked(confirmAction)).not.toHaveBeenCalled();
    nothingWritten();
  });

  it("writes nothing after a no", async () => {
    vi.mocked(confirmAction).mockResolvedValue(false);
    expect(await run("--disable-tools", "pylint")).toContain("Aborted — nothing was changed.");
    nothingWritten();
  });

  it("makes no draft when everything is in place", async () => {
    const output = await run("--enable-tools", "bandit", "--disable-tools", "brakeman,lizard", "--enable-patterns", "Bandit_B102", "-p", "max=10");
    expect(output).toContain("Already on: Bandit, Bandit_B102");
    expect(output).toContain("Already off: Brakeman, Lizard");
    expect(output).toContain("Already set: Bandit_B102 max=10");
    expect(output).toContain("Nothing to change.");
    nothingWritten();
  });

  describe("what Codacy would ignore or drop without an error", () => {
    it.each([
      ["patterns", ["--enable-patterns", "Bandit_B101,Bandit_B1,bandit_b101"], "Patterns not found in Backend: Bandit_B1, bandit_b101. Pattern IDs are case-sensitive, and the tool has to support a language of the coding standard. Run 'codacy standard --help' to see how to find them."],
      ["tools", ["--enable-tools", "nope"], 'Tool "nope" not found.'],
      ["tool UUIDs", ["--disable-tools", uuid(9)], `Tool not found: ${uuid(9)}.`],
      ["parameters", ["--enable-patterns", "Bandit_B102", "-p", "maximum=8"], "Bandit_B102 has no parameter named maximum. Its parameters are: max, min."],
      ["parameters of a pattern without any", ["--enable-patterns", "Bandit_B101", "-p", "max=8"], "Bandit_B101 has no parameter named max. It has no parameters."],
      ["tools in another language", ["--enable-tools", "eslint"], "ESLint doesn't support any language of Backend."],
      ["patterns of a tool that is off", ["--enable-patterns", "DivideByZero"], "The patterns of Brakeman can't be changed while the tool is off."],
      ["patterns of a tool that this command turns off", ["--disable-tools", "bandit", "--enable-patterns", "Bandit_B101"], "The patterns of Bandit can't be changed while the tool is off."],
    ])("refuses %s, also in a dry run", async (_name, args, message) => {
      expect(await fails(...args, "--dry-run")).toContain(message);
      nothingWritten();
    });

    it("lists the repositories that Codacy unlinks", async () => {
      get(10).repositories.push("web");
      const output = await run("--disable-tools", "pylint", "-y");
      expect(output).toMatch(/Unlink\s+1: web/);
      expect(output).toMatch(/Applies to\s+2 repositories/);
      expect(get(20).repositories).toEqual(["billing", "api"]);
    });

    it("stops before publishing if more repositories would be unlinked", async () => {
      const create = api.createCodingStandard.getMockImplementation()!;
      api.createCodingStandard.mockImplementation((async (...args: Parameters<typeof create>) => {
        const response = await create(...args);
        get(20).repositories = ["api"];
        return response;
      }) as any);
      expect(await fails("--disable-tools", "pylint", "-y")).toContain(
        "The update would also change which repositories use Backend: billing. Nothing was changed.",
      );
      expect(api.promoteDraftCodingStandard).not.toHaveBeenCalled();
      liveIsUntouched();
    });

    it("stops before publishing if the draft doesn't have the changes", async () => {
      api.updateCodingStandardToolConfiguration.mockResolvedValue(undefined as any);
      expect(await fails("--disable-tools", "pylint", "--enable-patterns", "Bandit_B101", "-y")).toContain(
        "Codacy didn't save the changes to Pylint, Lizard, Bandit_B101. Nothing was changed.",
      );
      expect(api.promoteDraftCodingStandard).not.toHaveBeenCalled();
      liveIsUntouched();
    });

    it("stops before publishing if a new tool didn't stay off", async () => {
      const update = api.updateCodingStandardToolConfiguration.getMockImplementation()!;
      api.updateCodingStandardToolConfiguration.mockImplementation((async (...args: Parameters<typeof update>) => {
        if (args[3] !== LIZARD) await update(...args);
      }) as any);
      expect(await fails("--disable-tools", "pylint", "-y")).toContain(
        "Codacy didn't save the changes to Lizard. Nothing was changed.",
      );
      expect(api.promoteDraftCodingStandard).not.toHaveBeenCalled();
      liveIsUntouched();
    });
  });

  describe("someone else changes the coding standard during the edit", () => {
    /** Runs after the draft is made and before it is published. */
    const meanwhile = (change: () => void) => {
      const update = api.updateCodingStandardToolConfiguration.getMockImplementation()!;
      api.updateCodingStandardToolConfiguration.mockImplementationOnce((async (...args: Parameters<typeof update>) => {
        change();
        return update(...args);
      }) as any);
    };

    it.each([
      ["linked", ["billing", "api", "new"], "The update would also change which repositories use Backend: new. Nothing was changed."],
      ["unlinked", ["api"], "The update would also change which repositories use Backend: billing. Nothing was changed."],
    ])("stops before publishing if a repository was %s", async (_name, repositories, message) => {
      meanwhile(() => { get(10).repositories = repositories; });
      expect(await fails("--disable-tools", "pylint", "-y")).toContain(message);
      expect(api.promoteDraftCodingStandard).not.toHaveBeenCalled();
      expect(get(10).repositories).toEqual(repositories);
      liveIsUntouched();
    });

    it("says that the changes weren't saved if another draft was published first", async () => {
      meanwhile(() => { standards = [{ ...structuredClone(get(10)), id: 30 }]; });
      const message = await fails("--disable-tools", "pylint", "-y");
      expect(message).toContain(
        "Nothing was changed. Someone else deleted the draft, or published another one of the same coding standard. Run the command again.",
      );
      expect(message).not.toContain("couldn't be deleted");
      expect(standards.map((s) => s.id)).toEqual([30]);
    });
  });

  describe("the name", () => {
    it("changes it and leaves the rest alone", async () => {
      const output = await run("--rename", " Services ");
      expect(output).toMatch(/Rename to\s+Services/);
      expect(vi.mocked(confirmAction)).toHaveBeenCalledExactlyOnceWith("Update Backend: rename to Services?");
      expect(output).toContain("Services updated. New ID: 20 (was 10)");
      expect(get(20)).toMatchObject({ name: "Services", languages: ["Python"], isDefault: true, repositories: ["billing", "api"] });
      expect(get(20).tools[LIZARD].on).toBe(false);
    });

    it("can change only its capitals", async () => {
      await run("--rename", "BACKEND", "-y");
      expect(get(20).name).toBe("BACKEND");
    });

    it("refuses the name of another live coding standard, also in a dry run", async () => {
      standards.push({ ...structuredClone(get(10)), id: 11, name: "Services" });
      expect(await fails("--rename", "services", "--dry-run")).toContain(
        "Another coding standard is already named Services (ID 11).",
      );
      nothingWritten();
    });

    it("changes nothing when it is already the name", async () => {
      const output = await run("--rename", "Backend", "-y");
      expect(output).toContain("Already named Backend");
      expect(output).toContain("Nothing to change.");
      nothingWritten();
    });

    it("can change in a compliance standard", async () => {
      get(10).complianceType = "ai-risk";
      await run("--rename", "AI rules", "-y");
      expect(get(20).name).toBe("AI rules");
    });

    it.each([["blank", " "], ["too long", "x".repeat(129)]])("refuses a %s one", async (_name, value) => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      await expect(run("--rename", value)).rejects.toThrow("process.exit called");
      nothingWritten();
    });
  });

  describe("the languages", () => {
    it("adds one, with its default tools and without the other new ones", async () => {
      get(10).languages = ["Python", "HTML"];
      const output = await run("--languages", "python,HTML,javascript", "-y");
      expect(output).toMatch(/Add languages\s+1: Javascript/);
      expect(output).toMatch(/Add tools\s+1: ESLint/);
      expect(output).toContain("New tools that stay off: Lizard");
      expect(output).not.toContain("Remove");
      expect(get(20).languages).toEqual(["Python", "HTML", "Javascript"]);
      expect(get(20).tools[ESLINT].on).toBe(true);
      expect(get(20).tools[LIZARD].on).toBe(false);
      expect(get(20).tools[BRAKEMAN].on).toBe(false);
    });

    it("lists the tools and repositories that go with a removed one", async () => {
      get(10).repositories.push("web");
      const output = await run("--languages", "Javascript");
      expect(output).toMatch(/Remove languages\s+1: Python/);
      expect(output).toMatch(/Remove tools\s+2: Bandit, Pylint/);
      expect(output).toMatch(/Unlink\s+2: api, billing/);
      expect(output).toContain("Their settings are lost.");
      expect(vi.mocked(confirmAction)).toHaveBeenCalledExactlyOnceWith(
        "Update Backend: add 1 language, remove 1 language?",
      );
      expect(Object.keys(get(20).tools)).toEqual([ESLINT]);
      expect(get(20).repositories).toEqual(["web"]);
    });

    it("keeps a default tool of the new language off when the command says so", async () => {
      await run("--languages", "Python,Javascript", "--disable-tools", "eslint", "-y");
      expect(get(20).tools[ESLINT].on).toBe(false);
    });

    it("changes patterns of a tool that the new language turns on", async () => {
      await run("--languages", "Python,Go", "--enable-patterns", "Lizard_nloc", "-y");
      expect(get(20).tools[LIZARD].on).toBe(true);
      expect(stored(20, LIZARD, "Lizard_nloc").enabled).toBe(true);
    });

    it("stops before publishing if a default tool isn't on", async () => {
      const create = api.createCodingStandard.getMockImplementation()!;
      api.createCodingStandard.mockImplementation((async (...args: Parameters<typeof create>) => {
        const response = await create(...args);
        get(20).tools[ESLINT].on = false;
        return response;
      }) as any);
      expect(await fails("--languages", "Python,Javascript", "-y")).toContain(
        "Codacy didn't save the changes to ESLint. Nothing was changed.",
      );
      liveIsUntouched();
    });

    it("changes nothing when they are already in place, in any order", async () => {
      get(10).languages = ["Python", "Go"];
      const output = await run("--languages", "go,python", "-y");
      expect(output).toContain("Already covers: Go, Python");
      nothingWritten();
    });

    it.each([
      ["an unknown one", ["--languages", "Python,Pyton"], "Language not found: Pyton. Codacy has tools for: Go, Javascript, Python."],
      ["a tool that they don't support", ["--languages", "Javascript", "--enable-tools", "pylint"], "Pylint doesn't support any language of Backend."],
      ["a pattern of a tool that they remove", ["--languages", "Javascript", "--enable-patterns", "Bandit_B101"], "Pattern not found in Backend: Bandit_B101."],
    ])("refuses %s, also in a dry run", async (_name, args, message) => {
      expect(await fails(...args, "--dry-run")).toContain(message);
      nothingWritten();
    });

    it("can't change in a compliance standard", async () => {
      get(10).complianceType = "ai-risk";
      expect(await fails("--languages", "Go", "-y")).toContain(
        "The languages of Backend can't be changed. Codacy applies it to all languages.",
      );
      nothingWritten();
    });

    it("reports both changes in JSON", async () => {
      const json = JSON.parse(await run("--languages", "Javascript", "--rename", "Web", "--dry-run", "--output", "json"));
      expect(json).toMatchObject({
        standard: { id: 10, name: "Backend" },
        applied: false,
        changes: { name: "Web", languages: { add: ["Javascript"], remove: ["Python"] }, tools: [], patterns: [] },
        addedTools: [{ uuid: ESLINT, name: "ESLint" }],
        removedTools: [{ uuid: BANDIT, name: "Bandit" }, { uuid: PYLINT, name: "Pylint" }],
        unlinkedRepositories: ["api", "billing"],
      });
      nothingWritten();
    });
  });

  describe("other drafts", () => {
    beforeEach(() => {
      standards.push({ ...structuredClone(get(10)), id: 11, isDraft: true, source: 10 });
    });

    const warning = "Backend has 1 open draft (ID 11). This update will delete it.";

    it("warns before the question, and continues after a yes", async () => {
      vi.mocked(confirmAction).mockImplementation(async () => {
        expect(consoleOutput()).toContain(warning);
        return true;
      });
      await run("--disable-tools", "pylint");
      expect(vi.mocked(confirmAction)).toHaveBeenCalledOnce();
      expect(standards.map((s) => s.id)).toEqual([20]);
    });

    it("keeps the draft after a no", async () => {
      vi.mocked(confirmAction).mockResolvedValue(false);
      await run("--disable-tools", "pylint");
      expect(standards.map((s) => s.id)).toEqual([10, 11]);
      nothingWritten();
    });

    it("warns in a dry run and with -y too", async () => {
      expect(await run("--disable-tools", "pylint", "--dry-run")).toContain(warning);
      nothingWritten();
      expect(await run("--disable-tools", "pylint", "-y")).toContain(warning);
    });

    it("doesn't matter when there is nothing to change", async () => {
      const output = await run("--enable-tools", "bandit");
      expect(output).toContain("Nothing to change.");
      expect(output).not.toContain(warning);
    });
  });

  describe("a compliance standard", () => {
    beforeEach(() => {
      get(10).complianceType = "ai-risk";
    });

    it.each([
      [["--disable-tools", "bandit"]],
      [["--disable-patterns", "Bandit_B102"]],
      [["--enable-patterns", "Bandit_B101"]],
    ])("refuses %s", async (args) => {
      expect(await fails(...args, "-y")).toContain(
        "Codacy decides which tools and patterns are on in Backend. Only the parameters of its patterns can be changed.",
      );
      nothingWritten();
    });

    it("lets a parameter change, without sending any switch", async () => {
      const output = await run("--enable-patterns", "Bandit_B102", "-p", "max=80", "-y");
      expect(output).toContain("An update can also turn on its newest patterns.");
      expect(stored(20, BANDIT, "Bandit_B102").parameters.max).toBe("80");
    });
  });

  describe("errors from Codacy", () => {
    it("tells members that they need Write before anything else", async () => {
      api.listCodingStandardTools.mockRejectedValue(apiError(403, "No Write permission on Organization"));
      expect(await fails("--disable-tools", "nope", "-y")).toContain("No Write permission on Organization");
      nothingWritten();
    });

    it("leaves nothing behind when the draft can't be made", async () => {
      api.createCodingStandard.mockRejectedValue(apiError(422, "Sign in again"));
      expect(await fails("--disable-tools", "pylint", "-y")).toContain("Sign in again");
      expect(api.deleteCodingStandard).not.toHaveBeenCalled();
      liveIsUntouched();
    });

    it.each([["a 5xx", () => apiError(504, "Timed out")], ["a network error", () => new Error("fetch failed")]])(
      "says that a draft can be left after %s on create",
      async (_name, error) => {
        api.createCodingStandard.mockRejectedValue(error());
        const message = await fails("--disable-tools", "pylint", "-y");
        expect(message).toContain("Backend wasn't changed, but Codacy may have left a draft of it.");
        expect(message).toContain("Run 'codacy standards gh test-org --drafts' to check.");
        liveIsUntouched();
      },
    );

    it("deletes its draft when a change fails", async () => {
      api.updateCodingStandardToolConfiguration.mockRejectedValue(apiError(500, "Failed to update standard."));
      expect(await fails("--disable-tools", "pylint", "-y")).toContain(
        "Error: Failed to update standard. Nothing was changed.",
      );
      liveIsUntouched();
    });

    it("names the draft that it couldn't delete", async () => {
      api.updateCodingStandardToolConfiguration.mockRejectedValue(apiError(500, "Trouble"));
      api.deleteCodingStandard.mockRejectedValue(apiError(500, "Trouble"));
      expect(await fails("--disable-tools", "pylint", "-y")).toContain(
        "Nothing was changed, but the draft with ID 20 couldn't be deleted. Run 'codacy standard gh test-org 20 --delete' to delete it.",
      );
    });

    it("deletes its draft when Codacy refuses to publish it", async () => {
      api.promoteDraftCodingStandard.mockRejectedValue(apiError(403, "No"));
      expect(await fails("--disable-tools", "pylint", "-y")).toContain("No. Nothing was changed.");
      liveIsUntouched();
    });

    it.each([
      ["a 5xx", () => apiError(504, "Timed out")],
      ["a network error", () => new Error("fetch failed")],
      ["a 4xx", () => apiError(409, "Not a draft")],
    ])("succeeds after %s on publish if the draft is live now", async (_name, error) => {
      const promote = api.promoteDraftCodingStandard.getMockImplementation()!;
      api.promoteDraftCodingStandard.mockImplementation((async (...args: Parameters<typeof promote>) => {
        await promote(...args);
        throw error();
      }) as any);
      expect(await run("--disable-tools", "pylint", "-y")).toContain("Backend updated. New ID: 20 (was 10)");
      expect(api.deleteCodingStandard).not.toHaveBeenCalled();
    });

    it("never deletes a draft that someone else published after a failed change", async () => {
      api.updateCodingStandardToolConfiguration.mockImplementation((async () => {
        await api.promoteDraftCodingStandard("gh", "test-org", 20);
        throw apiError(409, "Cannot update non-draft standard");
      }) as any);
      expect(await fails("--disable-tools", "pylint", "-y")).toContain(
        "Cannot update non-draft standard. The coding standard was published with ID 20.",
      );
      expect(api.deleteCodingStandard).not.toHaveBeenCalled();
    });

    it("passes on the reason when someone else just took the new name", async () => {
      api.createCodingStandard.mockRejectedValue(apiError(409, "The name Services is already in use"));
      const message = await fails("--rename", "Services", "-y");
      expect(message).toContain("The name Services is already in use");
      expect(message).not.toContain("updated Backend");
      liveIsUntouched();
    });

    it("explains a name in use when the edit keeps the name", async () => {
      api.createCodingStandard.mockRejectedValue(apiError(409, "The name Backend is already in use"));
      expect(await fails("--disable-tools", "pylint", "-y")).toContain(
        "Nothing was changed. Someone else just updated Backend, or another coding standard has the same name. Run 'codacy standards gh test-org' to check.",
      );
      liveIsUntouched();
    });

    it.each([["a 5xx", () => apiError(504, "Timed out")], ["a network error", () => new Error("fetch failed")]])(
      "deletes nothing after %s on publish, because it can still have worked",
      async (_name, error) => {
        api.promoteDraftCodingStandard.mockRejectedValue(error());
        const message = await fails("--disable-tools", "pylint", "-y");
        expect(message).toContain("Codacy didn't confirm that it published Backend");
        expect(message).toContain("codacy standard gh test-org 20");
        expect(api.deleteCodingStandard).not.toHaveBeenCalled();
      },
    );
  });

  it("prints one JSON document with the changes and the new ID", async () => {
    get(10).repositories.push("web");
    const json = JSON.parse(await run("--disable-tools", "pylint", "--enable-patterns", "Bandit_B102", "-p", "max=80", "-y", "--output", "json"));
    expect(json).toEqual({
      standard: { id: 10, name: "Backend" },
      dryRun: false,
      applied: true,
      changes: {
        tools: [{ uuid: PYLINT, name: "Pylint", enabled: false }],
        patterns: [{ id: "Bandit_B102", toolUuid: BANDIT, tool: "Bandit", parameters: [{ name: "max", value: "80" }] }],
      },
      unchanged: {
        tools: [],
        patterns: [{ id: "Bandit_B102", toolUuid: BANDIT, tool: "Bandit", enabled: true }],
      },
      repositories: ["api", "billing"],
      unlinkedRepositories: ["web"],
      keptOff: [{ uuid: LIZARD, name: "Lizard" }],
      addedTools: [],
      removedTools: [],
      draftIds: [],
      newId: 20,
    });
  });

  it.each([
    [["--enable-tools", "bandit", "--disable-tools", "Bandit"], "--enable-tools and --disable-tools both name Bandit."],
    [["--enable-patterns", "Bandit_B101", "--disable-patterns", "Bandit_B101"], "--enable-patterns and --disable-patterns both name Bandit_B101."],
    [["--parameter", "max=1"], "--parameter needs --enable-patterns with one pattern."],
    [["--enable-patterns", "Bandit_B101,Bandit_B102", "-p", "max=1"], "--parameter needs --enable-patterns with one pattern."],
    [["--enable-patterns", "Bandit_B102", "-p", "max=1", "-p", "max=2"], "--parameter sets max more than once."],
    [["--disable-tools", "pylint", "--link-repos", "api"], "Change repositories and the default setting in one command"],
    [["--disable-tools", "pylint", "--tool", "bandit"], "It can't be combined with a change."],
  ])("refuses %s", async (args, message) => {
    expect(await fails(...args)).toContain(message);
    nothingWritten();
  });
});
