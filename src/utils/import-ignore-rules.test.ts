import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  coveredByDefaults,
  planIgnoreRules,
  printIgnoreRulesOutcome,
  sendIgnoreRules,
  toRule,
  IgnoreRulesPlan,
  PlannedRule,
} from "./import-ignore-rules";
import { RepositoryService } from "../api/client/services/RepositoryService";
import { ApiError } from "../api/client/core/ApiError";
import { Tool } from "../api/client/models/Tool";
import { CodacyConfig, CodacyToolConfig } from "../types/codacy-config";

vi.mock("../api/client/services/RepositoryService");

const eslint = { uuid: "uuid-eslint", name: "ESLint", shortName: "eslint", prefix: "ESLint_" } as Tool;
const pylint = { uuid: "uuid-pylint", name: "Pylint", shortName: "pylint", prefix: "PyLintPython3_" } as Tool;
const allTools = [eslint, pylint];

function config(exclude: string[] | undefined, tools: Partial<CodacyToolConfig>[] = []): CodacyConfig {
  return {
    version: 1,
    exclude,
    tools: tools.map((t) => ({ patterns: [], ...t }) as CodacyToolConfig),
  } as CodacyConfig;
}

function apiError(status: number, body: unknown = {}) {
  return new ApiError(
    { method: "POST", url: "/ignore-rules" } as any,
    { url: "/ignore-rules", ok: false, status, statusText: "", body },
    "Request failed",
  );
}

function rule(path: string, tools: string[] = []): PlannedRule {
  return { path, type: "glob", tools, toolNames: [], source: path };
}

describe("toRule", () => {
  it.each([
    ["src/a.ts", "src/a.ts"],
    ["pages/\\[id\\].tsx", "pages/[id].tsx"],
  ])("sends the literal path %s as a file rule", (pattern, path) => {
    expect(toRule(pattern)).toEqual({ path, type: "file" });
  });

  it.each([
    "README.md",
    "*.min.js",
    "src/**",
    "docs/",
    "./src/a.ts",
    "+(a|b).js",
    "a/../b.ts",
    "!src/a.ts",
    "/src/a.ts",
  ])("sends %s as a glob, as written", (pattern) => {
    expect(toRule(pattern)).toEqual({ path: pattern, type: "glob" });
  });
});

describe("planIgnoreRules", () => {
  it("plans one rule for every tool per global pattern, in file order", () => {
    const plan = planIgnoreRules(config(["src/generated/**", "src/a.ts"]), allTools);
    expect(plan.planned).toEqual([
      { path: "src/generated/**", type: "glob", tools: [], toolNames: [], source: "src/generated/**" },
      { path: "src/a.ts", type: "file", tools: [], toolNames: [], source: "src/a.ts" },
    ]);
    expect(plan.skipped).toEqual([]);
  });

  it("groups a pattern on several tools into one rule, after the global rules", () => {
    const plan = planIgnoreRules(
      config(["out/**"], [
        { toolId: "ESLint", exclude: ["**/__tests__/**"] },
        { toolId: "pylint", exclude: ["**/__tests__/**"] },
      ]),
      allTools,
    );
    expect(plan.planned.map((r) => [r.path, r.tools])).toEqual([
      ["out/**", []],
      ["**/__tests__/**", ["uuid-eslint", "uuid-pylint"]],
    ]);
    expect(plan.planned[1].toolNames).toEqual(["ESLint", "Pylint"]);
  });

  it("keeps only the global rule for a pattern that is also global", () => {
    const plan = planIgnoreRules(
      config(["out/**"], [{ toolId: "ESLint", exclude: ["out/**"] }]),
      allTools,
    );
    expect(plan.planned).toHaveLength(1);
    expect(plan.planned[0].tools).toEqual([]);
  });

  it("skips the patterns of a tool that isn't on Codacy", () => {
    const plan = planIgnoreRules(config(undefined, [{ toolId: "nope", exclude: ["a/**"] }]), allTools);
    expect(plan.planned).toEqual([]);
    expect(plan.skipped).toEqual([
      { pattern: "a/**", toolNames: ["nope"], error: "UnknownTool", message: "Tool nope isn't on Codacy." },
    ]);
  });

  it("skips a leading / globally and per tool, and suggests the pattern without it", () => {
    const plan = planIgnoreRules(
      config(["/vendor/**"], [{ toolId: "ESLint", exclude: ["/build/**"] }]),
      allTools,
    );
    expect(plan.planned).toEqual([]);
    expect(plan.skipped).toEqual([
      {
        pattern: "/vendor/**",
        toolNames: [],
        error: "LeadingSlash",
        message: "A leading / matches nothing in the Codacy Analysis CLI. Write vendor/** instead.",
      },
      {
        pattern: "/build/**",
        toolNames: ["ESLint"],
        error: "LeadingSlash",
        message: "A leading / matches nothing in the Codacy Analysis CLI. Write build/** instead.",
      },
    ]);
  });

  it("plans nothing for a config without exclude", () => {
    expect(planIgnoreRules(config(undefined, [{ toolId: "ESLint" }]), allTools)).toEqual({
      planned: [],
      skipped: [],
      coveredByDefaults: [],
    });
  });
});

describe("coveredByDefaults", () => {
  it.each([
    "node_modules/**",
    "packages/app/node_modules/**",
    "**/dist/**",
    "src/vendor/**/*.ts",
    "third_party/**",
    "*.min.js",
    "**/*-min.css",
    "jquery.js",
    "static/js/jquery.js",
    "*.Designer.cs",
    "libs/a\\[1\\].js",
  ])("%s is already ignored by Codacy's defaults", (pattern) => {
    expect(coveredByDefaults(pattern)).toBe(true);
  });

  it.each([
    "src/generated/**",
    "Pods/**",
    "**/__tests__/**",
    "*.js",
    "*.min.*",
    "dist",
    "**",
    "!node_modules/**",
    "{dist,out}/**",
    "src/app.js",
  ])("%s is not", (pattern) => {
    expect(coveredByDefaults(pattern)).toBe(false);
  });

  it("leaves the patterns the defaults cover out of the plan, globally and per tool", () => {
    const plan = planIgnoreRules(
      config(["node_modules/**", "src/generated/**"], [{ toolId: "ESLint", exclude: ["*.min.js", "**/__tests__/**"] }]),
      allTools,
    );
    expect(plan.planned.map((r) => r.path)).toEqual(["src/generated/**", "**/__tests__/**"]);
    expect(plan.coveredByDefaults).toEqual(["node_modules/**", "*.min.js"]);
  });
});

describe("sendIgnoreRules", () => {
  beforeEach(() => {
    vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockReset();
  });

  it("sends 250 rules in batches of 100, 100 and 50, in order, with the reason", async () => {
    vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({ successful: [], failed: [] });
    const planned = Array.from({ length: 250 }, (_, i) => rule(`src/${i}/**`));

    const outcome = await sendIgnoreRules(
      "gh",
      "org",
      "repo",
      planned,
      { source: "user", reason: "Imported from codacy.config.json" },
      { dryRun: true },
    );

    const calls = vi.mocked(RepositoryService.addRepositoryIgnoreRules).mock.calls;
    expect(calls.map((c) => c[3].rules.length)).toEqual([100, 100, 50]);
    expect(calls[1][3].rules[0]).toEqual({
      path: "src/100/**",
      type: "glob",
      tools: [],
      source: "user",
      reason: "Imported from codacy.config.json",
    });
    expect(calls.every((c) => c[4] === true)).toBe(true);
    expect(outcome.added).toHaveLength(250);
  });

  it("sends the source and reason it is given on every rule", async () => {
    vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({ successful: [], failed: [] });

    await sendIgnoreRules(
      "gh",
      "org",
      "repo",
      [rule("out/**")],
      { source: "autoconfig", reason: "Auto-configuration" },
      { dryRun: false },
    );

    expect(vi.mocked(RepositoryService.addRepositoryIgnoreRules).mock.calls[0][3].rules[0]).toMatchObject({
      source: "autoconfig",
      reason: "Auto-configuration",
    });
  });

  it("maps refused rules back to their patterns, with AlreadyExists apart", async () => {
    vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({
      successful: [],
      failed: [
        { path: "docs/", type: "glob", error: "InvalidPattern", message: "A trailing / matches nothing." },
        { path: "src/a.ts", type: "file", error: "AlreadyExists", message: "A rule for this path already exists." },
      ],
    });
    const planned: PlannedRule[] = [
      rule("dist/**"),
      { ...rule("docs/"), toolNames: ["ESLint"], tools: ["uuid-eslint"] },
      { path: "src/a.ts", type: "file", tools: [], toolNames: [], source: "src/a.ts" },
    ];

    const outcome = await sendIgnoreRules("gh", "org", "repo", planned, { source: "user", reason: "r" }, { dryRun: false });

    expect(outcome.added.map((r) => r.path)).toEqual(["dist/**"]);
    expect(outcome.alreadyExists.map((r) => r.path)).toEqual(["src/a.ts"]);
    expect(outcome.refused).toEqual([
      { pattern: "docs/", toolNames: ["ESLint"], error: "InvalidPattern", message: "A trailing / matches nothing." },
    ]);
  });

  it("marks a batch that fails as an error and still sends the next one", async () => {
    vi.mocked(RepositoryService.addRepositoryIgnoreRules)
      .mockRejectedValueOnce(apiError(500, { message: "boom" }))
      .mockResolvedValueOnce({ successful: [], failed: [] });
    const planned = Array.from({ length: 150 }, (_, i) => rule(`src/${i}/**`));

    const outcome = await sendIgnoreRules("gh", "org", "repo", planned, { source: "user", reason: "r" }, { dryRun: false });

    expect(RepositoryService.addRepositoryIgnoreRules).toHaveBeenCalledTimes(2);
    expect(outcome.errors).toEqual([
      expect.objectContaining({ tool: "100 ignore rules", error: "boom", status: 500 }),
    ]);
    expect(outcome.added).toHaveLength(50);
  });

  it("stops at a 409 and sends no other batch", async () => {
    vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockRejectedValue(apiError(409));
    const planned = Array.from({ length: 150 }, (_, i) => rule(`src/${i}/**`));

    const outcome = await sendIgnoreRules("gh", "org", "repo", planned, { source: "user", reason: "r" }, { dryRun: true });

    expect(RepositoryService.addRepositoryIgnoreRules).toHaveBeenCalledTimes(1);
    expect(outcome.configurationFile).toBe(true);
    expect(outcome.errors).toEqual([]);
  });
});

describe("printIgnoreRulesOutcome", () => {
  const output = () =>
    (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0] ?? "")).join("\n");
  const empty = { added: [], alreadyExists: [], refused: [], errors: [], configurationFile: false };
  const options = { dryRun: true, repository: "repo", configPath: ".codacy/codacy.config.json" };
  const plan = (overrides: Partial<IgnoreRulesPlan> = {}): IgnoreRulesPlan => ({
    planned: [],
    skipped: [],
    coveredByDefaults: [],
    ...overrides,
  });

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("prints the summary, the rules already on Codacy and the patterns not imported", () => {
    printIgnoreRulesOutcome(
      plan({
        skipped: [{ pattern: "/vendor/**", toolNames: [], error: "LeadingSlash", message: "Write vendor/** instead." }],
        coveredByDefaults: ["node_modules/**", "*.min.js"],
      }),
      { ...empty, added: [rule("a/**"), rule("b/**", ["uuid-eslint"])], alreadyExists: [rule("c/**")] },
      options,
    );
    const text = output();
    expect(text).toContain("2 ignore rules would be added, 1 for every tool and 1 for specific tools.");
    expect(text).toContain("1 already on Codacy.");
    expect(text).toContain("2 already ignored by Codacy's defaults.");
    expect(text).toContain("1 exclude pattern won't be imported:");
    expect(text).toContain("/vendor/**");
    expect(text).toContain("Write vendor/** instead.");
  });

  it("prints one line for a repository with a configuration file", () => {
    printIgnoreRulesOutcome(
      plan({ planned: [rule("a/**"), rule("b/**"), rule("c/**")] }),
      { ...empty, configurationFile: true },
      options,
    );
    expect(output()).toContain(
      "repo has a Codacy configuration file, so Codacy reads ignores from it. The 3 exclude patterns in .codacy/codacy.config.json won't be imported.",
    );
  });

  it("sanitizes patterns and messages", () => {
    printIgnoreRulesOutcome(
      plan(),
      {
        ...empty,
        refused: [{ pattern: "a\x1b[2J", toolNames: [], error: "InvalidPattern", message: "bad\x1b]52;c;x\x07" }],
      },
      options,
    );
    const text = output();
    expect(text).not.toContain("\x1b[2J");
    expect(text).not.toContain("\x1b]52");
    expect(text).toContain("a^[[2J");
  });
});
