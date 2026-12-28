import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  applyStoredRules,
  AUTOCONFIG_REASON,
  CONFIGURATION_FILE_REASON,
  coveredByDefaults,
  EARLIER_AUTOCONFIG_REASON,
  fetchStoredIgnoreRules,
  ignoreRulesReport,
  keepPlanned,
  leaveOutCovered,
  noIgnoreRulesOutcome,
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
import { IgnoreRule } from "../api/client/models/IgnoreRule";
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

  it("keeps the rules an organization rule covers apart from the refused ones", async () => {
    const message = "The organization rule `*.snap` already ignores this path.";
    vi.mocked(RepositoryService.addRepositoryIgnoreRules).mockResolvedValue({
      successful: [],
      failed: [{ path: "a/**", type: "glob", error: "CoveredByOrganizationRule", message }],
    });

    const outcome = await sendIgnoreRules("gh", "org", "repo", [rule("a/**")], { source: "user", reason: "r" }, { dryRun: true });

    expect(outcome.added).toEqual([]);
    expect(outcome.refused).toEqual([]);
    expect(outcome.coveredByOrganization).toEqual([{ pattern: "a/**", toolNames: [], message }]);
    expect(ignoreRulesReport({ planned: [], skipped: [], coveredByDefaults: [] }, outcome, true).conflicts).toEqual([]);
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
  const empty = { added: [], alreadyExists: [], refused: [], coveredByOrganization: [], errors: [], configurationFile: false };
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

describe("fetchStoredIgnoreRules", () => {
  beforeEach(() => {
    vi.mocked(RepositoryService.listRepositoryIgnoreRules).mockReset();
  });

  it("reads every page and leaves out the Codacy defaults", async () => {
    vi.mocked(RepositoryService.listRepositoryIgnoreRules)
      .mockResolvedValueOnce({
        hasCodacyConfigurationFile: false,
        data: [stored("a/**"), stored("**/node_modules/**", [], "default")],
        pagination: { cursor: "2", limit: 2 },
      })
      .mockResolvedValueOnce({ hasCodacyConfigurationFile: false, data: [stored("b/**")] });

    const result = await fetchStoredIgnoreRules("gh", "org", "repo");

    expect(vi.mocked(RepositoryService.listRepositoryIgnoreRules).mock.calls).toEqual([
      ["gh", "org", "repo", undefined, 100],
      ["gh", "org", "repo", "2", 100],
    ]);
    expect(result.rules.map((r) => r.path)).toEqual(["a/**", "b/**"]);
    expect(result.hasCodacyConfigurationFile).toBe(false);
  });

  it("passes the error of a failed page on", async () => {
    vi.mocked(RepositoryService.listRepositoryIgnoreRules).mockRejectedValue(apiError(500));
    await expect(fetchStoredIgnoreRules("gh", "org", "repo")).rejects.toBeInstanceOf(ApiError);
  });
});

function stored(
  path: string,
  tools: string[] = [],
  source: IgnoreRule["source"] = "user",
  reason?: string,
): IgnoreRule {
  return { path, type: "glob", tools, source, scope: source === "default" ? "organization" : "repository", reason };
}

const organizationRule = (path: string, tools: string[] = []): IgnoreRule => ({
  ...stored(path, tools),
  scope: "organization",
});

describe("applyStoredRules", () => {
  const named = (path: string, tools: Tool[] = []): PlannedRule => ({
    path,
    type: "glob",
    tools: tools.map((t) => t.uuid),
    toolNames: tools.map((t) => t.name),
    source: path,
  });
  const plan = (planned: PlannedRule[], coveredByDefaults: string[] = []): IgnoreRulesPlan => ({
    planned,
    skipped: [],
    coveredByDefaults,
  });
  const apply = (p: IgnoreRulesPlan, rules: IgnoreRule[], listOtherAutoconfig = false) =>
    applyStoredRules(p, rules, allTools, { listOtherAutoconfig });

  it("sends a rule whose path and type have no stored rule", () => {
    const result = apply(plan([named("a/**")]), [stored("b/**"), { ...stored("a/**"), type: "file" }]);
    expect(result.planned.map((r) => r.path)).toEqual(["a/**"]);
    expect(result.onCodacy).toEqual([]);
  });

  it("counts any rule as on Codacy when the stored rule is for every tool", () => {
    const result = apply(plan([named("a/**"), named("b/**", [eslint])]), [stored("a/**"), stored("b/**")]);
    expect(result.planned).toEqual([]);
    expect(result.onCodacy).toEqual([
      { pattern: "a/**", toolNames: [], addedBy: "user" },
      { pattern: "b/**", toolNames: [], addedBy: "user" },
    ]);
  });

  it("counts a rule as on Codacy when the stored tools include its tools, with the stored tools", () => {
    const result = apply(plan([named("a/**", [eslint])]), [stored("a/**", ["uuid-eslint", "uuid-pylint"])]);
    expect(result.planned).toEqual([]);
    expect(result.onCodacy).toEqual([{ pattern: "a/**", toolNames: ["ESLint", "Pylint"], addedBy: "user" }]);
    expect(result.skipped).toEqual([]);
  });

  it("doesn't send a rule whose path has a rule for another tool, and lists it as not imported", () => {
    const result = apply(plan([named("a/**", [pylint])]), [stored("a/**", ["uuid-eslint"])]);
    expect(result.planned).toEqual([]);
    expect(result.onCodacy).toEqual([]);
    expect(result.skipped).toEqual([
      {
        pattern: "a/**",
        toolNames: ["Pylint"],
        error: "AlreadyIgnored",
        message: "This path already has a rule for ESLint. Add the tool to that rule on Codacy.",
      },
    ]);
  });

  it("lists only the tools the stored rule doesn't cover", () => {
    const result = apply(plan([named("a/**", [eslint, pylint])]), [stored("a/**", ["uuid-eslint"])]);
    expect(result.planned).toEqual([]);
    expect(result.skipped.map((s) => s.toolNames)).toEqual([["Pylint"]]);
  });

  it("doesn't count a rule for every tool as covered by a rule for one tool", () => {
    const result = apply(plan([named("a/**")]), [stored("a/**", ["uuid-eslint"])]);
    expect(result.onCodacy).toEqual([]);
    expect(result.skipped).toEqual([
      {
        pattern: "a/**",
        toolNames: [],
        error: "AlreadyIgnored",
        message: "This path already has a rule for ESLint. Make that rule apply to every tool on Codacy.",
      },
    ]);
  });

  it("counts a rule an organization rule covers as on Codacy, added by the organization", () => {
    const result = apply(plan([named("a/**", [eslint])]), [organizationRule("a/**")]);
    expect(result.planned).toEqual([]);
    expect(result.onCodacy).toEqual([{ pattern: "a/**", toolNames: [], addedBy: "the organization" }]);
  });

  it("sends a rule when the organization rule for its path doesn't cover every tool", () => {
    const wanted = [named("a/**"), named("b/**", [eslint, pylint])];
    const result = apply(plan(wanted), [
      organizationRule("a/**", ["uuid-eslint"]),
      organizationRule("b/**", ["uuid-eslint"]),
    ]);
    expect(result.planned).toEqual(wanted);
    expect(result.onCodacy).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  it("compares with the repository rule when both have the path, whatever their order", () => {
    const rules = [stored("a/**", ["uuid-eslint"]), organizationRule("a/**", ["uuid-gone"])];
    for (const list of [rules, [...rules].reverse()]) {
      const result = apply(plan([named("a/**", [pylint])]), list);
      expect(result.planned).toEqual([]);
      expect(result.skipped[0].message).toBe(
        "This path already has a rule for ESLint. Add the tool to that rule on Codacy.",
      );
    }
  });

  it("needs no change to a repository rule when the organization rule covers the path", () => {
    const result = apply(plan([named("a/**")]), [stored("a/**", ["uuid-eslint"]), organizationRule("a/**")]);
    expect(result.skipped).toEqual([]);
    expect(result.onCodacy?.[0].addedBy).toBe("the organization");
  });

  it("names a stored tool Codacy doesn't know by its UUID", () => {
    const result = apply(plan([named("a/**", [eslint])]), [stored("a/**", ["uuid-eslint", "uuid-gone"])]);
    expect(result.onCodacy?.[0].toolNames).toEqual(["ESLint", "uuid-gone"]);
  });

  it.each([
    ["user", undefined, "user"],
    ["user", AUTOCONFIG_REASON, "user"],
    ["autoconfig", AUTOCONFIG_REASON, "auto-configuration"],
    ["autoconfig", "Repository setup", "autoconfig (other)"],
    ["autoconfig", undefined, "autoconfig (other)"],
  ] as const)("says a rule with source %s and reason %s was added by %s", (source, reason, label) => {
    const result = apply(plan([named("a/**")]), [stored("a/**", [], source, reason)]);
    expect(result.onCodacy?.[0].addedBy).toBe(label);
  });

  it("lists the other auto-configuration rules only when asked, without the planned and default-covered paths", () => {
    const rules = [
      stored("a/**", [], "autoconfig", AUTOCONFIG_REASON),
      stored("node_modules/**", [], "autoconfig", AUTOCONFIG_REASON),
      stored("old/**", ["uuid-eslint"], "autoconfig", AUTOCONFIG_REASON),
      stored("setup/**", [], "autoconfig", "Repository setup"),
      stored("mine/**", [], "user", AUTOCONFIG_REASON),
    ];
    const p = plan([named("a/**")], ["node_modules/**"]);
    expect(apply(p, rules, true).otherAutoconfig).toEqual([
      { pattern: "old/**", toolNames: ["ESLint"], addedBy: "auto-configuration" },
    ]);
    expect(apply(p, rules, false).otherAutoconfig).toEqual([]);
  });

  it("doesn't list as other a rule whose pattern the config has but the CLI skipped", () => {
    const p: IgnoreRulesPlan = {
      planned: [],
      skipped: [{ pattern: "gone/**", toolNames: ["Gone"], error: "UnknownTool", message: "" }],
      coveredByDefaults: [],
    };
    expect(apply(p, [stored("gone/**", [], "autoconfig", AUTOCONFIG_REASON)], true).otherAutoconfig).toEqual([]);
  });
});

describe("printIgnoreRulesOutcome per-path lines", () => {
  const plain = () =>
    (console.log as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[0] ?? ""))
      .join("\n")
      .replace(/\x1b\[[0-9;]*m/g, "");
  const empty = { added: [], alreadyExists: [], refused: [], coveredByOrganization: [], errors: [], configurationFile: false };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {}).mockClear();
  });

  it("prints one aligned, indented line per rule under each count", () => {
    const added: PlannedRule = { path: "src/**", type: "glob", tools: ["uuid-eslint"], toolNames: ["ESLint"], source: "src/**" };
    printIgnoreRulesOutcome(
      {
        planned: [],
        skipped: [],
        coveredByDefaults: ["*.min.js"],
        onCodacy: [{ pattern: "docs/**", toolNames: [], addedBy: "user" }],
        otherAutoconfig: [{ pattern: "old/**", toolNames: ["ESLint", "Pylint"], addedBy: "auto-configuration" }],
      },
      { ...empty, added: [rule("gen/**"), added], alreadyExists: [rule("raced/**")] },
      { dryRun: false, repository: "repo", configPath: "c.json" },
    );
    expect(plain()).toBe(
      [
        "",
        "✓ 2 ignore rules added, 1 for every tool and 1 for specific tools.",
        "  gen/**   every tool",
        "  src/**   ESLint",
        "2 already on Codacy.",
        "  docs/**    every tool      added by user",
        "  raced/**   unknown tools   added by unknown",
        "1 already ignored by Codacy's defaults.",
        "  *.min.js",
        "1 other ignore rule from auto-configuration:",
        "  old/**   ESLint, Pylint",
      ].join("\n"),
    );
  });

  it("sanitizes stored paths and tool names", () => {
    printIgnoreRulesOutcome(
      {
        planned: [],
        skipped: [],
        coveredByDefaults: [],
        onCodacy: [{ pattern: "a\x1b[2J", toolNames: ["t\x1b]52;c;x\x07"], addedBy: "user" }],
      },
      empty,
      { dryRun: true, repository: "repo", configPath: "c.json" },
    );
    const text = (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0] ?? "")).join("\n");
    expect(text).not.toContain("\x1b[2J");
    expect(text).not.toContain("\x1b]52");
  });
});

describe("leaveOutCovered", () => {
  const named = (pattern: string, tools: Tool[] = []): PlannedRule => ({
    ...toRule(pattern),
    tools: tools.map((t) => t.uuid),
    toolNames: tools.map((t) => t.name),
    source: pattern,
  });
  const plan = (...planned: PlannedRule[]): IgnoreRulesPlan => ({ planned, skipped: [], coveredByDefaults: [] });

  it("case 1: a stored user rule dir/** for every tool covers a path under it", () => {
    const result = leaveOutCovered(plan(named("legacy/old/file.js")), [stored("legacy/**")]);
    expect(result.planned).toEqual([]);
    expect(result.coveredByBroader).toEqual([{ pattern: "legacy/old/file.js", toolNames: [], by: "legacy/**" }]);
  });

  it("marks the broader rule as the organization's", () => {
    const result = leaveOutCovered(plan(named("legacy/old/file.js")), [organizationRule("legacy/**")]);
    expect(result.coveredByBroader).toEqual([
      { pattern: "legacy/old/file.js", toolNames: [], by: "legacy/**", organization: true },
    ]);
  });

  it("case 2: an accepted rule of the same import covers a narrower one, not itself", () => {
    const wanted = plan(named("bulma-customizer/**"), named("bulma-customizer/index.css"));
    const result = leaveOutCovered(wanted, wanted.planned);
    expect(result.planned.map((r) => r.source)).toEqual(["bulma-customizer/**"]);
    expect(result.coveredByBroader?.map((r) => r.by)).toEqual(["bulma-customizer/**"]);
  });

  it("case 3: a stored rule for one tool doesn't cover a rule for every tool", () => {
    const result = leaveOutCovered(plan(named("scripts/x/**")), [stored("scripts/**", ["uuid-eslint"])]);
    expect(result.planned.map((r) => r.source)).toEqual(["scripts/x/**"]);
    expect(result.coveredByBroader).toEqual([]);
  });

  it("case 4: a refused rule covers nothing, so the narrower rule is still sent", () => {
    const wanted = plan(named("a/**"), named("a/b.js"));
    const preview = {
      ...noIgnoreRulesOutcome(),
      added: [wanted.planned[1]],
      refused: [{ pattern: "a/**", toolNames: [], error: "LimitReached" as const, message: "Limit of 1000 rules." }],
    };
    const result = leaveOutCovered(wanted, preview.added);
    expect(result.planned.map((r) => r.source)).toEqual(["a/**", "a/b.js"]);
    expect(keepPlanned(preview, result)).toEqual(preview);
  });

  it("covers a rule whose tools are all in the broader rule's tools", () => {
    const result = leaveOutCovered(plan(named("src/gen/**", [eslint])), [stored("src/**", ["uuid-eslint", "uuid-pylint"])]);
    expect(result.coveredByBroader).toEqual([{ pattern: "src/gen/**", toolNames: ["ESLint"], by: "src/**" }]);
  });

  it("only takes a literal dir/** as the broader rule", () => {
    const result = leaveOutCovered(plan(named("src/a/b.js"), named("srcx/b.js")), [
      stored("**/a/**"),
      stored("src/*/**"),
      stored("src/a/*"),
      stored("src/**"),
    ]);
    expect(result.coveredByBroader).toEqual([{ pattern: "src/a/b.js", toolNames: [], by: "src/**" }]);
    expect(result.planned.map((r) => r.source)).toEqual(["srcx/b.js"]);
  });

  it("drops the covered rules from the dry-run outcome", () => {
    const wanted = plan(named("x/**"), named("x/y.js"));
    const preview = {
      ...noIgnoreRulesOutcome(),
      added: [wanted.planned[0]],
      alreadyExists: [wanted.planned[1]],
      refused: [{ pattern: "x/y.js", toolNames: [], error: "InvalidPattern" as const, message: "bad" }],
    };
    const result = leaveOutCovered(wanted, preview.added);
    expect(keepPlanned(preview, result)).toEqual({ ...preview, alreadyExists: [], refused: [] });
  });
});

describe("ignoreRulesReport", () => {
  const named = (pattern: string, tools: Tool[] = []): PlannedRule => ({
    ...toRule(pattern),
    tools: tools.map((t) => t.uuid),
    toolNames: tools.map((t) => t.name),
    source: pattern,
  });
  // One row of every text section.
  const plan: IgnoreRulesPlan = {
    planned: [named("gen/**"), named("e2e/**", [eslint])],
    skipped: [
      { pattern: "/vendor/**", toolNames: [], error: "LeadingSlash", message: "Write vendor/** instead." },
      { pattern: "x/**", toolNames: ["Ghost"], error: "UnknownTool", message: "Tool Ghost isn't on Codacy." },
      { pattern: "scripts/**", toolNames: [], error: "AlreadyIgnored", message: "This path already has a rule for ESLint. Make that rule apply to every tool on Codacy." },
      { pattern: "fixtures/**", toolNames: ["ESLint", "Pylint"], error: "AlreadyIgnored", message: "This path already has a rule for Jest. Add the tools to that rule on Codacy." },
      { pattern: "spec/**", toolNames: ["ESLint"], error: "AlreadyIgnored", message: "This path already has a rule for Jest. Add the tools to that rule on Codacy." },
    ],
    coveredByDefaults: ["node_modules/**"],
    onCodacy: [
      { pattern: "legacy/**", toolNames: [], addedBy: "auto-configuration" },
      { pattern: "docs/**", toolNames: [], addedBy: "user" },
      { pattern: "tmp/**", toolNames: [], addedBy: "autoconfig (other)" },
    ],
    otherAutoconfig: [{ pattern: "old/**", toolNames: ["ESLint"], addedBy: "auto-configuration" }],
    coveredByBroader: [{ pattern: "legacy/a.js", toolNames: [], by: "legacy/**" }],
  };
  const outcome = {
    ...noIgnoreRulesOutcome(),
    added: [named("gen/**")],
    alreadyExists: [named("raced/**")],
    refused: [{ pattern: "e2e/**", toolNames: ["ESLint"], error: "LimitReached" as const, message: "Limit reached." }],
  };

  it("maps every text section in or out of pathChanges in a real run", () => {
    const report = ignoreRulesReport(plan, outcome, false);
    expect(report.dryRun).toBe(false);
    expect(report.configurationFile).toBe(false);
    expect(report.wouldAdd).toEqual([]);
    expect(report.pathChanges).toEqual([
      { path: "gen/**", tools: [] },
      { path: "legacy/**", tools: [] },
      { path: "old/**", tools: ["ESLint"], reason: EARLIER_AUTOCONFIG_REASON },
    ]);
    expect(EARLIER_AUTOCONFIG_REASON).toBe("Added by an earlier auto-configuration run.");
  });

  it("puts the rules a dry run would add in wouldAdd, and only stored rules in pathChanges", () => {
    const report = ignoreRulesReport(plan, outcome, true);
    expect(report.dryRun).toBe(true);
    expect(report.wouldAdd).toEqual([{ path: "gen/**", tools: [] }]);
    expect(report.pathChanges.map((r) => r.path)).toEqual(["legacy/**", "old/**"]);
  });

  it("groups conflicts per conflict, tool and reason, with \"\" for every tool and a row counted per tool", () => {
    expect(ignoreRulesReport(plan, outcome, false).conflicts).toEqual([
      {
        toolName: "",
        conflict: "AlreadyExists",
        paths: ["scripts/**"],
        reason: "This path already has a rule for ESLint. Make that rule apply to every tool on Codacy.",
      },
      {
        toolName: "ESLint",
        conflict: "AlreadyExists",
        paths: ["fixtures/**", "spec/**"],
        reason: "This path already has a rule for Jest. Add the tools to that rule on Codacy.",
      },
      {
        toolName: "Pylint",
        conflict: "AlreadyExists",
        paths: ["fixtures/**"],
        reason: "This path already has a rule for Jest. Add the tools to that rule on Codacy.",
      },
      { toolName: "ESLint", conflict: "LimitReached", paths: ["e2e/**"], reason: "Limit reached." },
    ]);
  });

  it("lists a leading / and a tool that isn't on Codacy as fixable, not as conflicts", () => {
    expect(ignoreRulesReport(plan, outcome, false).fixable).toEqual([
      { pattern: "/vendor/**", tools: [], reason: "Write vendor/** instead." },
      { pattern: "x/**", tools: ["Ghost"], reason: "Tool Ghost isn't on Codacy." },
    ]);
  });

  it("gives an invalid pattern its error as the reason when Codacy sends no message", () => {
    const refused = [{ pattern: "a[", toolNames: [], error: "InvalidPattern" as const, message: "" }];
    expect(ignoreRulesReport({ planned: [], skipped: [], coveredByDefaults: [] }, { ...noIgnoreRulesOutcome(), refused }, true).conflicts).toEqual([
      { toolName: "", conflict: "InvalidPattern", paths: ["a["], reason: "InvalidPattern" },
    ]);
  });

  it("lists every planned path as a ConfigurationFile conflict when the repository has a .codacy.yaml", () => {
    const report = ignoreRulesReport(
      {
        planned: [named("gen/**"), named("e2e/**", [eslint, pylint]), named("spec/**", [eslint])],
        skipped: plan.skipped.slice(0, 1),
        coveredByDefaults: ["dist/**"],
      },
      { ...noIgnoreRulesOutcome(), configurationFile: true },
      false,
    );
    expect(report).toEqual({
      dryRun: false,
      configurationFile: true,
      wouldAdd: [],
      pathChanges: [],
      conflicts: [
        { toolName: "", conflict: "ConfigurationFile", paths: ["gen/**"], reason: CONFIGURATION_FILE_REASON },
        { toolName: "ESLint", conflict: "ConfigurationFile", paths: ["e2e/**", "spec/**"], reason: CONFIGURATION_FILE_REASON },
        { toolName: "Pylint", conflict: "ConfigurationFile", paths: ["e2e/**"], reason: CONFIGURATION_FILE_REASON },
      ],
      fixable: [{ pattern: "/vendor/**", tools: [], reason: "Write vendor/** instead." }],
    });
  });
});

describe("printIgnoreRulesOutcome new sections", () => {
  const plain = () =>
    (console.log as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[0] ?? ""))
      .join("\n")
      .replace(/\x1b\[[0-9;]*m/g, "");

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {}).mockClear();
  });

  it("prints one line per rule a broader rule covers", () => {
    printIgnoreRulesOutcome(
      {
        planned: [],
        skipped: [],
        coveredByDefaults: [],
        coveredByBroader: [
          { pattern: "legacy/old/file.js", toolNames: [], by: "legacy/**" },
          { pattern: "src/gen/**", toolNames: ["ESLint"], by: "src/**", organization: true },
        ],
      },
      {
        ...noIgnoreRulesOutcome(),
        coveredByOrganization: [{ pattern: "a/b.snap", toolNames: [], message: "The organization rule `*.snap` already ignores this path." }],
      },
      { dryRun: true, repository: "repo", configPath: "c.json" },
    );
    expect(plain()).toBe(
      [
        "",
        "0 ignore rules would be added.",
        "2 already covered by a broader rule.",
        "  legacy/old/file.js   every tool   covered by legacy/**",
        "  src/gen/**           ESLint       covered by the organization rule src/**",
        "1 already ignored by an organization rule.",
        "  a/b.snap   every tool   The organization rule `*.snap` already ignores this path.",
      ].join("\n"),
    );
  });

  it("still prints the default-covered and skipped patterns for a repository with a configuration file", () => {
    printIgnoreRulesOutcome(
      {
        planned: [rule("a/**")],
        skipped: [{ pattern: "/vendor/**", toolNames: [], error: "LeadingSlash", message: "Write vendor/** instead." }],
        coveredByDefaults: ["dist/**"],
      },
      { ...noIgnoreRulesOutcome(), configurationFile: true },
      { dryRun: true, repository: "repo", configPath: "c.json" },
    );
    const text = plain();
    expect(text).toContain("The 1 exclude pattern in c.json won't be imported.");
    expect(text).toContain("1 already ignored by Codacy's defaults.\n  dist/**");
    expect(text).toContain("1 exclude pattern won't be imported:");
    expect(text).not.toContain("would be added");
  });
});
