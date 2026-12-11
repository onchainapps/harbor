/**
 * Salvage: a dirty tree becomes a wip branch *and* a patch that survives the worktree.
 *
 * The tests clone the patch onto a fresh copy of the base, because "a branch exists" is not the property that was
 * missing when the CED work was lost — "the changes can be re-applied somewhere else" is.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeWorktree, salvage, worktreeIsDirty } from "./salvage.ts";

let root = "";
let repo = "";
let patches = "";

const sh = async (cwd: string, args: string[]): Promise<string> => {
  const p = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" });
  const out = `${await new Response(p.stdout).text()}${await new Response(p.stderr).text()}`.trim();
  if ((await p.exited) !== 0) throw new Error(`${args.join(" ")} failed: ${out}`);
  return out;
};

const commitFile = async (name: string, body: string, msg: string) => {
  await writeFile(join(repo, name), body);
  await sh(repo, ["git", "add", "-A"]);
  await sh(repo, ["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", msg]);
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "harbor-salvage-"));
  repo = join(root, "repo");
  patches = join(root, "patches");
  await sh(root, ["git", "init", "-q", "-b", "main", repo]);
  await mkdir(join(repo, "src"), { recursive: true });
  await commitFile("src/a.ts", "export const a = 1;\n", "base");
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe("salvage", () => {
  test("a clean tree is a no-op, exit-path zero, no branch", async () => {
    const res = await salvage(repo, { patchDir: patches });
    expect(res.status).toBe("clean");
    const branches = await sh(repo, ["git", "branch", "--list", "wip/*"]);
    expect(branches.trim()).toBe("");
  });

  test("a dirty tree is committed to wip/*, the tree goes clean, and a patch reproduces it elsewhere", async () => {
    await writeFile(join(repo, "src/a.ts"), "export const a = 2;\n");
    await writeFile(join(repo, "src/new-file.ts"), "export const b = 3;\n");
    expect(worktreeIsDirty(repo)).toBe(true);

    const res = await salvage(repo, { slug: "ced-split", patchDir: patches });
    expect(res.status).toBe("saved");
    expect(res.branch).toMatch(/^wip\/\d{8}T\d{6}Z-ced-split$/);
    expect(res.sha).toMatch(/^[0-9a-f]{7,}$/);
    expect(res.files).toBe(2);
    expect(worktreeIsDirty(repo)).toBe(false);
    expect(existsSync(res.patch!)).toBe(true);

    // The property that matters: apply the patch to a fresh clone of the base and get the same content back.
    const clone = join(root, "clone");
    await sh(root, ["git", "clone", "-q", repo, clone]);
    await sh(clone, ["git", "checkout", "-q", "main"]);
    await sh(clone, ["git", "apply", "--check", res.patch!]);
    await sh(clone, ["git", "apply", res.patch!]);
    expect(await Bun.file(join(clone, "src/a.ts")).text()).toContain("a = 2");
    expect(await Bun.file(join(clone, "src/new-file.ts")).text()).toContain("b = 3");
  });

  test("a same-second second salvage does not overwrite the first branch", async () => {
    const now = new Date("2026-12-09T12:00:00Z");
    await writeFile(join(repo, "one.txt"), "1\n");
    const first = await salvage(repo, { slug: "collide", patchDir: patches, now });
    await writeFile(join(repo, "two.txt"), "2\n");
    const second = await salvage(repo, { slug: "collide", patchDir: patches, now });

    expect(first.branch).toBe("wip/20261209T120000Z-collide");
    expect(second.branch).toBe("wip/20261209T120000Z-collide-2");
    // Both refs survive.
    const branches = await sh(repo, ["git", "branch", "--list", "wip/*collide*"]);
    expect(branches).toContain("wip/20261209T120000Z-collide\n");
    expect(branches).toContain("wip/20261209T120000Z-collide-2");
  });

  test("a non-repo is refused", async () => {
    await expect(salvage(join(root, "nope"), { patchDir: patches })).rejects.toThrow(/not a git repo/);
  });
});

describe("worktree guard", () => {
  test("a dirty worktree is not removed; --discard is the explicit override", async () => {
    const wt = join(root, "wt");
    await sh(repo, ["git", "worktree", "add", "-q", "-b", "night/x", wt, "main"]);
    await writeFile(join(wt, "unsaved.txt"), "precious\n");

    const refused = removeWorktree(repo, wt);
    expect(refused.removed).toBe(false);
    expect(refused.reason).toContain("dirty");
    expect(refused.dirtyFiles?.join(" ")).toContain("unsaved.txt");
    expect(existsSync(wt)).toBe(true);

    const forced = removeWorktree(repo, wt, { discard: true });
    expect(forced.removed).toBe(true);
    expect(existsSync(wt)).toBe(false);
  });
});
