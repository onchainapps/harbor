/**
 * upgrade: local commits on `main` must not block reaching origin/main when nothing conflicts (issue #34).
 *
 * A bare remote and a second clone stand in for "upstream moved ahead". Each test gets its own repo so the
 * divergence scenarios cannot leak into each other.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upgradeRepo } from "./upgrade.ts";

const roots: string[] = [];

const sh = async (cwd: string, cmd: string[]): Promise<string> => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const out = `${await new Response(p.stdout).text()}${await new Response(p.stderr).text()}`.trim();
  if ((await p.exited) !== 0) throw new Error(`failed: ${cmd.join(" ")} (${cwd}): ${out}`);
  return out;
};

const commit = async (repo: string, message: string) => {
  await sh(repo, ["git", "add", "-A"]);
  await sh(repo, ["git", "commit", "-qm", message]);
};

/** A repo with origin pointing at a bare remote, plus an upstream clone that can push new commits. */
async function makeRepo() {
  const base = await mkdtemp(join(tmpdir(), "harbor-upgrade-"));
  roots.push(base);
  const remote = join(base, "remote.git");
  const repo = join(base, "repo");
  const upstream = join(base, "upstream");

  await sh(base, ["git", "init", "-q", "--bare", remote]);
  await sh(base, ["git", "init", "-q", "-b", "main", repo]);
  await sh(repo, ["git", "config", "user.email", "t@t.invalid"]);
  await sh(repo, ["git", "config", "user.name", "t"]);
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(join(repo, "workflow/recipes"), { recursive: true });
  await writeFile(join(repo, "base.txt"), "base\n");
  await writeFile(join(repo, "shared.txt"), "one\n");
  await commit(repo, "base");
  await sh(repo, ["git", "remote", "add", "origin", remote]);
  await sh(repo, ["git", "push", "-q", "-u", "origin", "main"]);

  await sh(base, ["git", "clone", "-q", "-b", "main", remote, upstream]);
  await sh(upstream, ["git", "config", "user.email", "u@u.invalid"]);
  await sh(upstream, ["git", "config", "user.name", "u"]);

  return { base, remote, repo, upstream };
}

async function commitUpstream(upstream: string, file: string, body: string, message: string) {
  await mkdir(join(upstream, file, ".."), { recursive: true });
  await writeFile(join(upstream, file), body);
  await commit(upstream, message);
  await sh(upstream, ["git", "push", "-q", "origin", "main"]);
}

afterAll(async () => {
  for (const d of roots) await rm(d, { recursive: true, force: true });
});

describe("upgrade", () => {
  test("is a no-op when origin/main has not moved", async () => {
    const { repo } = await makeRepo();
    const r = await upgradeRepo(repo);
    expect(r.status).toBe("up-to-date");
    expect(r.behind).toBe(0);
    expect(r.lines.join("\n")).toContain("up to date");
  });

  test("fast-forwards when there are no local commits", async () => {
    const { repo, upstream } = await makeRepo();
    await commitUpstream(upstream, "src/up.ts", "export const up = 1;\n", "upstream feature");

    const r = await upgradeRepo(repo);
    expect(r.status).toBe("fast-forwarded");
    expect(r.behind).toBe(1);
    expect(existsSync(join(repo, "src/up.ts"))).toBe(true);
    expect(await Bun.file(join(repo, "src/up.ts")).text()).toContain("up = 1");
  });

  test("rebases local commits onto a disjoint upstream commit and keeps untracked files", async () => {
    const { repo, upstream } = await makeRepo();
    // Local commit touching a custom recipe, exactly the reported case.
    await writeFile(join(repo, "workflow/recipes/radiance-1214-hip.json"), '{ "name": "radiance" }\n');
    await commit(repo, "local: custom radiance recipe");
    await writeFile(join(repo, "notes.tmp"), "untracked\n");

    await commitUpstream(upstream, "src/up.ts", "export const up = 1;\n", "upstream feature");

    const r = await upgradeRepo(repo);
    expect(r.status).toBe("rebased");
    expect(r.behind).toBe(1);
    expect(r.ahead).toBe(1);
    // Both sides survive.
    expect(await Bun.file(join(repo, "src/up.ts")).text()).toContain("up = 1");
    expect(await Bun.file(join(repo, "workflow/recipes/radiance-1214-hip.json")).text()).toContain("radiance");
    expect(existsSync(join(repo, "notes.tmp"))).toBe(true);

    const log = await sh(repo, ["git", "log", "--format=%s", "-3"]);
    expect(log).toContain("local: custom radiance recipe");
    expect(log).toContain("upstream feature");
    const status = await sh(repo, ["git", "status", "--porcelain", "--untracked-files=no"]);
    expect(status).toBe("");
  });

  test("a real conflict stops with the rebase left in place for manual resolution", async () => {
    const { repo, upstream } = await makeRepo();
    await writeFile(join(repo, "shared.txt"), "local\n");
    await commit(repo, "local edit");
    const localSha = (await sh(repo, ["git", "rev-parse", "--short", "main"])).trim();

    await commitUpstream(upstream, "shared.txt", "upstream\n", "upstream edit");

    const r = await upgradeRepo(repo);
    expect(r.status).toBe("conflict");
    const text = r.lines.join("\n");
    expect(text).toContain("conflict");
    expect(text).toContain("rebase --continue");
    expect(text).toContain("rebase --abort");
    // The rebase is mid-flight: not aborted, not half-finished — the local branch ref still points at the old
    // commit so nothing is lost while the human resolves.
    const gitDir = (await sh(repo, ["git", "rev-parse", "--git-path", "rebase-merge"])).trim();
    expect(existsSync(join(repo, gitDir))).toBe(true);
    expect((await sh(repo, ["git", "rev-parse", "--short", "main"])).trim()).toBe(localSha);
  });

  test("a dirty tracked worktree refuses before starting a rebase", async () => {
    const { repo, upstream } = await makeRepo();
    await writeFile(join(repo, "workflow/recipes/custom.json"), "{}\n");
    await commit(repo, "local recipe");
    const localSha = (await sh(repo, ["git", "rev-parse", "--short", "main"])).trim();

    await commitUpstream(upstream, "src/up.ts", "export const up = 1;\n", "upstream feature");
    await writeFile(join(repo, "base.txt"), "dirty\n"); // tracked, uncommitted

    const r = await upgradeRepo(repo);
    expect(r.status).toBe("refused");
    const text = r.lines.join("\n");
    expect(text).toContain("dirty");
    expect(text).toContain("git -C");
    expect(text).toContain("rebase origin/main");
    expect(existsSync(join(repo, ".git", "rebase-merge"))).toBe(false);
    expect((await sh(repo, ["git", "rev-parse", "--short", "main"])).trim()).toBe(localSha);
  });

  test("the CLI upgrades a diverged --repo path and exits 0", async () => {
    const { repo, upstream } = await makeRepo();
    await writeFile(join(repo, "workflow/recipes/custom.json"), "{}\n");
    await commit(repo, "local recipe");
    await commitUpstream(upstream, "src/up.ts", "export const up = 1;\n", "upstream feature");

    const cli = Bun.spawn(["bun", join(import.meta.dir, "upgrade.ts"), "--repo", repo], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = `${await new Response(cli.stdout).text()}${await new Response(cli.stderr).text()}`;
    const code = await cli.exited;
    expect(code).toBe(0);
    expect(out).toContain("rebasing local commits");
    expect(existsSync(join(repo, "src/up.ts"))).toBe(true);
  });
});
