#!/usr/bin/env bun
/**
 * salvage.ts — never lose an uncommitted tree.
 *
 * Harbor covers work that goes through a slice. It did not cover the case that actually lost code: a 1.44x bit-exact
 * prefill speedup, written as uncommitted edits in a scratch worktree, wiped by a rebuild. No branch, no stash, no
 * patch. Only the notes survived.
 *
 * So: a dirty tree can be committed to a throwaway `wip/*` branch *and* exported as a patch, in one verb. The branch is
 * for the next session; the patch is the belt-and-braces copy that survives `git worktree prune`, a `rm -rf`, or a
 * rebuilt checkout.
 *
 *   harbor salvage --repo <tree> [--slug name]
 *
 * Exit 0 saved or clean, 1 error, 2 usage.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");

export interface SalvageResult {
  status: "clean" | "saved";
  branch?: string;
  sha?: string;
  patch?: string;
  files?: number;
}

function git(cwd: string, args: string[]): { code: number; out: string } {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: `${p.stdout.toString()}${p.stderr.toString()}`.trim() };
}

export function worktreeIsDirty(path: string): boolean {
  return git(path, ["status", "--porcelain"]).out.length > 0;
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function timestamp(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/**
 * Commit a dirty tree to `wip/<ts>-<slug>` and export it as a patch.
 *
 * A clean tree is a no-op with exit 0: `salvage` is safe to call from `doctor`, from a worktree guard, or by hand.
 * Nothing is pushed and no existing branch is touched; a same-second collision gets a `-2` suffix.
 */
export async function salvage(
  repoPath: string,
  opts: { slug?: string; patchDir?: string; now?: Date; base?: string } = {},
): Promise<SalvageResult> {
  const repo = resolve(repoPath);
  if (!existsSync(join(repo, ".git"))) throw new Error(`not a git repo: ${repo}`);

  const dirty = git(repo, ["status", "--porcelain"]).out;
  if (!dirty) return { status: "clean" };

  const files = dirty.split("\n").filter(Boolean).length;
  const base = opts.base ?? git(repo, ["rev-parse", "--short", "HEAD"]).out;
  const slug = slugify(opts.slug ?? basename(repo)) || "tree";
  const ts = timestamp(opts.now);

  // Never touch an existing branch: same-second collisions get -2, -3, …
  let branch = `wip/${ts}-${slug}`;
  for (let n = 2; git(repo, ["rev-parse", "--verify", "--quiet", branch]).code === 0; n++) {
    branch = `wip/${ts}-${slug}-${n}`;
  }

  const co = git(repo, ["checkout", "-q", "-b", branch]);
  if (co.code !== 0) throw new Error(`could not create ${branch}: ${co.out}`);

  git(repo, ["add", "-A"]);
  const commit = git(repo, [
    "-c",
    "user.name=harbor-salvage",
    "-c",
    "user.email=salvage@agent.local",
    "commit",
    "-q",
    "-m",
    `wip: salvage ${files} file(s) from ${repo}`,
  ]);
  if (commit.code !== 0) throw new Error(`commit failed: ${commit.out}`);

  const sha = git(repo, ["rev-parse", "--short", "HEAD"]).out;

  // The patch is the copy that survives the worktree. Written outside the repo so `git clean` cannot take it too.
  const patchDir = opts.patchDir ?? join(ROOT, ".harbor/salvage");
  mkdirSync(patchDir, { recursive: true });
  const patchPath = join(patchDir, `${ts}-${slug}.patch`);
  const format = Bun.spawnSync(["git", "-C", repo, "format-patch", `${base}..HEAD`, "--stdout"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (format.exitCode === 0) writeFileSync(patchPath, format.stdout.toString());

  return {
    status: "saved",
    branch,
    sha,
    patch: format.exitCode === 0 ? patchPath : undefined,
    files,
  };
}

/**
 * Remove a worktree only when there is nothing to lose.
 *
 * A dirty worktree is exactly the tree that has lost code before, so the guard refuses, names the files, and points at
 * `salvage`. `--discard` is the explicit override.
 */
export function removeWorktree(
  repo: string,
  wt: string,
  opts: { discard?: boolean } = {},
): { removed: boolean; reason?: string; dirtyFiles?: string[] } {
  const dirty = worktreeIsDirty(wt);
  if (dirty && !opts.discard) {
    return {
      removed: false,
      reason: "worktree is dirty — salvage it before removing",
      dirtyFiles: git(wt, ["status", "--porcelain"]).out.split("\n").filter(Boolean),
    };
  }
  const r = git(repo, ["worktree", "remove", "--force", wt]);
  return { removed: r.code === 0, reason: r.code === 0 ? undefined : r.out };
}

/* -------------------------------------------------------------------- CLI */

function argOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error("usage: harbor salvage --repo <tree> [--slug name] [--json]");
    process.exit(2);
  }
  const repoArg = argOf(argv, "--repo");
  if (!repoArg) {
    console.error("salvage: --repo is required");
    process.exit(2);
  }
  const json = argv.includes("--json");
  const res = await salvage(repoArg, { slug: argOf(argv, "--slug") }).catch((e: unknown) => {
    console.error(`salvage: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
  if (json) {
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }
  if (res!.status === "clean") {
    console.log("clean — nothing to salvage");
    process.exit(0);
  }
  console.log(`saved ${res!.files} file(s) → ${res!.branch} (${res!.sha})`);
  if (res!.patch) console.log(`patch: ${res!.patch}`);
  process.exit(0);
}
