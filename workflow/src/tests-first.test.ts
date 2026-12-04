/**
 * Two-author slices: the parts that can be tested without a model.
 *
 * The behaviour that matters is enforced elsewhere and verified end to end (the guard blocks an implementer that
 * edits the tests); these are the pure helpers that decide scope and redness.
 */

import { describe, expect, test } from "bun:test";
import { authorPrompt, implementPrompt, isRed, outsideTestPaths } from "./tests-first.ts";

describe("red check", () => {
  test("a failing run is red", () => {
    expect(isRed({ exit: 1, tail: [] })).toBe(true);
    expect(isRed({ exit: 127, tail: [] })).toBe(true);
  });

  test("a passing run is not red — and a test that passes before the change proves nothing", () => {
    expect(isRed({ exit: 0, tail: [] })).toBe(false);
  });

  test("no exit code is not red", () => {
    expect(isRed({ exit: null, tail: [] })).toBe(false);
  });
});

describe("scope", () => {
  test("changes under the test paths are allowed", () => {
    expect(outsideTestPaths(["tests/a.test.ts", "tests/deep/b.test.ts"], ["tests/"])).toEqual([]);
  });

  test("anything else is a violation", () => {
    expect(outsideTestPaths(["src/lib.ts", "tests/a.test.ts"], ["tests/"])).toEqual(["src/lib.ts"]);
  });

  test("a path that merely starts with the same letters is not inside it", () => {
    // `tests-old/x.ts` must not pass a `tests/` prefix check.
    expect(outsideTestPaths(["tests-old/x.ts"], ["tests/"])).toEqual(["tests-old/x.ts"]);
  });

  test("./ prefixes are normalised", () => {
    expect(outsideTestPaths(["./tests/a.ts"], ["tests/"])).toEqual([]);
  });

  test("multiple test roots", () => {
    expect(outsideTestPaths(["packages/a/tests/x.ts", "packages/a/src/y.ts"], ["packages/a/tests/"])).toEqual([
      "packages/a/src/y.ts",
    ]);
  });
});

describe("prompts", () => {
  const slice = "# 01-x\n\n## Acceptance\n\n1. `add(2,3)` returns 5.\n";

  test("the author sees the task, the test command and the research notes", () => {
    const p = authorPrompt({ sliceText: slice, researchNotes: "notes: prefer BigInt", testPaths: ["tests/"], testCmd: "bun test tests/" });
    expect(p).toContain("must fail right now");
    expect(p).toContain("bun test tests/");
    expect(p).toContain("prefer BigInt");
    expect(p).toContain("Touch only test files");
  });

  test("the author is never handed an implementation plan", () => {
    const p = authorPrompt({ sliceText: slice, testPaths: ["tests/"], testCmd: "bun test" });
    expect(p).not.toContain("Implement the smallest change");
  });

  test("the implementer is told the tests are protected and not to edit them", () => {
    const p = implementPrompt({ sliceText: slice, testPaths: ["tests/"] });
    expect(p).toContain("Do not edit the tests");
    expect(p).toContain("stop and say which test and why");
  });
});
