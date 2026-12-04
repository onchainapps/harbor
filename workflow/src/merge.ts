#!/usr/bin/env bun
/**
 * merge.ts — the queue that drains night/* branches, one at a time, gate-first.
 *
 * Why it exists: once agents produce more than one branch a night, "merge them by hand" is where the gate stops
 * mattering — you merge the ones that look fine. This merges in order, runs the gate **on the merged result**,
 * and stops at the first failure instead of continuing past it. Stopping is the bisect.
 *
 * Deliberate limits: local only (no push), trunk must be checked out, working tree must be clean, and it refuses
 * rather than guessing. It never force-pushes and never touches a branch it did not just merge.
 *
 * Usage:
 *   bun workflow/src/merge.ts --repo DIR [--gate NAME] [--max N] [--dry-run] [--ff-only]
 *
 * Exit: 0 all merged (or nothing to do) · 1 a merge was reverted · 2 usage
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { append } from "./ledger.ts";
import { pickGate } from "./recipe.ts";
import { latestReviews, reviewsDir } from "./review.ts";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const VERIFY = join(HERE, "verify.ts");

function arg(argv: string[], n: string): string | undefined {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function git(repo: string, args: string[]): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: `${o}${e}`.trim() };
}

/**
 * A merged slice is a finished slice. Without this the queue serves the same card every cycle and the loop
 * redoes work it already merged — the single worst failure mode an unattended loop can have.
 */
export async function markDone(repo: string, slug: string): Promise<boolean> {
  const file = join(repo, "tasks", `${slug}.md`);
  if (!existsSync(file)) return false;
  const text = await Bun.file(file).text();
  if (!/\*\*Status:\*\*\s*ready/i.test(text)) return false;
  await Bun.write(file, text.replace(/\*\*Status:\*\*\s*ready/i, "**Status:** done"));
  await git(repo, [
    "-c",
    "user.name=harbor-runner",
    "-c",
    "user.email=harbor-runner@agent.local",
    "commit",
    "-qam",
    `tasks: ${slug} merged`,
    "--",
    `tasks/${slug}.md`,
  ]);
  return true;
}

async function main(): Promise<number> {
  const argv = Bun.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error("usage: bun workflow/src/merge.ts --repo DIR [--gate NAME] [--max N] [--dry-run] [--ff-only]");
    return 2;
  }
  const repoArg = arg(argv, "--repo");
  if (!repoArg) {
    console.error("merge: --repo is required");
    return 2;
  }
  const repo = resolve(repoArg);
  const dry = argv.includes("--dry-run");
  const ffOnly = argv.includes("--ff-only");
  const max = Number(arg(argv, "--max") ?? "10");
  const pattern = arg(argv, "--branches") ?? "night/*";

  if (!existsSync(join(repo, ".git"))) {
    console.error(`merge: ${repo} is not a git repo`);
    return 1;
  }

  // The queue, worktrees and evidence live inside the repo by design. They are not "uncommitted work" and must
  // not block a merge — `tasks/` is untracked in every repo until someone commits it.
  const dirty = await git(repo, [
    "status",
    "--porcelain",
    "--untracked-files=normal",
    "--",
    ".",
    ":(exclude)tasks",
    ":(exclude).worktrees",
    ":(exclude).harbor",
  ]);
  if (dirty.out) {
    console.error("merge: working tree is dirty — commit or stash first. Refusing to merge over uncommitted work.");
    console.error(dirty.out.split("\n").slice(0, 4).join("\n"));
    return 1;
  }

  const head = (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).out;
  const trunk = ["main", "master", "trunk"].find((t) => head === t);
  if (!trunk) {
    console.error(`merge: HEAD is '${head}' — check out the trunk branch first (main/master). Not guessing.`);
    return 1;
  }

  const gateName = arg(argv, "--gate") ?? (await pickGate(repo));
  if (!gateName) {
    console.error(`merge: no gate for ${repo} — a merge queue without a gate is a merge button`);
    return 1;
  }

  // Policy: `reviewed` (default) will not merge a branch a reviewer rejected, or one nobody reviewed. `gated`
  // merges on the gate alone — the old behaviour. The gate cannot tell "compiles and passes" from "a maintainer
  // would take it"; only the review can, so ignoring it by default would make the review decorative.
  const policy = (arg(argv, "--policy") ?? "reviewed") as "reviewed" | "gated";
  if (policy !== "reviewed" && policy !== "gated") {
    console.error(`merge: unknown --policy '${policy}' (reviewed | gated)`);
    return 2;
  }
  const reviews = await latestReviews(reviewsDir());

  const unmerged = (await git(repo, ["branch", "--no-merged", trunk, "--list", pattern, "--format=%(refname:short)"]))
    .out.split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  if (!unmerged.length) {
    console.log(`merge: nothing to merge — no '${pattern}' branches ahead of ${trunk}`);
    return 0;
  }

  console.log(`merge: ${unmerged.length} branch(es) ahead of ${trunk}, gate '${gateName}'`);
  for (const b of unmerged) {
    const stat = await git(repo, ["diff", "--shortstat", `${trunk}...${b}`]);
    console.log(`  · ${b}${stat.out ? `  (${stat.out})` : ""}`);
  }
  if (dry) {
    console.log("\n(dry run — nothing merged)");
    return 0;
  }

  let merged = 0;
  const parked: { branch: string; why: string }[] = [];
  for (const branch of unmerged.slice(0, max)) {
    // A branch a reviewer rejected is not mergeable by policy, whatever the gate thinks.
    const head = (await git(repo, ["rev-parse", "--short", branch])).out;
    const review = reviews.get(branch) ?? reviews.get(head);
    if (policy === "reviewed") {
      if (!review) {
        parked.push({ branch, why: "not reviewed — `harbor review --head " + branch + "`" });
        continue;
      }
      if (review.verdict !== "merge") {
        parked.push({ branch, why: `review said ${review.verdict}: ${review.reasons[0] ?? "no reason given"}` });
        continue;
      }
    }

    const before = (await git(repo, ["rev-parse", trunk])).out;
    console.log(`\n→ merging ${branch}`);
    const m = await git(repo, ["merge", "--no-ff", "-m", `merge ${branch}`, branch, ...(ffOnly ? ["--ff-only"] : [])]);
    if (m.code !== 0) {
      console.log(`  merge conflict — skipping, trunk is unchanged`);
      await git(repo, ["merge", "--abort"]);
      await append({ slice: branch.replace(/^night\//, ""), recipe: gateName, repo, verdict: "fail", status: "merge-conflict", review: "rejected" });
      return 1;
    }

    const p = Bun.spawn(["bun", VERIFY, "--recipe", gateName, "--repo", repo, "--json"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(p.stdout).text();
    const code = await p.exited;
    let digest = "";
    let status = code === 0 ? "passed" : "failed";
    try {
      const v = JSON.parse(out) as { digest?: string; status?: string };
      digest = v.digest ?? "";
      status = v.status ?? status;
    } catch {
      /* gate output unparseable — treat as failure */
    }

    if (code !== 0) {
      console.log(`  gate ${status} (${digest}) — reverting, stopping here`);
      // The merge commit is the only thing to undo; trunk goes back to exactly where it was.
      await git(repo, ["reset", "--hard", before]);
      await append({ slice: branch.replace(/^night\//, ""), recipe: gateName, repo, verdict: "fail", status, digest, review: "rejected" });
      console.log(`\nSTOPPED at ${branch}. Later branches were not tried — the first failure is the culprit.`);
      return 1;
    }

    const sha = (await git(repo, ["rev-parse", "--short", "HEAD"])).out;
    const slug = branch.replace(/^night\//, "");
    const closed = await markDone(repo, slug);
    console.log(`  gate passed (${digest}) → ${sha}${closed ? " · slice marked done" : ""}`);
    await append({ slice: branch.replace(/^night\//, ""), recipe: gateName, repo, verdict: "pass", status: "merged", digest, review: "merged" });
    merged++;
  }

  if (parked.length) {
    console.log(`\nparked ${parked.length} branch(es) — not merged, not failed:`);
    for (const p of parked) console.log(`  · ${p.branch}: ${p.why}`);
    console.log(`  policy is '${policy}'. Nothing was pushed, nothing was lost.`);
  }
  console.log(`\nmerged ${merged} branch(es) into ${trunk}. Nothing was pushed.`);
  // A parked branch is a policy outcome, not a failure: the loop should keep working while review catches up.
  return 0;
}

// Guard: this module is importable — sync.ts imports markDone from here, and an unguarded
// `process.exit(await main())` made importing it run the whole CLI (which then exited on
// 'no gate for this repo' before the caller did anything).
if (import.meta.main) process.exit(await main());
