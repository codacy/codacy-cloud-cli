import { describe, it, expect } from "vitest";
import { InvalidArgumentError } from "commander";
import {
  coversTools,
  parseNewRuleSource,
  parseRuleId,
  parseRuleType,
  parseScope,
  parseSearch,
  parseSources,
  parseToolList,
} from "./ignore-rules";

describe("ignore rules option parsers", () => {
  it("parses sources, dropping duplicates", () => {
    expect(parseSources("user, autoconfig,user")).toEqual(["user", "autoconfig"]);
    expect(() => parseSources("user,bogus")).toThrow(InvalidArgumentError);
    expect(() => parseSources(",")).toThrow(InvalidArgumentError);
  });

  it("parses the source of a new rule", () => {
    expect(parseNewRuleSource("autoconfig")).toBe("autoconfig");
    expect(() => parseNewRuleSource("default")).toThrow("Use user or autoconfig.");
  });

  it("parses the rule type", () => {
    expect(parseRuleType("file")).toBe("file");
    expect(() => parseRuleType("regex")).toThrow("Use file or glob.");
  });

  it("parses the scope", () => {
    expect(parseScope("organization")).toBe("organization");
    expect(() => parseScope("org")).toThrow("Use repository or organization.");
  });

  it("parses a tool list and refuses an empty one", () => {
    expect(parseToolList("eslint, pmd")).toEqual(["eslint", "pmd"]);
    expect(() => parseToolList("")).toThrow("Name at least one tool.");
    expect(() => parseToolList(" , ")).toThrow("Name at least one tool.");
  });

  it("refuses blank search text", () => {
    expect(parseSearch("docs")).toBe("docs");
    expect(() => parseSearch(" ")).toThrow("Give the text to search for.");
  });

  it.each(["0", "-3", "1.5", "12abc", "", "99999999999999999999"])("refuses rule ID %j", (value) => {
    expect(() => parseRuleId(value)).toThrow(`Invalid ignore rule ID: ${value}`);
  });

  it("parses a positive rule ID", () => {
    expect(parseRuleId("4521")).toBe(4521);
  });
});

describe("coversTools", () => {
  it("treats empty stored tools as every tool", () => {
    expect(coversTools([], ["a"])).toBe(true);
    expect(coversTools([], [])).toBe(true);
  });

  it("needs every requested tool in the stored rule", () => {
    expect(coversTools(["a", "b"], ["a"])).toBe(true);
    expect(coversTools(["a"], ["a", "b"])).toBe(false);
  });

  it("doesn't cover a request for every tool with a rule for some", () => {
    expect(coversTools(["a"], [])).toBe(false);
  });
});
