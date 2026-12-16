#!/usr/bin/env bun
/**
 * upgrade.ts — bring the harbor checkout up to origin/main without losing local commits.
 *
 * `harbor upgrade` used to fetch and `git pull --ff-only`; any local commit on `main` (for example a custom recipe
 * under `workflow/recipes/`) made it refuse, even when the merge with origin/main was conflict-free (issue #34).
 *
 * Now:
 *   · no local commits ahead → fast-forward, as before;
 *   · local commits ahead and the tracked worktree clean → rebase them onto origin/main;
 *   · a dirty tracked tree or a real conflict stops with the exact command to run. A conflicted rebase is left in
 *     place (`git rebase --continue` / `--abort`) rather than auto-aborted — the local commits are never dropped.
 *
 * Usage:
 *   bun workflow/src/upgrade.ts [--repo DIR]
 *
 * Exit: 0 up to date / upgraded · 1 refused, conflict, or error · 2 usage
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");

export type UpgradeStatus = "up-to-date" | "fast-forwarded" | "rebased" | "refused" | "conflict" | "error";

export interface UpgradeResult {
  status: UpgradeStatus;
  repo: string;
  /** HEAD before the upgrade, short sha. */
  before: string;
  /** HEAD after the upgrade, short sha (only on success). */
  after?: string;
  behind: number;
  ahead: number;
  /** Human-readable output lines for the CLI; the actionable bits are in here (and asserted by tests). */
  lines: string[];
  /** Raw git output when something stopped the upgrade. */
  detail?: string;
}

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function git(repo: string, args: string[]): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: `${o}${e}`.trim() };
}

/** `rebase-merge` and friends live under the git dir; ask git instead of assuming `<repo>/.git`. */
async function gitPath(repo: string, name: string): Promise<string> {
  const r = await git(repo, ["rev-parse", "--git-path", name]);
  return resolve(repo, r.out.split("\n")[0]!.trim());
}

async function rebaseInProgress(repo: string): Promise<boolean> {
  return existsSync(await gitPath(repo, "rebase-merge")) || existsSync(await gitPath(repo, "rebase-apply"));
}

function linesOf(s: string): string[] {
  return s
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean);
}

async function finish(
  repo: string,
  before: string,
  after: string,
  status: "fast-forwarded" | "rebased",
  behind: number,
  ahead: number,
): Promise<UpgradeResult> {
  if (existsSync(join(repo, "bun.lock"))) {
    const install = Bun.spawn(["bun", "install", "--frozen-lockfile"], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
    });
    await new Response(install.stdout).text();
    await new Response(install.stderr).text();
    await install.exited;
  }

  const log = await git(repo, ["log", "--oneline", `--format=%h %s`, `${before}..${after}`]);
  const lines = [
    status === "rebased"
      ? `${behind} commit(s) behind origin/main, ${ahead} local commit(s) ahead — rebasing local commits onto origin/main`
      : `${behind} commit(s) behind origin/main — fast-forwarding`,
    `${before} → ${after}`,
  ];
  for (const line of linesOf(log.out).slice(0, 12)) lines.push(`  ${line}`);
  lines.push("", "read CHANGELOG.md if the version changed, then re-install the skill:", "  harbor skill install --profile <name>");

  return { status, repo, before, after, behind, ahead, lines };
}

export async function upgradeRepo(repoPath: string): Promise<UpgradeResult> {
  const repo = resolve(repoPath);
  const beforeRes = await git(repo, ["rev-parse", "--short", "HEAD"]);
  const before = beforeRes.code === 0 ? beforeRes.out.split("\n")[0]!.trim() : "";
  const base: UpgradeResult = { status: "error", repo, before, behind: 0, ahead: 0, lines: [] };

  if (!existsSync(join(repo, ".git"))) {
    return { ...base, lines: [`upgrade refused: ${repo} is not a git repo`] };
  }

  const fetch = await git(repo, ["fetch", "--quiet", "origin"]);
  const behindRes = await git(repo, ["rev-list", "--count", "HEAD..origin/main"]);
  const behind = Number(behindRes.out || "0");
  if (!Number.isFinite(behind)) {
    return {
      ...base,
      detail: fetch.out || behindRes.out,
      lines: [
        "upgrade refused: cannot compare with origin/main — fetch failed or origin/main is missing.",
        ...linesOf(fetch.out || behindRes.out).slice(0, 3),
      ],
    };
  }
  const ahead = Number((await git(repo, ["rev-list", "--count", "origin/main..HEAD"])).out || "0") || 0;

  if (behind === 0) {
    return { ...base, status: "up-to-date", behind, ahead, lines: [`harbor is up to date (${before})`] };
  }

  // No local commits: a plain fast-forward, exactly as before.
  if (ahead === 0) {
    const ff = await git(repo, ["merge", "--ff-only", "--quiet", "origin/main"]);
    if (ff.code !== 0) {
      return {
        ...base,
        status: "refused",
        behind,
        ahead,
        detail: ff.out,
        lines: ["upgrade refused: not a fast-forward. Resolve by hand — do not force.", ...linesOf(ff.out).slice(0, 3)],
      };
    }
    const after = (await git(repo, ["rev-parse", "--short", "HEAD"])).out.split("\n")[0]!.trim();
    return finish(repo, before, after, "fast-forwarded", behind, ahead);
  }

  // Diverged: local commits and upstream commits. A dirty tracked tree refuses before anything is touched;
  // untracked files are allowed (git rebase preserves them unless upstream adds the same path).
  const dirty = await git(repo, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty.out) {
    return {
      ...base,
      status: "refused",
      behind,
      ahead,
      detail: dirty.out,
      lines: [
        `upgrade refused: ${ahead} local commit(s) diverge from origin/main and the tracked worktree is dirty.`,
        ...linesOf(dirty.out).slice(0, 4),
        `commit or stash, then: git -C ${repo} rebase origin/main`,
      ],
    };
  }

  if (await rebaseInProgress(repo)) {
    return {
      ...base,
      status: "refused",
      behind,
      ahead,
      lines: [
        `upgrade refused: a rebase is already in progress in ${repo}.`,
        `resolve it, then: git -C ${repo} rebase --continue   (or: git -C ${repo} rebase --abort)`,
      ],
    };
  }

  const rebase = await git(repo, ["rebase", "origin/main"]);
  if (rebase.code !== 0) {
    if (await rebaseInProgress(repo)) {
      return {
        ...base,
        status: "conflict",
        behind,
        ahead,
        detail: rebase.out,
        lines: [
          `upgrade conflict: rebasing ${ahead} local commit(s) onto origin/main stopped.`,
          ...linesOf(rebase.out).slice(0, 6),
          `resolve the conflict, then: git -C ${repo} rebase --continue   (or: git -C ${repo} rebase --abort)`,
        ],
      };
    }
    return {
      ...base,
      status: "refused",
      behind,
      ahead,
      detail: rebase.out,
      lines: ["upgrade refused: git rebase origin/main failed.", ...linesOf(rebase.out).slice(0, 4)],
    };
  }

  const after = (await git(repo, ["rev-parse", "--short", "HEAD"])).out.split("\n")[0]!.trim();
  return finish(repo, before, after, "rebased", behind, ahead);
}

/* -------------------------------------------------------------------- CLI */

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error("usage: harbor upgrade [--repo DIR]");
    process.exit(2);
  }
  const repoArg = arg(argv, "--repo");
  const repo = repoArg ? resolve(process.cwd(), repoArg) : ROOT;
  const res = await upgradeRepo(repo);
  const ok = res.status === "up-to-date" || res.status === "fast-forwarded" || res.status === "rebased";
  for (const line of res.lines) (ok ? console.log : console.error)(line);
  process.exit(ok ? 0 : 1);
}
