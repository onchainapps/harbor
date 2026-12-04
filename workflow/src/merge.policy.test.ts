/**
 * Merge policy: a branch a reviewer rejected must not be merged by the drain, however green the gate is.
 *
 * Runs the real `merge.ts` against a real repo. HARBOR_REVIEWS points the review store at a temp dir so the test
 * cannot pollute (or be polluted by) the operator's records.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MERGE = new URL("./merge.ts", import.meta.url).pathname;

let base = "";
let repo = "";
let reviews = "";
let gate = "";

const sh = async (cmd: string[], cwd: string) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if ((await p.exited) !== 0) throw new Error(`failed: ${cmd.join(" ")}`);
};

const git = (args: string[]) => sh(["git", ...args], repo);

const review = (head: string, verdict: string) =>
  writeFile(
    join(reviews, `${new Date().toISOString().replace(/[:.]/g, "-")}-${head.replace(/\W/g, "-")}.json`),
    JSON.stringify({ verdict, reasons: ["test"], head, base: "main", diffBytes: 0, truncated: false, agent: "stub", ms: 1 }),
  );

const merge = (extra: string[] = []) => {
  const p = Bun.spawn(["bun", MERGE, "--repo", repo, "--gate", gate, ...extra], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HARBOR_REVIEWS: reviews },
  });
  return p.exited.then(async (code) => ({ code, out: `${await new Response(p.stdout).text()}` }));
};

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "harbor-policy-"));
  repo = join(base, "repo");
  reviews = join(base, "reviews");
  gate = join(base, "gate.json");
  await writeFile(gate, JSON.stringify({ name: "policy-gate", repo, steps: [{ id: "ok", cmd: "true" }] }));

  await mkdir(repo, { recursive: true });
  await mkdir(reviews, { recursive: true });
  await writeFile(join(repo, "a.txt"), "base\n");
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "t@t.invalid"]);
  await git(["config", "user.name", "t"]);
  await git(["add", "-A"]);
  await git(["commit", "-qm", "base"]);
  for (const b of ["ok", "bad"]) {
    await git(["checkout", "-q", "-b", `night/${b}`, "main"]);
    await writeFile(join(repo, `${b}.txt`), `${b}\n`);
    await git(["add", "-A"]);
    await git(["commit", "-qm", `${b} work`]);
  }
  await git(["checkout", "-q", "main"]);
  await git(["config", "extensions.worktreeConfig", "true"]).catch(() => {});
});

afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

describe("merge policy", () => {
  test("unreviewed branches are parked, not merged, and it is not an error", async () => {
    const r = await merge();
    expect(r.code).toBe(0);
    expect(r.out).toContain("not reviewed");
    expect(await Bun.file(join(repo, "ok.txt")).exists()).toBe(false);
  });

  test("reviewed-merge goes in; reviewed-reject stays out", async () => {
    await review("night/ok", "merge");
    await review("night/bad", "reject");
    const r = await merge();
    expect(r.code).toBe(0);
    expect(r.out).toContain("merging night/ok");
    expect(r.out).toContain("review said reject");
    expect(await Bun.file(join(repo, "ok.txt")).exists()).toBe(true);
    expect(await Bun.file(join(repo, "bad.txt")).exists()).toBe(false);
  });

  test("--policy gated merges on the gate alone", async () => {
    const r = await merge(["--policy", "gated"]);
    expect(r.code).toBe(0);
    expect(await Bun.file(join(repo, "bad.txt")).exists()).toBe(true);
  });
});
