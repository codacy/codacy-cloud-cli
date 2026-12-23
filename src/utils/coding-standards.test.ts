import { describe, it, expect } from "vitest";
import { draftsOf, formatNameList, resolveStandard } from "./coding-standards";
import type { CodingStandard } from "../api/client/models/CodingStandard";

const LIST = "codacy standards gh test-org";

function standard(id: number, name: string, isDraft = false): CodingStandard {
  return {
    id,
    name,
    isDraft,
    isDefault: false,
    languages: ["Python"],
    meta: { enabledToolsCount: 1, enabledPatternsCount: 1, linkedRepositoriesCount: 0 },
  };
}

describe("resolveStandard", () => {
  it("finds a standard by name, ignoring case and outer spaces", () => {
    const standards = [standard(1, "Backend"), standard(2, "Frontend ")];
    expect(resolveStandard(standards, "backend", LIST).id).toBe(1);
    expect(resolveStandard(standards, "Frontend", LIST).id).toBe(2);
  });

  it("doesn't match part of a name", () => {
    expect(() => resolveStandard([standard(1, "Backend")], "Back", LIST)).toThrow(
      `Coding standard "Back" not found. Run '${LIST}'`,
    );
  });

  it("finds a standard by ID, also a draft", () => {
    const standards = [standard(1, "Backend"), standard(2, "Backend", true)];
    expect(resolveStandard(standards, "2", LIST).id).toBe(2);
  });

  it("prefers an ID over a name made of digits, and falls back to the name", () => {
    const standards = [standard(1, "2"), standard(2, "Backend"), standard(3, "2026")];
    expect(resolveStandard(standards, "2", LIST).id).toBe(2);
    expect(resolveStandard(standards, "2026", LIST).id).toBe(3);
  });

  it("prefers the live standard over its drafts", () => {
    const standards = [standard(3, "Backend", true), standard(1, "Backend")];
    expect(resolveStandard(standards, "Backend", LIST).id).toBe(1);
  });

  it("finds a draft by name when no live standard has it", () => {
    expect(resolveStandard([standard(3, "Backend", true)], "Backend", LIST).id).toBe(3);
  });

  it("refuses a name that several live standards share, and lists the IDs", () => {
    const standards = [standard(1, "Backend"), standard(2, "backend"), standard(3, "Backend", true)];
    expect(() => resolveStandard(standards, "Backend", LIST)).toThrow(
      '2 coding standards are named "Backend". Use an ID instead: 1, 2.',
    );
  });

  it("refuses a name that only several drafts share", () => {
    const standards = [standard(1, "Backend", true), standard(2, "Backend", true)];
    expect(() => resolveStandard(standards, "Backend", LIST)).toThrow("2 drafts are named");
  });

  it("neutralizes control characters in the error", () => {
    expect(() => resolveStandard([], "a\x1b[31m", LIST)).toThrow('"a^[[31m"');
  });
});

describe("draftsOf", () => {
  it("returns the drafts with the same name, and none for a draft", () => {
    const live = standard(1, "Backend");
    const draft = standard(2, "backend", true);
    const standards = [live, draft, standard(3, "Other", true)];
    expect(draftsOf(live, standards)).toEqual([draft]);
    expect(draftsOf(draft, standards)).toEqual([]);
  });
});

describe("formatNameList", () => {
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

  it("lists every name up to the limit, then says how many are left", () => {
    expect(plain(formatNameList([]))).toBe("None");
    expect(plain(formatNameList(["a", "b"], 2))).toBe("a, b");
    expect(plain(formatNameList(["a", "b", "c"], 2))).toBe("a, b and 1 more");
  });
});
