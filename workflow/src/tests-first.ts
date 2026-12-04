#!/usr/bin/env bun
/**
 * tests-first.ts — the two-author slice.
 *
 * One agent writing the test and the implementation has the same blind spots twice. Splitting the authors is what
 * catches the things a single pass misses — but a test author who sees nothing but the Acceptance section writes
 * tests that miss the point. The middle ground:
 *
 *   A (author)  sees Task, Acceptance, Files and the research notes — never B's plan or code.
 *   D (peer)    reviews A's tests WITH the red-run output: is every acceptance bullet covered, are the assertions
 *               real, is it red for the right reason?
 *   B (impl)    implements until the tests pass, and cannot edit them (`protect` enforces it).
 *
 * The red run is the part people skip. A test that passes before the change is not a test of the change.
 */

import { join } from "node:path";

export interface TestsFirstResult {
  ok: boolean;
  status: string;
  reason: string;
  testFiles: string[];
  redExit: number | null;
  redTail: string[];
  review?: { verdict: string; reasons: string[]; ms: number };
}

export const AUTHOR_RUBRIC = `You are writing the tests for a change someone else will implement.

You have the task, its acceptance criteria, the file boundary, and any research notes. You do NOT have the
implementation — it does not exist yet. Write the tests from the acceptance criteria alone.

Rules:
1. **One test per acceptance bullet.** If a bullet cannot be tested mechanically, say so and stop.
2. **They must fail right now.** Nothing is implemented, so every test should be red. A test that passes now is
   testing something that already exists.
3. **Assert behaviour, not implementation.** No assertions on private helpers, internal call order, or file paths.
4. **No vacuous assertions.** \`expect(true)\`, a try/catch that swallows, \`toBeDefined()\` on a value the test itself
   created — all of these are rejections.
5. **Touch only test files.** Not the source, not package.json, not config.

Commit the tests when they are written. Do not implement anything.`;

export function authorPrompt(opts: {
  sliceText: string;
  researchNotes?: string;
  testPaths: string[];
  testCmd: string;
}): string {
  return [
    AUTHOR_RUBRIC,
    "",
    `Write tests only under: ${opts.testPaths.join(", ")}`,
    `They will be run with: \`${opts.testCmd}\` — and they must exit non-zero right now.`,
    "",
    "## The slice",
    opts.sliceText.trim(),
    "",
    ...(opts.researchNotes ? ["## Research notes", opts.researchNotes.trim(), ""] : []),
  ].join("\n");
}

export const IMPLEMENT_RUBRIC = `The tests for this slice are already written, committed, and protected. They are red.

Implement the smallest change that makes them pass.

- **Do not edit the tests.** They are under \`protect\`; an edit fails the gate before any command runs, and that is
  the point — the person who wrote the test is not the person being graded by it.
- If a test is wrong (it demands something the acceptance criteria do not), stop and say which test and why. Do not
  change it, do not work around it, do not delete it.
- If a test cannot pass without touching files outside the slice boundary, stop and say so.`;

export function implementPrompt(opts: { sliceText: string; testPaths: string[] }): string {
  return [
    IMPLEMENT_RUBRIC,
    "",
    `Tests live under: ${opts.testPaths.join(", ")}`,
    "",
    "## The slice",
    opts.sliceText.trim(),
    "",
  ].join("\n");
}

/** The peer reviewer's rubric — different from the diff reviewer, because tests fail differently. */
export const TEST_REVIEW_RUBRIC = `You are reviewing TESTS, not an implementation. The implementation does not exist yet.

The author claims every test is red right now. You are given the test diff and the output of the red run.

Answer with exactly one line: \`VERDICT: merge\` or \`VERDICT: reject\`, then bullet reasons.

Reject when:
1. **An acceptance bullet has no test** — or the test does not assert the thing the bullet describes.
2. **The red run does not prove the tests are red** — a passing test proves nothing about a change that has not
   happened. Look at the actual failures: are they "assertion failed" or "module not found"? Both can be legitimate,
   but say which.
3. **Any assertion is vacuous** — \`expect(true)\`, swallowing try/catch, asserting on a value the test created itself,
   \`toBeDefined()\` on something just constructed.
4. **A test asserts implementation rather than behaviour** — private helpers, call order, internal file paths.
5. **The tests could pass without the feature** — i.e. they would be green on an empty implementation.

Do not reject for style, naming, or "I would structure it differently".`;

export interface RedRun {
  exit: number | null;
  tail: string[];
}

/** A test that is green before the change is not a test of the change. */
export function isRed(run: RedRun): boolean {
  return run.exit !== 0 && run.exit !== null;
}

export function testReviewPrompt(opts: { diff: string; red: RedRun; sliceText: string; testCmd: string }): string {
  return [
    TEST_REVIEW_RUBRIC,
    "",
    "## The slice's acceptance criteria",
    opts.sliceText.trim(),
    "",
    `## Red run (\`${opts.testCmd}\`) exited ${opts.red.exit}`,
    "```",
    opts.red.tail.join("\n"),
    "```",
    "",
    "## Test diff",
    "```diff",
    opts.diff,
    "```",
  ].join("\n");
}

/** Files changed outside the declared test paths are a scope violation, whoever wrote them. */
export function outsideTestPaths(changed: string[], testPaths: string[]): string[] {
  const norm = (p: string) => p.replace(/^\.\//, "");
  return changed.map(norm).filter((f) => !testPaths.some((t) => f === t.replace(/\/$/, "") || f.startsWith(t)));
}

export { join };
