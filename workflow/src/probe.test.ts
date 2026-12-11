/**
 * Captured measurements and golden probes — the two things issue #4 asked the gate to be able to say.
 *
 * The gate records the number and compares the file; it never decides whether 1.2x is enough. That policy lives in a
 * script whose diff a human can read.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureMetrics, compareGolden } from "./probe.ts";
import type { Step } from "./recipe.ts";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbor-probe-"));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("capture", () => {
  test("named groups become the metric names", () => {
    const out = captureMetrics("spec5_toks_per_s=(?<spec5>[0-9.]+)", "x\nspec5_toks_per_s=61.2\ny");
    expect(out).toEqual({ spec5: 61.2 });
  });

  test("a bare group is named from the text before '='", () => {
    const out = captureMetrics("spec0_toks_per_s=([0-9.]+)", "spec0_toks_per_s=63.1\n");
    expect(out).toEqual({ spec0_toks_per_s: 63.1 });
  });

  test("every match is collected, last wins for repeats", () => {
    const out = captureMetrics("step_(?<n>\\d+)=(?<v>[0-9.]+)", "step_1=2\nstep_2=3.5");
    expect(out).toEqual({ n: 2, v: 3.5 });
  });

  test("no match is an empty record, not an error", () => {
    expect(captureMetrics("nope=(?<x>\\d+)", "nothing here")).toEqual({});
  });

  test("an invalid regex is a named error", () => {
    expect(() => captureMetrics("([", "x")).toThrow(/not a valid regex/);
  });
});

describe("golden probe", () => {
  const step = (over: Partial<Step> = {}): Step => ({ id: "p", cmd: "true", ...over });

  test("exact bytes: equal passes, one byte differs fails", async () => {
    const repo = join(dir, "exact");
    await writeFile(join(repo, "..", "noop"), "").catch(() => {});
    await Bun.write(join(repo, "out.bin"), "abcd");
    await Bun.write(join(repo, "golden.bin"), "abcd");
    expect((await compareGolden(repo, step({ probe: "out.bin", golden: "golden.bin" }))).ok).toBe(true);
    await Bun.write(join(repo, "out.bin"), "abce");
    const bad = await compareGolden(repo, step({ probe: "out.bin", golden: "golden.bin" }));
    expect(bad.ok).toBe(false);
    expect(bad.detail).toContain("bytes differ");
  });

  test("tolerance compares numbers relatively, and a tolerance that is too tight fails", async () => {
    const repo = join(dir, "tol");
    await Bun.write(join(repo, "golden.txt"), "1.0 2.0 3.0\n");
    await Bun.write(join(repo, "out.txt"), "1.001 2.002 2.999\n");
    const loose = await compareGolden(repo, step({ probe: "out.txt", golden: "golden.txt", tol: "1e-2" }));
    expect(loose.ok).toBe(true);
    expect(loose.detail).toContain("3 values");
    const tight = await compareGolden(repo, step({ probe: "out.txt", golden: "golden.txt", tol: "1e-6" }));
    expect(tight.ok).toBe(false);
  });

  test("a different number count is a failure even with a loose tolerance", async () => {
    const repo = join(dir, "count");
    await Bun.write(join(repo, "golden.txt"), "1 2 3");
    await Bun.write(join(repo, "out.txt"), "1 2");
    const r = await compareGolden(repo, step({ probe: "out.txt", golden: "golden.txt", tol: "1" }));
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("count differs");
  });

  test("a missing golden is a failure that names how to accept one", async () => {
    const repo = join(dir, "missing");
    await Bun.write(join(repo, "out.txt"), "1");
    const r = await compareGolden(repo, step({ probe: "out.txt", golden: "golden.txt" }));
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("HARBOR_UPDATE_GOLDEN=1");
  });

  test("a probe the step never produced is a failure", async () => {
    const repo = join(dir, "nofile");
    const r = await compareGolden(repo, step({ probe: "out.txt", golden: "golden.txt" }));
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("not produced");
  });

  test("HARBOR_UPDATE_GOLDEN=1 accepts the probe as the new golden", async () => {
    const repo = join(dir, "update");
    await Bun.write(join(repo, "out.txt"), "9 9 9");
    process.env.HARBOR_UPDATE_GOLDEN = "1";
    try {
      const r = await compareGolden(repo, step({ probe: "out.txt", golden: "gate/goldens/x.txt" }));
      expect(r.ok).toBe(true);
      expect(await Bun.file(join(repo, "gate/goldens/x.txt")).text()).toBe("9 9 9");
    } finally {
      delete process.env.HARBOR_UPDATE_GOLDEN;
    }
  });
});
