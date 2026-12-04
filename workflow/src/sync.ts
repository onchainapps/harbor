#!/usr/bin/env bun
/**
 * sync.ts — learn what happened while nobody was looking.
 *
 * Harbor had no idea whether a PR was merged. `review: "merged"` was only ever written by harbor's own `merge`, so
 * every human-merged PR stayed `pending` forever, the local trunk drifted behind origin, and `intake` would happily
 * re-serve a slice whose PR had already landed.
 *
 * The check is ancestry, not a forge API: a PR that was merged is a branch that is now an ancestor of the trunk. That
 * works with GitHub, with a bare remote, and with a repo that has no remote at all.
 *
 * Usage:
 *   bun workflow/src/sync.ts --repo DIR [--trunk main] [--prune] [--json]
 *
 * Exit: 0 synced · 1 fetch/ff failed · 2 usage
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { append, readLedger } from "./ledger.ts";
import { markDone } from "./merge.ts";

function arg(argv: string[], n: string, d?: string): string | undefined {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : d;
}

async function git(repo: string, args: string[]): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: `${o}${e}`.trim() };
}

export interface SyncReport {
  repo: string;
  trunk: string;
  reference: string;
  fetched: boolean;
  fastForwarded: boolean;
  landedElsewhere: { branch: string; slice: string; markedDone: boolean }[];
  stillOpen: string[];
  aheadOfReference: string[];
}

export async function syncRepo(opts: {
  repo: string;
  trunk?: string;
  prune?: boolean;
  fetch?: boolean;
}): Promise<SyncReport> {
  const repo = resolve(opts.repo);
  const trunk = opts.trunk ?? "main";
  const report: SyncReport = {
    repo,
    trunk,
    reference: trunk,
    fetched: false,
    fastForwarded: false,
    landedElsewhere: [],
    stillOpen: [],
    aheadOfReference: [],
  };

  const remotes = (await git(repo, ["remote"])).out.trim();
  if (remotes && opts.fetch !== false) {
    const f = await git(repo, ["fetch", "--quiet", "origin"]);
    report.fetched = f.code === 0;
    if (!report.fetched) return report;
  }

  // Prefer origin's trunk: that is where a human's merge actually happened.
  if (remotes && (await git(repo, ["rev-parse", "--verify", "--quiet", `origin/${trunk}`])).code === 0) {
    report.reference = `origin/${trunk}`;
  }

  // Fast-forward the local trunk when it is strictly behind — otherwise "mark the slice done" would commit onto a
  // stale tree and the next merge would fight history.
  const head = (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).out;
  if (head === trunk && report.reference !== trunk) {
    const ff = await git(repo, ["merge", "--ff-only", "--quiet", report.reference]);
    report.fastForwarded = ff.code === 0;
  }

  // Sync runs every cycle; without this it appends a row per cycle for the same already-landed branch.
  const alreadyRecorded = new Set(
    (await readLedger())
      .filter((r) => r.status === "merged-upstream" && r.repo && resolve(r.repo) === repo)
      .map((r) => r.slice),
  );

  const branches = (await git(repo, ["branch", "--list", "night/*", "--format=%(refname:short)"]))
    .out.split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  for (const branch of branches) {
    const merged = await git(repo, ["merge-base", "--is-ancestor", branch, report.reference]);
    const slice = branch.replace(/^night\//, "");
    if (merged.code === 0) {
      let markedDone = false;
      try {
        markedDone = await markDone(repo, slice);
      } catch {
        markedDone = false;
      }
      report.landedElsewhere.push({ branch, slice, markedDone });
      if (!alreadyRecorded.has(slice)) {
        await append({ slice, repo, verdict: "pass", status: "merged-upstream", review: "merged" });
        alreadyRecorded.add(slice);
      }
      if (opts.prune) {
        await git(repo, ["worktree", "remove", "--force", join(repo, ".worktrees/night", slice)]);
        await git(repo, ["branch", "-D", branch]);
      }
    } else {
      const ahead = await git(repo, ["rev-list", "--count", `${report.reference}..${branch}`]);
      if (Number(ahead.out) > 0) report.stillOpen.push(branch);
      else report.aheadOfReference.push(branch);
    }
  }

  return report;
}

async function main(): Promise<number> {
  const argv = Bun.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error("usage: sync.ts --repo DIR [--trunk main] [--prune] [--json]");
    return 2;
  }
  const repo = arg(argv, "--repo");
  if (!repo) {
    console.error("sync: --repo is required");
    return 2;
  }

  const r = await syncRepo({
    repo,
    trunk: arg(argv, "--trunk", "main"),
    prune: argv.includes("--prune"),
  });

  if (argv.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
    return 0;
  }

  console.log(`sync  ${r.repo}`);
  console.log(`  reference        ${r.reference}${r.fetched ? " (fetched)" : ""}${r.fastForwarded ? " · local trunk fast-forwarded" : ""}`);
  if (r.landedElsewhere.length) {
    console.log(`  landed elsewhere ${r.landedElsewhere.length}`);
    for (const x of r.landedElsewhere) {
      console.log(`    · ${x.branch} — merged upstream${x.markedDone ? ", slice marked done" : ""}`);
    }
  } else {
    console.log(`  landed elsewhere 0 — nothing was merged outside this checkout`);
  }
  if (r.stillOpen.length) {
    console.log(`  still open       ${r.stillOpen.length}: ${r.stillOpen.join(", ")}`);
  }
  if (r.aheadOfReference.length) {
    console.log(`  diverged         ${r.aheadOfReference.join(", ")}`);
  }
  return 0;
}

// Guard: this module is importable — sync.ts imports markDone from here, and an unguarded
// `process.exit(await main())` made importing it run the whole CLI (which then exited on
// 'no gate for this repo' before the caller did anything).
if (import.meta.main) process.exit(await main());
