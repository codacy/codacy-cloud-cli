import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Command } from "commander";
import { registerStandardCommand } from "./standard";
import { CodingStandardsService } from "../api/client/services/CodingStandardsService";
import { ApiError } from "../api/client/core/ApiError";
import { confirmAction } from "../utils/prompt";
import { consoleOutput } from "../test-support";

vi.mock("../api/client/services/CodingStandardsService");
vi.mock("../utils/prompt", () => ({ confirmAction: vi.fn() }));
vi.mock("../utils/credentials", () => ({ loadCredentials: vi.fn(() => null) }));

const standard = (id: number, name: string, extra: object = {}) => ({
  id, name, isDraft: false, isDefault: false, languages: ["Python"], meta: {}, ...extra,
});
const api = vi.mocked(CodingStandardsService, { deep: true });
const apiError = (status: number, message: string) =>
  new ApiError(
    { method: "DELETE", url: "/x" } as any,
    { url: "/x", ok: false, status, statusText: "x", body: { message } } as any,
    "x",
  );

describe("standard command: deleting", () => {
  let exit: ReturnType<typeof vi.spyOn>;

  const run = async (...args: string[]): Promise<string> => {
    const program = new Command();
    program.option("-o, --output <format>", "output format", "table");
    registerStandardCommand(program);
    await program.parseAsync(["node", "test", "standard", "gh", "test-org", ...args]);
    return consoleOutput();
  };
  const fails = async (...args: string[]): Promise<string> => {
    await expect(run(...args)).rejects.toThrow("process.exit called");
    return vi.mocked(console.error).mock.calls.flat().join("\n");
  };
  const deleted = () => api.deleteCodingStandard.mock.calls.map((call) => call[2]);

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
    api.listCodingStandards.mockResolvedValue({
      data: [
        standard(10, "Backend", { isDefault: true }),
        standard(11, "Backend", { isDraft: true }),
        standard(12, "backend", { isDraft: true }),
        standard(13, "Unused"),
        standard(14, "Old draft", { isDraft: true }),
        standard(15, "Twin"),
        standard(16, "Twin"),
      ],
    } as any);
    api.listCodingStandardRepositories.mockImplementation((async (_p: string, _o: string, id: number) => ({
      data: id === 10 ? [{ name: "billing" }, { name: "api" }] : [],
    })) as any);
  });

  afterEach(() => exit.mockRestore());

  it("shows what is lost, asks, and deletes", async () => {
    const output = await run("backend", "--delete");
    expect(output).toMatch(/Backend \(ID 10\) \| Default/);
    expect(output).toMatch(/Repositories\s+2: api, billing/);
    expect(output).toContain("This coding standard and any drafts made from it will be deleted permanently.");
    expect(output).toContain("Its repositories go back to their own settings for tools that no other coding standard covers.");
    expect(output).toContain("Repositories added from now on won't use it.");
    expect(output).toContain("Backend has 2 open drafts (IDs 11, 12). Codacy will delete them.");
    expect(vi.mocked(confirmAction)).toHaveBeenCalledExactlyOnceWith("Delete Backend (ID 10)? This cannot be undone.");
    expect(deleted()).toEqual([10]);
    expect(output).toContain("Backend (ID 10) deleted.");
  });

  it("leaves out what doesn't apply to an unused one", async () => {
    const output = await run("Unused", "-x", "-y");
    expect(output).toMatch(/Repositories\s+None/);
    expect(output).not.toMatch(/go back to|from now on|open draft/);
    expect(vi.mocked(confirmAction)).not.toHaveBeenCalled();
    expect(deleted()).toEqual([13]);
  });

  it.each(["11", "Old draft"])("deletes only the draft for %s", async (nameOrId) => {
    api.getCodingStandard.mockResolvedValue({ data: { isDraft: true } } as any);
    const output = await run(nameOrId, "--delete");
    expect(output).toContain("This draft will be deleted permanently. No repository uses a draft.");
    expect(output).not.toContain("open draft");
    expect(vi.mocked(confirmAction).mock.calls[0][0]).toMatch(/^Delete the draft /);
    expect(deleted()).toEqual([nameOrId === "11" ? 11 : 14]);
  });

  it("doesn't delete a draft that someone published in the meantime", async () => {
    api.getCodingStandard.mockResolvedValue({ data: standard(14, "Old draft") } as any);
    expect(await fails("Old draft", "--delete")).toContain(
      "Old draft (ID 14) is live now: someone published the draft. Nothing was deleted.",
    );
    expect(deleted()).toEqual([]);
  });

  it("deletes nothing in a dry run, also with -y", async () => {
    expect(await run("Backend", "--delete", "--dry-run", "-y")).toContain("Dry run — nothing was changed.");
    expect(deleted()).toEqual([]);
  });

  it("deletes nothing after a no", async () => {
    vi.mocked(confirmAction).mockResolvedValue(false);
    expect(await run("Backend", "--delete")).toContain("Aborted — nothing was changed.");
    expect(deleted()).toEqual([]);
  });

  it.each([
    ["Twin", '2 coding standards are named "Twin". Use an ID instead: 15, 16.'],
    ["Nope", 'Coding standard "Nope" not found.'],
  ])("refuses %s", async (name, message) => {
    expect(await fails(name, "--delete", "-y")).toContain(message);
    expect(deleted()).toEqual([]);
  });

  it("tells members that they need Write before it asks", async () => {
    api.listCodingStandardRepositories.mockRejectedValue(apiError(403, "No Write permission on Organization"));
    expect(await fails("Backend", "--delete")).toContain("No Write permission on Organization");
    expect(vi.mocked(confirmAction)).not.toHaveBeenCalled();
    expect(deleted()).toEqual([]);
  });

  it("passes on the reason when Codacy refuses", async () => {
    api.deleteCodingStandard.mockRejectedValue(apiError(404, "Standard not found"));
    expect(await fails("Backend", "--delete", "-y")).toContain("Standard not found");
  });

  it.each([
    ["a 5xx", () => apiError(504, "Timed out"), "Timed out"],
    ["a network error", () => new Error("fetch failed"), "fetch failed"],
  ])("says how to check after %s", async (_name, error, reason) => {
    api.deleteCodingStandard.mockRejectedValue(error());
    expect(await fails("Backend", "--delete", "-y")).toContain(
      `Codacy didn't confirm that Backend was deleted: ${reason}. Run 'codacy standard gh test-org 10' to check it.`,
    );
  });

  it.each([
    ["--rename", "X"], ["--languages", "Go"], ["--disable-patterns", "A"], ["--link-repos", "api"],
    ["--unset-default"], ["--tool", "bandit"], ["--parameter", "a=1"], ["--from-standard", "Unused"],
  ])("can't be combined with %s", async (...args) => {
    expect(await fails("Backend", "--delete", ...args, "-y")).toContain(
      "--delete only works with --dry-run and --skip-confirmation.",
    );
    expect(api.listCodingStandards).not.toHaveBeenCalled();
  });

  it("can't be combined with --create, and needs a name", async () => {
    expect(await fails("--delete", "--create", "X", "--languages", "Go")).toContain("--delete only works with");
    expect(await fails("--delete", "-y")).toContain("Name a coding standard");
    expect(api.listCodingStandards).not.toHaveBeenCalled();
  });

  it("prints one JSON document for a dry run, a delete and a no", async () => {
    const plan = {
      standard: { id: 10, name: "Backend" }, isDraft: false, isDefault: true, repositories: ["api", "billing"], draftIds: [11, 12],
    };
    const json = async (...args: string[]) => {
      vi.mocked(console.log).mockClear();
      return JSON.parse(await run("Backend", "--delete", "--output", "json", ...args));
    };
    expect(await json("--dry-run")).toEqual({ ...plan, dryRun: true, applied: false });
    expect(await json("-y")).toEqual({ ...plan, dryRun: false, applied: true });
    vi.mocked(confirmAction).mockResolvedValue(false);
    expect(await json()).toEqual({ ...plan, dryRun: false, applied: false, aborted: true });
  });
});
