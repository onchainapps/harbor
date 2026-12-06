/**
 * Standing goals: a long intent that outlives one slice.
 *
 * The property that matters is that a goal cannot be *quietly* replaced or *silently* declared done: replacing an
 * active one needs --force, and closing one writes the measurement into MEMORY.md.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GOAL_FILE,
  GOAL_STATE,
  clearGoal,
  goalBlock,
  goalFromSlice,
  markAchieved,
  parseGoal,
  readGoal,
  readState,
  recordRun,
  setGoal,
  summariseGoal,
} from "./goal.ts";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbor-goal-"));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const GOAL = `GOAL: Make the drafter pay for itself — train a head and either promote it or close the line with evidence.

CONTEXT (measured, do not re-derive):
- undrafted 63.1 tok/s, drafted 26.5 tok/s.

STEPS AND SUCCESS CRITERIA:
1. Corpus >= 50k positions.
2. Train, merge, measure.

STANDING ORDERS:
- Do not stop at "engine works, head is weak".
- When a decision is needed, choose what advances daily-readiness; do not ask.

DONE WHEN: acceptance >= 2.0/step and HE/GSM8K/KLD pass, or the line is
closed with a written verdict naming the measurement that killed it.
`;

describe("parsing", () => {
  test("title comes from GOAL:, sections are found, DONE WHEN may wrap", () => {
    const p = parseGoal(GOAL);
    expect(p.title).toBe("Make the drafter pay for itself — train a head and either promote it or close the line with evidence.");
    expect(p.sections).toContain("CONTEXT");
    expect(p.sections).toContain("STANDING ORDERS");
    expect(p.doneWhen).toContain("acceptance >= 2.0/step");
    expect(p.doneWhen).toContain("closed with a written verdict naming the measurement that killed it.");
    expect(p.doneWhen).not.toContain("STANDING");
  });

  test("a goal without DONE WHEN reports none rather than inventing one", () => {
    expect(parseGoal("GOAL: do the thing\n\nsome context\n").doneWhen).toBeUndefined();
  });
});

describe("setting and state", () => {
  test("set writes GOAL.md and an active state with the parsed title", async () => {
    const repo = join(dir, "a");
    const res = await setGoal(repo, GOAL);
    expect(res.path).toBe(join(repo, GOAL_FILE));
    expect((await readGoal(repo))).toContain("GOAL: Make the drafter");
    const state = await readState(repo);
    expect(state!.status).toBe("active");
    expect(state!.runs).toBe(0);
    expect(state!.doneWhen).toContain("acceptance >= 2.0/step");
  });

  test("re-setting an active goal needs --force, and the error names it", async () => {
    const repo = join(dir, "b");
    await setGoal(repo, GOAL);
    await expect(setGoal(repo, `${GOAL}\nchanged\n`)).rejects.toThrow(/active goal already exists/);
    const forced = await setGoal(repo, `${GOAL}\nchanged\n`, { force: true });
    expect(forced.replacedActive).toBe(true);
  });

  test("setting the same goal again is idempotent, not a replacement", async () => {
    const repo = join(dir, "c");
    await setGoal(repo, GOAL);
    await recordRun(repo);
    await recordRun(repo);
    const again = await setGoal(repo, GOAL);
    expect(again.replacedActive).toBe(false);
    expect((await readState(repo))!.runs).toBe(2);
  });

  test("recordRun only counts while the goal is active", async () => {
    const repo = join(dir, "d");
    await setGoal(repo, GOAL);
    await markAchieved(repo, "measured 2.3 accepted/step");
    await recordRun(repo);
    expect((await readState(repo))!.runs).toBe(0);
  });

  test("an empty goal is refused", async () => {
    await expect(setGoal(join(dir, "e"), "   \n ")).rejects.toThrow(/empty/);
  });
});

describe("closing", () => {
  test("done records the evidence, the status, and one MEMORY.md line", async () => {
    const repo = join(dir, "f");
    await setGoal(repo, GOAL);
    const state = await markAchieved(repo, "2.3 accepted/step, HE 158/160");
    expect(state.status).toBe("achieved");
    expect(state.evidence).toContain("2.3");
    expect(await Bun.file(join(repo, GOAL_FILE)).text()).toContain("**ACHIEVED**");
    const memory = await Bun.file(join(repo, "MEMORY.md")).text();
    expect(memory).toContain("goal achieved");
    expect(memory).toContain("2.3 accepted/step, HE 158/160");
  });

  test("abandoned goes to dead ends, with the measurement that killed it", async () => {
    const repo = join(dir, "g");
    await setGoal(repo, GOAL);
    await markAchieved(repo, "acceptance stuck at 0.9 after two iterations", { status: "abandoned" });
    const memory = await Bun.file(join(repo, "MEMORY.md")).text();
    expect(memory).toContain("## Dead ends");
    expect(memory).toContain("0.9 after two iterations");
  });

  test("closing without a goal is an error; clear removes both files", async () => {
    const repo = join(dir, "h");
    await expect(markAchieved(repo, "nothing")).rejects.toThrow(/no goal/);
    await setGoal(repo, GOAL);
    expect(await clearGoal(repo)).toBe(true);
    expect(existsSync(join(repo, GOAL_FILE))).toBe(false);
    expect(existsSync(join(repo, GOAL_STATE))).toBe(false);
  });
});

describe("carrying it into a run", () => {
  test("the prompt block carries the goal, DONE WHEN and the standing orders", () => {
    const block = goalBlock(GOAL);
    expect(block).toContain("## Standing goal");
    expect(block).toContain("DONE WHEN:");
    expect(block).toContain("Do not stop at");
    expect(block).toContain("goal: <what it needs next>");
  });

  test("the block is bounded and says where the rest is", () => {
    const huge = `GOAL: big\n\nDONE WHEN: never\n\n${"x".repeat(20_000)}`;
    const block = goalBlock(huge, 400);
    // 400 of excerpt + 400 for DONE WHEN + ~700 of fixed standing orders.
    expect(block.length).toBeLessThan(1800);
    expect(block).toContain("truncated");
    expect(block).toContain(GOAL_FILE);
  });

  test("a goal with no DONE WHEN is called out instead of faked", () => {
    expect(goalBlock("GOAL: fuzzy\n\nmake it better\n")).toContain("no `DONE WHEN:`");
  });
});

describe("goals embedded in slices", () => {
  test("a slice that starts with GOAL: is the goal", () => {
    expect(goalFromSlice(`${GOAL}\n## Acceptance\n- x\n`)).toContain("GOAL: Make the drafter");
  });

  test("a ## Goal section is extracted", () => {
    const slice = "# 07 — tune\n\n**Status:** ready\n\n## Goal\n\n2.0 accepted/step on the code prompt.\n\n## Acceptance\n- x\n";
    const goal = goalFromSlice(slice);
    expect(goal).toContain("GOAL: 2.0 accepted/step on the code prompt.");
    expect(goal).not.toContain("## Acceptance");
  });

  test("an ordinary slice has no goal", () => {
    expect(goalFromSlice("# 08 — fix import\n\n**Status:** ready\n\n## Acceptance\n- builds\n")).toBeNull();
  });
});

describe("status line", () => {
  test("no goal reads as no goal, not as an empty success", () => {
    expect(summariseGoal(null, null)).toBe("no goal set");
  });

  test("status carries runs, done-when and evidence", async () => {
    const repo = join(dir, "i");
    await setGoal(repo, GOAL);
    await recordRun(repo);
    const line = summariseGoal(await readState(repo), await readGoal(repo));
    expect(line).toContain("active");
    expect(line).toContain("runs: 1");
    expect(line).toContain("done when:");
  });

  test("a fresh set does not report itself as hand-edited", async () => {
    const repo = join(dir, "k");
    await setGoal(repo, GOAL);
    expect(summariseGoal(await readState(repo), await readGoal(repo))).not.toContain("edited by hand");
  });

  test("a hand-edited GOAL.md is visible in status", async () => {
    const repo = join(dir, "j");
    await setGoal(repo, GOAL);
    await writeFile(join(repo, GOAL_FILE), `${GOAL}\nan extra paragraph\n`);
    expect(summariseGoal(await readState(repo), await readGoal(repo))).toContain("edited by hand");
  });
});
