/**
 * Adversarial review: a second opinion that reads the diff as text and must say merge or reject.
 *
 * The stub agent stands in for a model, so the parsing contract is tested without spending a turn.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingBranches, reviewPending, runReview, shouldReview } from "./review.ts";

let dir = "";
let repo = "";

const sh = async (cmd: string[]) => {
  const p = Bun.spawn(cmd, { cwd: repo, stdout: "pipe", stderr: "pipe" });
  const code = await p.exited;
  if (code !== 0) throw new Error(`git failed: ${cmd.join(" ")}`);
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbor-review-"));
  repo = join(dir, "repo");
  await Bun.write(join(repo, "a.txt"), "base\n");
  await sh(["git", "init", "-q", "-b", "main"]);
  await sh(["git", "config", "user.email", "t@t.invalid"]);
  await sh(["git", "config", "user.name", "t"]);
  await sh(["git", "add", "-A"]);
  await sh(["git", "commit", "-qm", "base"]);
  await sh(["git", "checkout", "-qb", "night/01-x"]);
  await Bun.write(join(repo, "a.txt"), "base\nfeature\n");
  await sh(["git", "commit", "-qam", "feature"]);
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const review = (script: string) =>
  runReview({ repo, base: "main", head: "night/01-x", sliceText: "add a feature line", agentCmd: script });

describe("adversarial review", () => {
  test("VERDICT: merge is a pass, and the reasons are parsed", async () => {
    const r = await review(`echo "VERDICT: merge"; echo "- scope is tight"; echo "- has a test"`);
    expect(r.verdict).toBe("merge");
    expect(r.reasons).toContain("scope is tight");
    expect(r.reasons).toContain("has a test");
  });

  test("VERDICT: reject is a rejection, whatever else it says", async () => {
    const r = await review(`printf "VERDICT: reject\\n- no test covers the new line\\n"`);
    expect(r.verdict).toBe("reject");
    expect(r.reasons.join(" ")).toContain("no test");
  });

  test("an answer with no verdict line is unparseable, not a pass", async () => {
    const r = await review(`echo "looks fine to me!"`);
    expect(r.verdict).toBe("unparseable");
    // The absence of a verdict must never be read as approval.
    expect(r.reasons.length).toBeGreaterThan(0);
  });

  test("reviewer output that is only shell noise does not become a reason", async () => {
    const r = await review(`echo "VERDICT: merge"; echo "/home/x/.profile: line 29: nope"`);
    expect(r.reasons.some((x) => x.includes(".profile"))).toBe(false);
  });

  test("a missing branch is reported, not thrown", async () => {
    const r = await runReview({ repo, base: "main", head: "no-such-branch", agentCmd: "true" });
    expect(r.verdict).toBe("unparseable");
    expect(r.reasons[0]).toContain("could not diff");
  });

  test("evidence is written for every verdict", async () => {
    const r = await review("echo 'VERDICT: merge'");
    expect(r.savedTo).toBeDefined();
    expect(await Bun.file(r.savedTo!).exists()).toBe(true);
  });
});

describe("reviewing the backlog", () => {
  test("reviews only unreviewed branches, and skips the ones already judged", async () => {
    const store = await mkdtemp(join(tmpdir(), "harbor-review-store-"));
    const prev = process.env.HARBOR_REVIEWS;
    process.env.HARBOR_REVIEWS = store;
    try {
      // One branch already has a verdict.
      await Bun.write(
        join(store, "2026-01-01T00-00-00-000Z-night-01-x.json"),
        JSON.stringify({ verdict: "merge", reasons: ["prior"], head: "night/01-x", base: "main", diffBytes: 1, truncated: false, agent: "stub", ms: 1 }),
      );

      const batch = await reviewPending({ repo, trunk: "main", agentCmd: `echo "VERDICT: merge"`, max: 5 });
      expect(batch).toEqual([]); // nothing left to review
    } finally {
      if (prev === undefined) delete process.env.HARBOR_REVIEWS;
      else process.env.HARBOR_REVIEWS = prev;
      await rm(store, { recursive: true, force: true });
    }
  });

  test("pendingBranches finds night/* ahead of trunk", async () => {
    const pending = await pendingBranches(repo, "main");
    expect(pending).toContain("night/01-x");
  });
});

describe("who gets reviewed", () => {
  test("code gets a reviewer by default — no recipe field required", () => {
    const d = shouldReview({ files: ["workflow/src/run.ts"] });
    expect(d.review).toBe(true);
    expect(d.why).toContain("code file");
  });

  test("docs and config alone do not spend a reviewer", () => {
    expect(shouldReview({ files: ["README.md", "docs/x.png", "package.json"] }).review).toBe(false);
  });

  test("a recipe can ask for docs to be reviewed anyway, or opt out of code", () => {
    expect(shouldReview({ recipeReview: true, files: ["README.md"] }).review).toBe(true);
    expect(shouldReview({ recipeReview: false, files: ["workflow/src/run.ts"] }).review).toBe(false);
  });

  test("--no-review beats code, --review beats docs", () => {
    expect(shouldReview({ disabled: true, files: ["a.ts"] }).review).toBe(false);
    expect(shouldReview({ force: true, files: ["README.md"] }).review).toBe(true);
  });

  test("an empty diff is not a review", () => {
    expect(shouldReview({ files: [] }).review).toBe(false);
  });

  test("extension-less scripts under src/ or scripts/ count as code", () => {
    expect(shouldReview({ files: ["scripts/measure"] }).review).toBe(true);
    expect(shouldReview({ files: ["Makefile"] }).review).toBe(false);
  });
});
