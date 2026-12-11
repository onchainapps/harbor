/**
 * `watch --goal` shares the pursue engine. One scheduler, two policies: the default picks a slice, `--goal` advances
 * the standing goal by one budget unit per cycle.
 *
 * The loop itself refuses to start on an unarmed repo, so this tests the shared step rather than the CLI.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setGoal } from "./goal.ts";
import { goalStep } from "./watch.ts";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbor-watch-goal-"));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("goal step", () => {
  test("an already-satisfied goal ends the loop without spending a run", async () => {
    const repo = join(dir, "met");
    await setGoal(repo, "GOAL: done already\n\nCHECK: true\n\nDONE WHEN: the check passes.\n");
    const res = await goalStep({ repo, log: () => {} });
    expect(res.status).toBe("done");
    expect(res.reason).toBe("met");
    expect(res.runs).toBe(0);
  });

  test("a goal with no checks stops with a reason instead of guessing", async () => {
    const repo = join(dir, "nochecks");
    await setGoal(repo, "GOAL: vague\n\nDONE WHEN: it looks right\n");
    const res = await goalStep({ repo, log: () => {} });
    expect(res.status).toBe("stopped");
    expect(res.reason).toBe("no-checks");
  });

  test("a failing check with an empty queue stops instead of spinning", async () => {
    const repo = join(dir, "empty");
    await setGoal(repo, "GOAL: blocked\n\nCHECK: false\n\nDONE WHEN: never.\n");
    const res = await goalStep({ repo, log: () => {} });
    expect(res.reason).toBe("no-queue");
    expect(res.runs).toBe(0);
  });

  test("no goal is a named stop, not a crash", async () => {
    const res = await goalStep({ repo: join(dir, "none"), log: () => {} });
    expect(res.reason).toBe("no-goal");
  });
});
