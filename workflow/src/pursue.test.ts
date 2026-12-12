/**
 * The goal engine: checks decide, slices are the unit of work, the budget is the backstop.
 *
 * No model calls here on purpose. The property under test is that "done" comes from a command that exited 0 — and
 * that everything else (empty queue, failing run, budget) stops with a named reason instead of looping.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checksOf, readState, setGoal } from "./goal.ts";
import { eligibleSlices, pursue, runCheck } from "./pursue.ts";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbor-pursue-"));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const GOAL = (check: string) => `GOAL: make the thing pass

CONTEXT:
- measured numbers here

CHECK: ${check}

DONE WHEN: the check exits zero.
`;

describe("check parsing", () => {
  test("CHECK: lines and a ## Checks block, deduped", () => {
    const text = `GOAL: x\n\nCHECK: bun test\n\n## Checks\n- \`bun run measure\`\n- scripts/eval.sh --min 2.0\n- bun test\n`;
    expect(checksOf(text)).toEqual(["bun test", "bun run measure", "scripts/eval.sh --min 2.0"]);
  });

  test("a goal with no checks yields none", () => {
    expect(checksOf("GOAL: vibes\n\nDONE WHEN: it feels good\n")).toEqual([]);
  });
});

describe("running one check", () => {
  test("captures exit code, timing and a bounded tail", async () => {
    const ok = await runCheck(dir, "echo hello && true");
    expect(ok.exit).toBe(0);
    expect(ok.tail).toContain("hello");
    const bad = await runCheck(dir, "echo nope >&2; exit 3");
    expect(bad.exit).toBe(3);
    expect(bad.tail).toContain("nope");
  });
});

describe("pursuing", () => {
  test("a failing check runs slices until it passes, then closes the goal", async () => {
    const repo = join(dir, "a");
    await setGoal(repo, GOAL("test -f done.txt"));
    const r = await pursue({
      repo,
      maxRuns: 4,
      log: () => {},
      nextSlices: async () => [join(repo, "tasks/01-x.md")],
      runSlice: async () => {
        await writeFile(join(repo, "done.txt"), "ok\n");
        return 0;
      },
    });
    expect(r.status).toBe("done");
    expect(r.reason).toBe("met");
    expect(r.runs).toBe(1);
    expect((await readState(repo))!.status).toBe("achieved");
    expect(await Bun.file(join(repo, "MEMORY.md")).text()).toContain("goal achieved");
  });

  test("an already-passing check costs nothing and closes immediately", async () => {
    const repo = join(dir, "b");
    await writeFile(join(repo, "..", "b-done"), "").catch(() => {});
    await setGoal(repo, GOAL("true"));
    const r = await pursue({ repo, maxRuns: 3, log: () => {}, runSlice: async () => 0, nextSlices: async () => [] });
    expect(r.status).toBe("done");
    expect(r.runs).toBe(0);
  });

  test("budget exhaustion stops with the failing check named, and leaves the goal active", async () => {
    const repo = join(dir, "c");
    await setGoal(repo, GOAL("false"));
    let calls = 0;
    const r = await pursue({
      repo,
      maxRuns: 3,
      maxStalled: 99, // this test is about the budget, not the stall detector
      log: () => {},
      nextSlices: async () => [join(repo, "tasks/01-x.md")],
      runSlice: async () => {
        calls++;
        return 0;
      },
    });
    expect(r.status).toBe("stopped");
    expect(r.reason).toBe("budget");
    expect(r.runs).toBe(3);
    expect(calls).toBe(3);
    expect(r.message).toContain("`false`");
    expect((await readState(repo))!.status).toBe("active");
    expect(await Bun.file(join(repo, "MEMORY.md")).text()).toContain("budget exhausted");
  });

  test("no check moving for N runs stops as stalled, before the budget is spent", async () => {
    const repo = join(dir, "stall");
    await setGoal(repo, GOAL("false"));
    let calls = 0;
    const r = await pursue({
      repo,
      maxRuns: 10,
      maxStalled: 2,
      log: () => {},
      nextSlices: async () => [join(repo, "tasks/01-x.md")],
      runSlice: async () => {
        calls++;
        return 0;
      },
    });
    expect(r.reason).toBe("stalled");
    expect(calls).toBe(1); // stopped before a second run
    expect(r.message).toContain("no check moved");
  });

  test("a slice that names no unmet check is refused as direction drift", async () => {
    const repo = join(dir, "drift");
    await setGoal(repo, GOAL("test -f done.txt"));
    const slice = join(repo, "tasks/01-x.md");
    await mkdir(dirname(slice), { recursive: true });
    await writeFile(slice, "# 01 — unrelated\n\n**Status:** ready\n\n## Acceptance\n\n- x\n\n## Files\n\n- `a.ts`\n");
    const r = await pursue({
      repo,
      maxRuns: 2,
      log: () => {},
      nextSlices: async () => [slice],
      runSlice: async () => 0,
    });
    expect(r.reason).toBe("no-advance");
    expect(r.message).toContain("unmet check");
  });

  test("a slice that names the unmet check is picked, and a detour is allowed only if asked", async () => {
    const repo = join(dir, "advance");
    await setGoal(repo, GOAL("test -f done.txt"));
    const slice = join(repo, "tasks/01-x.md");
    await mkdir(dirname(slice), { recursive: true });
    await writeFile(
      slice,
      "# 01 — the step\n\n**Status:** ready\n\n**Advances:** test -f done.txt\n\n## Acceptance\n\n- x\n\n## Files\n\n- `a.ts`\n",
    );
    let calls = 0;
    const r = await pursue({
      repo,
      maxRuns: 1,
      log: () => {},
      nextSlices: async () => [slice],
      runSlice: async () => {
        calls++;
        return 0;
      },
    });
    expect(calls).toBe(1);
    expect(r.reason).toBe("budget");
  });

  test("an empty queue stops instead of spinning", async () => {
    const repo = join(dir, "d");
    await setGoal(repo, GOAL("false"));
    const r = await pursue({ repo, maxRuns: 3, log: () => {}, nextSlices: async () => [], runSlice: async () => 0 });
    expect(r.reason).toBe("no-queue");
    expect(r.runs).toBe(0);
  });

  test("a slice whose gate failed stops the goal — it does not spend the budget on a red tree", async () => {
    const repo = join(dir, "e");
    await setGoal(repo, GOAL("false"));
    const r = await pursue({
      repo,
      maxRuns: 3,
      log: () => {},
      nextSlices: async () => [join(repo, "tasks/01-x.md")],
      runSlice: async () => 1,
    });
    expect(r.reason).toBe("run-failed");
    expect(r.runs).toBe(1);
  });

  test("a green run that ended dirty stops the loop instead of building on unsaved work", async () => {
    const repo = join(dir, "e2");
    await setGoal(repo, GOAL("false"));
    const r = await pursue({
      repo,
      maxRuns: 3,
      log: () => {},
      nextSlices: async () => [join(repo, "tasks/01-x.md")],
      runSlice: async () => 0,
      statusOfLastRun: async () => "dirty",
    });
    expect(r.reason).toBe("dirty");
    expect(r.runs).toBe(1);
    expect(r.message).toContain("salvaged");
  });

  test("a goal with no checks is refused, not guessed at", async () => {
    const repo = join(dir, "f");
    await setGoal(repo, "GOAL: vague\n\nDONE WHEN: it looks right\n");
    const r = await pursue({ repo, log: () => {} });
    expect(r.reason).toBe("no-checks");
    expect(r.message).toContain("CHECK:");
  });

  test("no goal at all is a named stop", async () => {
    const r = await pursue({ repo: join(dir, "g"), log: () => {} });
    expect(r.reason).toBe("no-goal");
  });

  test("after the goal is achieved, pursuing again refuses to work", async () => {
    const repo = join(dir, "h");
    await setGoal(repo, GOAL("true"));
    await pursue({ repo, log: () => {} });
    const again = await pursue({ repo, log: () => {} });
    expect(again.reason).toBe("no-goal");
    expect(again.message).toContain("achieved");
  });
});

describe("queue selection", () => {
  test("reads the same eligibility rules as intake: ready + acceptance + files", async () => {
    const repo = join(dir, "queue");
    const tasks = join(repo, "tasks");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(tasks, { recursive: true });
    await writeFile(
      join(tasks, "01-good.md"),
      "# 01 — good\n\n**Status:** ready\n**Size:** S\n\n## Acceptance\n\n- it works\n\n## Files\n\n- `src/a.ts`\n",
    );
    await writeFile(join(tasks, "02-draft.md"), "# 02 — draft\n\n**Status:** ready\n\n## Acceptance\n\n- x\n");
    const list = await eligibleSlices(repo);
    expect(list.map((p) => p.split("/").pop())).toEqual(["01-good.md"]);
  });
});
