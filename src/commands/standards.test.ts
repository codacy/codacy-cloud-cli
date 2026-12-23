import { describe, it, expect, vi, beforeEach } from "vitest";
import { Command } from "commander";
import { registerStandardsCommand } from "./standards";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { consoleOutput } from "../test-support";

vi.mock("../api/client/services/CodingStandardsService");
vi.mock("../utils/credentials", () => ({ loadCredentials: vi.fn(() => null) }));
vi.spyOn(console, "log").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});

function mockStandard(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: "Backend",
    isDraft: false,
    isDefault: false,
    languages: ["Python", "Java"],
    meta: { enabledToolsCount: 6, enabledPatternsCount: 2872, linkedRepositoriesCount: 14 },
    ...overrides,
  };
}

function mockList(standards: unknown[]) {
  vi.mocked(CodingStandardsService.listCodingStandards).mockResolvedValue({
    data: standards,
  } as any);
}

async function run(...args: string[]): Promise<string> {
  const program = new Command();
  program.option("-o, --output <format>", "output format", "table");
  registerStandardsCommand(program);
  await program.parseAsync(["node", "test", "standards", "gh", "test-org", ...args]);
  return consoleOutput();
}

const rowOf = (output: string, text: string) =>
  output.split("\n").find((line) => line.includes(text))!;

describe("standards command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CODACY_API_TOKEN = "test-token";
    delete process.env.CODACY_PROJECT_TOKEN;
  });

  it("lists live standards with their counts, in one request", async () => {
    mockList([mockStandard()]);
    const output = await run();

    expect(CodingStandardsService.listCodingStandards).toHaveBeenCalledExactlyOnceWith("gh", "test-org");
    expect(output).toContain("Coding standards for test-org (gh) — Found 1");
    expect(rowOf(output, "Backend").trim().split(/\s+/)).toEqual([
      "1", "Backend", "-", "2", "6", "2,872", "14", "-",
    ]);
    expect(output).not.toContain("not listed");
  });

  it("puts default standards first and keeps the API order after them", async () => {
    mockList([
      mockStandard({ id: 5, name: "Newest" }),
      mockStandard({ id: 4, name: "Older" }),
      mockStandard({ id: 3, name: "Main", isDefault: true }),
    ]);
    const output = await run();
    expect(output.indexOf("Main")).toBeLessThan(output.indexOf("Newest"));
    expect(output.indexOf("Newest")).toBeLessThan(output.indexOf("Older"));
    expect(rowOf(output, "Main")).toContain("✓");
  });

  it("leaves drafts out, and says how many there are", async () => {
    mockList([
      mockStandard(),
      mockStandard({ id: 2, isDraft: true }),
      mockStandard({ id: 3, name: "Orphan", isDraft: true }),
    ]);
    const output = await run();

    expect(output).not.toContain("Orphan");
    // One draft shares the name, so only that one is in the row.
    expect(rowOf(output, "Backend").trim()).toMatch(/14\s+1$/);
    expect(output).toContain("2 drafts not listed. Use --drafts to list them.");
  });

  it("lists only the drafts with --drafts", async () => {
    mockList([
      mockStandard({ name: "Live one" }),
      mockStandard({ id: 3, name: "Orphan", isDraft: true }),
    ]);
    const output = await run("--drafts");

    expect(output).toContain("Draft coding standards for test-org (gh) — Found 1");
    expect(output).toContain("Orphan");
    expect(output).not.toContain("Live one");
    expect(output).not.toContain("not listed");
  });

  it("says so when there are no live standards, and still counts the drafts", async () => {
    mockList([mockStandard({ isDraft: true })]);
    const output = await run();
    expect(output).toContain("No live coding standards in test-org.");
    expect(output).toContain("1 draft not listed.");
  });

  it("says so when there are no drafts", async () => {
    mockList([mockStandard()]);
    expect(await run("--drafts")).toContain("No draft coding standards in test-org.");
  });

  it("prints JSON with the draft IDs and no other output", async () => {
    mockList([
      mockStandard({ complianceType: "ai-risk", internal: "x" }),
      mockStandard({ id: 2, isDraft: true }),
    ]);
    expect(JSON.parse(await run("--output", "json"))).toEqual([
      { ...mockStandard({ complianceType: "ai-risk" }), draftIds: [2] },
    ]);
  });

  it("prints an empty JSON array when there is nothing to list", async () => {
    mockList([]);
    expect(JSON.parse(await run("--output", "json"))).toEqual([]);
  });

  it("neutralizes control characters in names", async () => {
    mockList([mockStandard({ name: "bad\x1b[2Jname" })]);
    expect(await run()).toContain("bad^[[2Jname");
  });

  it("reports an API error and exits 1", async () => {
    vi.mocked(CodingStandardsService.listCodingStandards).mockRejectedValue(new Error("Boom") as any);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit called");
    });
    await expect(run()).rejects.toThrow("process.exit called");
    expect(exit).toHaveBeenCalledWith(1);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain("Boom");
    exit.mockRestore();
  });
});
