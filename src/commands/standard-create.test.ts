import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Command } from "commander";
import { registerStandardCommand } from "./standard";
import { AnalysisService } from "../api/client/services/AnalysisService";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { OrganizationService } from "../api/client/services/OrganizationService";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { ToolsService } from "../api/client/services/ToolsService";
import { ApiError } from "../api/client/core/ApiError";
import { confirmAction } from "../utils/prompt";
import { consoleOutput } from "../test-support";

vi.mock("../api/client/services/AnalysisService");
vi.mock("../api/client/services/CodingStandardsService");
vi.mock("../api/client/services/OrganizationService");
vi.mock("../api/client/services/RepositoryService");
vi.mock("../api/client/services/ToolsService");
vi.mock("../utils/prompt", () => ({ confirmAction: vi.fn() }));
vi.mock("../utils/credentials", () => ({ loadCredentials: vi.fn(() => null) }));

const uuid = (n: number) => `${n}`.repeat(8) + "-1111-1111-1111-111111111111";
const BANDIT = uuid(1);
const PYLINT = uuid(2);
const LIZARD = uuid(3);
const ESLINT = uuid(4);

const catalog = [
  { uuid: PYLINT, name: "Pylint", shortName: "pylint", languages: ["Python"], enabledByDefault: false },
  { uuid: LIZARD, name: "Lizard", shortName: "lizard", languages: ["Python", "Go"], enabledByDefault: true },
  { uuid: BANDIT, name: "Bandit", shortName: "bandit", languages: ["Python"], enabledByDefault: true },
  { uuid: ESLINT, name: "ESLint", shortName: "eslint", languages: ["Javascript"], enabledByDefault: true },
];

interface FakeStandard {
  id: number;
  name: string;
  isDraft: boolean;
  isDefault: boolean;
  complianceType?: string;
  languages: string[];
  source?: number;
  /** On or off. */
  tools: Record<string, boolean>;
  repositories: string[];
}

const api = vi.mocked(CodingStandardsService, { deep: true });
const repositoryApi = vi.mocked(RepositoryService, { deep: true });

const apiError = (status: number, message: string) =>
  new ApiError(
    { method: "POST", url: "/x" } as any,
    { url: "/x", ok: false, status, statusText: "x", body: { message } } as any,
    "x",
  );

describe("standard command: creating", () => {
  /** What Codacy has stored. */
  let standards: FakeStandard[];
  let nextId: number;
  let repository: { languages: string[]; standards: Array<{ id: number; name: string }> };
  let exit: ReturnType<typeof vi.spyOn>;

  const get = (id: number): FakeStandard => {
    const found = standards.find((s) => s.id === id);
    if (!found) throw apiError(404, `Standard ${id} not found`);
    return found;
  };
  const named = (name: string) => standards.filter((s) => s.name === name);
  const add = (standard: Omit<FakeStandard, "id">): FakeStandard => {
    const added = { ...standard, id: nextId++ };
    standards.push(added);
    return added;
  };

  const run = async (...args: string[]): Promise<string> => {
    const program = new Command();
    program.option("-o, --output <format>", "output format", "table");
    registerStandardCommand(program);
    await program.parseAsync(["node", "test", "standard", "gh", "test-org", ...args]);
    return consoleOutput();
  };
  const create = (...args: string[]) => run("--create", "Strict", ...args);
  const fails = async (...args: string[]): Promise<string> => {
    await expect(run(...args)).rejects.toThrow("process.exit called");
    return vi.mocked(console.error).mock.calls.flat().join("\n");
  };
  const createFails = (...args: string[]) => fails("--create", "Strict", ...args);
  const nothingWritten = () => {
    expect(api.createCodingStandard).not.toHaveBeenCalled();
    expect(api.duplicateCodingStandard).not.toHaveBeenCalled();
    expect(api.promoteDraftCodingStandard).not.toHaveBeenCalled();
    expect(api.applyCodingStandardToRepositories).not.toHaveBeenCalled();
    expect(api.setDefaultCodingStandard).not.toHaveBeenCalled();
    expect(api.deleteCodingStandard).not.toHaveBeenCalled();
  };
  /** Only the standards from before, unchanged. */
  const nothingLeft = () => {
    expect(standards.map((s) => s.name)).toEqual(["Backend", "AI Policy"]);
    expect(get(10).repositories).toEqual(["billing"]);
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

    nextId = 20;
    repository = { languages: ["Python"], standards: [] };
    standards = [
      {
        id: 10, name: "Backend", isDraft: false, isDefault: true, languages: ["Python"],
        // Lizard is newer than this standard.
        tools: { [BANDIT]: true, [PYLINT]: false }, repositories: ["billing"],
      },
      {
        id: 11, name: "AI Policy", isDraft: false, isDefault: true, complianceType: "ai-risk",
        languages: ["Python"], tools: { [BANDIT]: true }, repositories: [],
      },
    ];

    vi.mocked(ToolsService.listTools).mockResolvedValue({ data: catalog } as any);
    vi.mocked(OrganizationService, { deep: true }).listOrganizationRepositories.mockImplementation((async (
      _p: string, _o: string, _cursor: string, _limit: number, search?: string,
    ) => ({
      data: ["api", "billing"].filter((n) => !search || n.includes(search)).map((name) => ({ name })),
    })) as any);
    repositoryApi.getRepository.mockImplementation((async (_p: string, _o: string, name: string) => {
      if (name !== "api") throw apiError(404, `Could not find repository gh/test-org/${name}`);
      return { data: { name, ...repository } };
    }) as any);
    vi.mocked(AnalysisService, { deep: true }).listRepositoryTools.mockResolvedValue({
      data: [
        { uuid: BANDIT, name: "Bandit", settings: { isEnabled: false, usesConfigurationFile: true } },
        { uuid: PYLINT, name: "Pylint", settings: { isEnabled: true, usesConfigurationFile: true } },
        // On, but for a language that isn't in the repository.
        { uuid: ESLINT, name: "ESLint", settings: { isEnabled: true, usesConfigurationFile: false } },
      ],
    } as any);

    api.listCodingStandards.mockImplementation((async () => ({
      data: standards.map((s) => ({ ...s, meta: {} })),
    })) as any);
    api.getCodingStandard.mockImplementation((async (_p: string, _o: string, id: number) => ({ data: get(id) })) as any);
    api.listCodingStandardTools.mockImplementation((async (_p: string, _o: string, id: number) => ({
      data: Object.entries(get(id).tools).map(([tool, isEnabled]) => ({ codingStandardId: id, uuid: tool, isEnabled })),
    })) as any);
    api.listCodingStandardRepositories.mockImplementation((async (_p: string, _o: string, id: number) => ({
      data: get(id).repositories.map((name) => ({ name })),
    })) as any);
    // A draft has every tool that supports its languages. The state comes from
    // the source, or from the platform for a tool that the source doesn't have.
    api.createCodingStandard.mockImplementation((async (
      _p: string, _o: string, body: { name: string; languages: string[] }, _repository?: string, source?: number,
    ) => {
      const from = source === undefined ? undefined : get(source);
      const isInUse = standards.some((s) => !s.isDraft && s.id !== source && s.name === body.name);
      if (isInUse) throw apiError(409, `The name ${body.name} is already in use for the organization.`);
      const tools = Object.fromEntries(
        catalog
          .filter((t) => t.languages.some((l) => body.languages.includes(l)))
          .map((t) => [t.uuid, from?.tools[t.uuid] ?? t.enabledByDefault]),
      );
      return {
        data: add({ ...body, isDraft: true, isDefault: from?.isDefault ?? false, source, tools, repositories: from?.repositories ?? [] }),
      };
    }) as any);
    api.duplicateCodingStandard.mockImplementation((async (_p: string, _o: string, id: number) => {
      const { name, languages, tools } = structuredClone(get(id));
      return { data: add({ name: `Copy of ${name}`, isDraft: false, isDefault: false, languages, tools, repositories: [] }) };
    }) as any);
    api.updateCodingStandardToolConfiguration.mockImplementation((async (
      _p: string, _o: string, id: number, tool: string, body: { enabled?: boolean },
    ) => {
      if (body.enabled !== undefined) get(id).tools[tool] = body.enabled;
    }) as any);
    api.promoteDraftCodingStandard.mockImplementation((async (_p: string, _o: string, id: number) => {
      const draft = get(id);
      standards = standards.filter((s) => s.id !== draft.source);
      draft.isDraft = false;
      delete draft.source;
      return { data: { successful: [], failed: [] } };
    }) as any);
    api.deleteCodingStandard.mockImplementation((async (_p: string, _o: string, id: number) => {
      get(id);
      standards = standards.filter((s) => s.id !== id);
    }) as any);
    api.applyCodingStandardToRepositories.mockImplementation((async (
      _p: string, _o: string, id: number, { link }: { link: string[] },
    ) => {
      get(id).repositories.push(...link);
      return { data: { successful: link, failed: [] } };
    }) as any);
    api.setDefaultCodingStandard.mockImplementation((async (
      _p: string, _o: string, id: number, { isDefault }: { isDefault: boolean },
    ) => {
      get(id).isDefault = isDefault;
    }) as any);
  });

  afterEach(() => {
    exit.mockRestore();
    process.exitCode = undefined;
  });

  describe("from languages", () => {
    it("shows Codacy's defaults, asks, publishes and prints the ID", async () => {
      const output = await create("--languages", "python");
      expect(output).toContain("Strict (new)");
      expect(output).toMatch(/Languages\s+1: Python/);
      expect(output).toMatch(/Tools that are on\s+2: Bandit, Lizard/);
      expect(output).toContain("It starts with Codacy's default tools and patterns for these languages.");
      expect(output).toContain("No repositories will use it until you link them.");
      expect(vi.mocked(confirmAction)).toHaveBeenCalledExactlyOnceWith("Create Strict?");
      expect(output).toContain("Strict created. ID: 20");
      expect(get(20)).toMatchObject({ name: "Strict", isDraft: false, isDefault: false, languages: ["Python"], repositories: [] });
      expect(api.applyCodingStandardToRepositories).not.toHaveBeenCalled();
      expect(api.setDefaultCodingStandard).not.toHaveBeenCalled();
    });

    it("links repositories and sets the default in the same command", async () => {
      const output = await create("--languages", "Python,Go", "--link-repos", "billing,api", "--set-default");
      expect(output).toMatch(/Link\s+2: api, billing/);
      expect(output).toMatch(/Default\s+On\./);
      expect(output).not.toContain("until you link them");
      expect(vi.mocked(confirmAction)).toHaveBeenCalledWith("Create Strict, link 2 repositories, set as default?");
      expect(get(20)).toMatchObject({ isDefault: true, repositories: ["api", "billing"] });
    });

    it("refuses an unknown language", async () => {
      expect(await createFails("--languages", "Python,Klingon", "-y")).toContain("Language not found: Klingon.");
      nothingWritten();
    });
  });

  describe("from a repository", () => {
    it("copies its languages and its own tools", async () => {
      const output = await create("--from-repository", "api", "-y");
      expect(output).toMatch(/Copy of\s+Repository api/);
      // Lizard isn't in the repository, so Codacy uses its default.
      expect(output).toMatch(/Tools that are on\s+2: Lizard, Pylint/);
      expect(output).toContain("These tools use a configuration file in api, which isn't copied: Pylint");
      expect(api.createCodingStandard).toHaveBeenCalledExactlyOnceWith(
        "gh", "test-org", { name: "Strict", languages: ["Python"] }, "api",
      );
      expect(get(20).isDraft).toBe(false);
    });

    it("refuses an unknown repository, which Codacy would replace with its defaults", async () => {
      expect(await createFails("--from-repository", "nope", "-y")).toContain("Could not find repository gh/test-org/nope");
      nothingWritten();
    });

    it("refuses one that follows coding standards, and names those it can copy", async () => {
      repository.standards = [{ id: 10, name: "Backend" }, { id: 11, name: "AI Policy" }];
      expect(await createFails("--from-repository", "api", "-y")).toContain(
        "api follows Backend, AI Policy. Codacy can't copy the settings that a repository gets from a coding standard. Use --from-standard with one of these: Backend.",
      );
      nothingWritten();
    });

    it("doesn't suggest a coding standard that can't be copied", async () => {
      repository.standards = [{ id: 11, name: "AI Policy" }];
      expect(await createFails("--from-repository", "api", "-y")).toContain("Use --languages or --from-standard.");
    });

    it.each([[[]], [["HTML"]]])("refuses one without a language that Codacy has tools for: %j", async (languages) => {
      repository.languages = languages;
      expect(await createFails("--from-repository", "api", "-y")).toContain("Codacy has no tools for the languages of api.");
      nothingWritten();
    });
  });

  describe("from a coding standard", () => {
    it("makes a copy with the new name and leaves the original alone", async () => {
      const output = await create("--from-standard", "backend", "-y");
      expect(output).toMatch(/Copy of\s+Backend \(ID 10\)/);
      expect(output).toMatch(/Tools that are on\s+1: Bandit/);
      expect(output).toContain("Strict created. ID: 21");
      expect(standards.map((s) => s.name)).toEqual(["Backend", "AI Policy", "Strict"]);
      // Lizard is newer than the original, and stays off.
      expect(get(21)).toMatchObject({
        isDraft: false, isDefault: false, repositories: [], tools: { [BANDIT]: true, [PYLINT]: false, [LIZARD]: false },
      });
      expect(get(10)).toMatchObject({ isDefault: true, repositories: ["billing"] });
    });

    it("links repositories to the new ID", async () => {
      await create("--from-standard", "10", "--link-repos", "api", "-y");
      expect(get(21).repositories).toEqual(["api"]);
    });

    it("doesn't rename when Codacy's name is the one asked for", async () => {
      expect(await run("--create", "Copy of Backend", "--from-standard", "Backend", "-y")).toContain("ID: 20");
      expect(api.createCodingStandard).not.toHaveBeenCalled();
    });

    it.each([
      ["a compliance standard", "AI Policy", "AI Policy can't be copied. An organization can only have one."],
      ["an unknown one", "Nope", 'Coding standard "Nope" not found.'],
    ])("refuses %s", async (_name, source, message) => {
      expect(await createFails("--from-standard", source, "-y")).toContain(message);
      nothingWritten();
    });

    it("refuses a draft", async () => {
      get(10).isDraft = true;
      expect(await createFails("--from-standard", "10", "-y")).toContain("is a draft");
      nothingWritten();
    });

    it.each([
      ["making the draft is refused", () => api.createCodingStandard.mockRejectedValue(apiError(403, "No permission")), "No permission."],
      ["someone else just took the name", () => api.createCodingStandard.mockRejectedValue(apiError(409, "The name Strict is already in use")), "The name Strict is already in use."],
      ["the publish is refused", () => api.promoteDraftCodingStandard.mockRejectedValue(apiError(403, "No permission")), "No permission. Nothing was changed."],
    ])("keeps the copy and names it when %s", async (_name, breakRename, reason) => {
      breakRename();
      expect(await createFails("--from-standard", "Backend", "-y")).toContain(
        `Codacy made the copy as Copy of Backend (ID 20), but didn't finish renaming it to Strict. ${reason} If the copy is still there, run 'codacy standard gh test-org 20' with --rename to finish.`,
      );
      // Its draft is gone.
      expect(standards.map((s) => s.name)).toEqual(["Backend", "AI Policy", "Copy of Backend"]);
    });

    it("says what it skipped when the rename fails", async () => {
      api.createCodingStandard.mockRejectedValue(apiError(403, "No permission"));
      expect(await createFails("--from-standard", "Backend", "--link-repos", "api", "--set-default", "-y")).toContain(
        "with --rename to finish. Not done either: link 1 repository, set as default.",
      );
      expect(api.applyCodingStandardToRepositories).not.toHaveBeenCalled();
      expect(api.setDefaultCodingStandard).not.toHaveBeenCalled();
    });

    it("deletes nothing when Codacy doesn't confirm the publish", async () => {
      api.promoteDraftCodingStandard.mockRejectedValue(apiError(504, "Timed out"));
      expect(await createFails("--from-standard", "Backend", "-y")).toContain("Run 'codacy standard gh test-org 21' to check it.");
      expect(api.deleteCodingStandard).not.toHaveBeenCalled();
    });

    it("passes on the reason when Codacy refuses the copy", async () => {
      const limit = "You've reached the limit of 30 coding standards. Consider editing an existing coding standard instead.";
      api.duplicateCodingStandard.mockRejectedValue(apiError(409, limit));
      expect(await createFails("--from-standard", "Backend", "-y")).toContain(limit);
      nothingLeft();
    });

    it("says that a copy can be left after a 5xx", async () => {
      api.duplicateCodingStandard.mockRejectedValue(apiError(500, "Failed to duplicate standard 10"));
      expect(await createFails("--from-standard", "Backend", "-y")).toContain(
        "Failed to duplicate standard 10. Codacy may have left a copy of Backend. Run 'codacy standards gh test-org' to check.",
      );
    });

    it("doesn't list a tool that no longer supports its languages", async () => {
      get(10).tools[ESLINT] = true;
      expect(await create("--from-standard", "Backend", "-y")).toMatch(/Tools that are on\s+1: Bandit/);
      expect(get(21).tools[ESLINT]).toBeUndefined();
    });
  });

  it.each(["--dry-run", "a no"])("writes nothing with %s", async (how) => {
    vi.mocked(confirmAction).mockResolvedValue(false);
    const args = how === "--dry-run" ? [how] : [];
    for (const source of [["--languages", "Python"], ["--from-repository", "api"], ["--from-standard", "Backend"]]) {
      expect(await create(...source, "--link-repos", "api", "--set-default", ...args)).toContain("nothing was changed");
    }
    nothingWritten();
  });

  it("refuses a name in use, whatever the case, and allows the name of a draft", async () => {
    expect(await fails("--create", " backend ", "--languages", "Python", "--dry-run")).toContain(
      "Another coding standard is already named Backend (ID 10).",
    );
    nothingWritten();
    get(10).isDraft = true;
    await run("--create", "Backend", "--languages", "Python", "-y");
    expect(named("Backend")).toHaveLength(2);
  });

  it("refuses an unknown repository to link before it creates anything", async () => {
    expect(await createFails("--languages", "Python", "--link-repos", "nope", "-y")).toContain("Repository not found in test-org: nope.");
    nothingWritten();
  });

  describe("when Codacy answers with an error", () => {
    it.each([
      [422, "You've reached the limit of 30 coding standards. Consider editing an existing coding standard instead."],
      [409, "The name Strict is already in use for the organization."],
      [403, "No Write permission on Organization"],
    ])("passes on the reason of a %i", async (status, message) => {
      api.createCodingStandard.mockRejectedValue(apiError(status, message));
      expect(await createFails("--languages", "Python", "-y")).toContain(message);
      expect(api.promoteDraftCodingStandard).not.toHaveBeenCalled();
    });

    it("says that a draft can be left after a 5xx", async () => {
      api.createCodingStandard.mockRejectedValue(apiError(500, "Failed to create a Standard draft"));
      expect(await createFails("--languages", "Python", "-y")).toContain(
        "Strict wasn't created, but Codacy may have left a draft of it. Run 'codacy standards gh test-org --drafts' to check.",
      );
    });

    it("deletes the draft when the publish is refused", async () => {
      api.promoteDraftCodingStandard.mockRejectedValue(apiError(403, "No permission"));
      expect(await createFails("--languages", "Python", "-y")).toContain("No permission. Nothing was changed.");
      nothingLeft();
    });

    it("deletes nothing when the publish isn't confirmed", async () => {
      api.promoteDraftCodingStandard.mockRejectedValue(new Error("fetch failed"));
      expect(await createFails("--languages", "Python", "-y")).toContain(
        "Codacy didn't confirm that it published Strict: fetch failed. Run 'codacy standard gh test-org 20' to check it.",
      );
      expect(api.deleteCodingStandard).not.toHaveBeenCalled();
    });

    it("says what it skipped when the publish isn't confirmed", async () => {
      api.promoteDraftCodingStandard.mockRejectedValue(new Error("fetch failed"));
      expect(await createFails("--languages", "Python", "--link-repos", "api", "-y")).toContain(
        "If it still says Draft, nothing was changed. Not done either: link 1 repository.",
      );
      expect(api.applyCodingStandardToRepositories).not.toHaveBeenCalled();
    });

    it("doesn't list what it skipped when Codacy refuses to create it", async () => {
      api.createCodingStandard.mockRejectedValue(apiError(403, "No permission"));
      expect(await createFails("--languages", "Python", "--link-repos", "api", "-y")).not.toContain("Not done either");
    });

    it("says that the coding standard exists when only the links fail", async () => {
      api.applyCodingStandardToRepositories.mockRejectedValue(apiError(500, "Trouble"));
      expect(await createFails("--languages", "Python", "--link-repos", "api", "-y")).toContain(
        "Strict was created with ID 20, but Codacy didn't confirm the rest (link 1 repository): Trouble",
      );
      expect(get(20).isDraft).toBe(false);
    });

    it("names the repositories that Codacy couldn't link and exits 1", async () => {
      api.applyCodingStandardToRepositories.mockResolvedValue({ data: { successful: [], failed: ["api"] } } as any);
      const output = await create("--languages", "Python", "--link-repos", "api", "-y");
      expect(output).toContain("Strict created. ID: 20");
      expect(output).toContain("Codacy couldn't update these repositories: api.");
      expect(process.exitCode).toBe(1);
    });
  });

  it.each([
    [["--create", "X"], "--create needs exactly one of"],
    [["--create", "X", "--languages", "Go", "--from-standard", "Backend"], "--create needs exactly one of"],
    [["Backend", "--create", "X", "--languages", "Go"], "--create takes the name of the new coding standard."],
    [["--create", "X", "--languages", "Go", "--enable-tools", "lizard"], "--create only works with --link-repos and --set-default."],
    [["--create", "X", "--languages", "Go", "--rename", "Y"], "--create only works with"],
    [["--create", "X", "--languages", "Go", "--unlink-repos", "api"], "--create only works with"],
    [["--create", "X", "--languages", "Go", "--tool", "lizard"], "--create only works with"],
    [["Backend", "--from-standard", "AI Policy"], "only work with --create."],
    [["--languages", "Go"], "Name a coding standard, or use --create"],
    [[], "Name a coding standard, or use --create"],
  ])("refuses %j", async (args, message) => {
    expect(await fails(...args)).toContain(message);
    expect(api.listCodingStandards).not.toHaveBeenCalled();
  });

  it("prints JSON for the plan and for the result", async () => {
    const plan = {
      standard: { name: "Strict" },
      source: { standardId: 10 },
      languages: ["Python"],
      tools: [{ uuid: BANDIT, name: "Bandit" }],
      repositories: ["api"],
      isDefault: false,
    };
    const args = ["--from-standard", "Backend", "--link-repos", "api", "--output", "json"];
    expect(JSON.parse(await create(...args, "--dry-run"))).toEqual({ ...plan, dryRun: true, applied: false });
    vi.mocked(console.log).mockClear();
    expect(JSON.parse(await create(...args, "-y"))).toEqual({ ...plan, dryRun: false, applied: true, newId: 21, failed: [] });
  });
});
