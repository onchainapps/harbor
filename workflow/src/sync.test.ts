/**
 * sync: harbor must learn that a PR was merged in the forge, not only when it merges itself.
 *
 * A bare remote and a second clone stand in for "a human clicked Merge on GitHub".
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncRepo } from "./sync.ts";

let base = "";
let repo = "";
let remote = "";

const sh = async (cwd: string, cmd: string[]) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if ((await p.exited) !== 0) throw new Error(`failed: ${cmd.join(" ")} in ${cwd}`);
};

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "harbor-sync-"));
  remote = join(base, "remote.git");
  repo = join(base, "repo");
  const human = join(base, "human");

  await sh(base, ["git", "init", "-q", "--bare", remote]);
  await sh(base, ["git", "clone", "-q", remote, repo]);
  await mkdir(join(repo, "tasks"), { recursive: true });
  await writeFile(join(repo, "tasks", "01-x.md"), "# 01-x\n\n**Status:** ready\n**Size:** S\n");
  await writeFile(join(repo, "a.txt"), "base\n");
  await sh(repo, ["git", "config", "user.email", "t@t.invalid"]);
  await sh(repo, ["git", "config", "user.name", "t"]);
  await sh(repo, ["git", "add", "-A"]);
  await sh(repo, ["git", "commit", "-qm", "base"]);
  await sh(repo, ["git", "branch", "-M", "main"]);
  await sh(repo, ["git", "push", "-q", "-u", "origin", "main"]);

  // the loop's branch
  await sh(repo, ["git", "checkout", "-qb", "night/01-x"]);
  await writeFile(join(repo, "x.txt"), "work\n");
  await sh(repo, ["git", "add", "-A"]);
  await sh(repo, ["git", "commit", "-qm", "slice work"]);
  await sh(repo, ["git", "push", "-q", "-u", "origin", "night/01-x"]);
  await sh(repo, ["git", "checkout", "-q", "main"]);

  // a human merges the PR in the forge
  await sh(base, ["git", "clone", "-q", remote, human]);
  await sh(human, ["git", "config", "user.email", "h@h.invalid"]);
  await sh(human, ["git", "config", "user.name", "h"]);
  await sh(human, ["git", "checkout", "-q", "main"]);
  await sh(human, ["git", "merge", "-q", "--no-ff", "origin/night/01-x", "-m", "Merge pull request #1"]);
  await sh(human, ["git", "push", "-q", "origin", "main"]);
});

afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

describe("sync", () => {
  test("detects a branch merged upstream and closes the slice", async () => {
    const r = await syncRepo({ repo, trunk: "main" });
    expect(r.fetched).toBe(true);
    expect(r.reference).toBe("origin/main");
    expect(r.landedElsewhere.map((x) => x.branch)).toContain("night/01-x");

    const task = await Bun.file(join(repo, "tasks", "01-x.md")).text();
    expect(task).toContain("**Status:** done");
  });

  test("is idempotent: a second sync changes nothing", async () => {
    const before = (await Bun.file(join(repo, "tasks", "01-x.md")).text()).trim();
    const r = await syncRepo({ repo, trunk: "main" });
    const after = (await Bun.file(join(repo, "tasks", "01-x.md")).text()).trim();
    expect(after).toBe(before);
    // Reported again (it is still an ancestor), but it must not re-close anything.
    expect(r.landedElsewhere[0]!.markedDone).toBe(false);
  });

  test("a branch that is not merged stays open", async () => {
    await sh(repo, ["git", "checkout", "-qb", "night/02-y", "main"]);
    await writeFile(join(repo, "y.txt"), "more\n");
    await sh(repo, ["git", "add", "-A"]);
    await sh(repo, ["git", "commit", "-qm", "unmerged"]);
    await sh(repo, ["git", "checkout", "-q", "main"]);

    const r = await syncRepo({ repo, trunk: "main" });
    expect(r.stillOpen).toContain("night/02-y");
    expect(r.landedElsewhere.map((x) => x.branch)).not.toContain("night/02-y");
  });
});
