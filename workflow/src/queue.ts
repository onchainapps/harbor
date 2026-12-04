#!/usr/bin/env bun
/**
 * queue.ts — move a queue into the repo that owns it.
 *
 * Before 0.3.0 every slice lived in harbor's own `tasks/`, so two projects shared one queue. Per-repo queues
 * fixed that for new work, but existing queues still sit in the wrong place. This moves them, and refuses to
 * clobber anything that is already there.
 *
 * Usage:
 *   bun workflow/src/queue.ts migrate --repo DIR [--from DIR] [--dry-run] [--force]
 *
 * Exit: 0 moved (or nothing to do) · 1 refused · 2 usage
 */

import { existsSync, readdirSync, renameSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveTasksDir } from "./intake.ts";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");

function arg(argv: string[], n: string): string | undefined {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const argv = Bun.argv.slice(2);
  const [cmd, ...rest] = argv;
  if (cmd !== "migrate" || argv.includes("--help") || argv.includes("-h")) {
    console.error("usage: bun workflow/src/queue.ts migrate --repo DIR [--from DIR] [--dry-run] [--force]");
    return 2;
  }

  const repoArg = arg(argv, "--repo");
  if (!repoArg) {
    console.error("queue migrate: --repo is required (the repo that should own these slices)");
    return 2;
  }
  const repo = resolve(repoArg);
  const dry = argv.includes("--dry-run");
  const force = argv.includes("--force");
  const from = resolve(arg(argv, "--from") ?? join(ROOT, "tasks"));
  const to = resolveTasksDir({ repo });

  if (!existsSync(repo)) {
    console.error(`queue migrate: repo does not exist: ${repo}`);
    return 1;
  }
  if (!existsSync(join(repo, ".git"))) {
    console.error(`queue migrate: ${repo} is not a git repo — a queue outside version control is not a queue`);
    return 1;
  }
  if (!existsSync(from)) {
    console.log(`nothing to migrate: no queue at ${from}`);
    return 0;
  }
  if (from === to) {
    console.log(`already there: ${from}`);
    return 0;
  }

  const files = readdirSync(from).filter((f) => f.endsWith(".md")).sort();
  if (files.length === 0) {
    console.log(`nothing to migrate: ${from} has no slices`);
    return 0;
  }

  const moved: string[] = [];
  const skipped: { file: string; why: string }[] = [];

  for (const f of files) {
    const src = join(from, f);
    const dst = join(to, f);
    if (existsSync(dst) && !force) {
      skipped.push({ file: f, why: "already exists at the destination (use --force to overwrite)" });
      continue;
    }
    if (!dry) {
      await mkdir(to, { recursive: true });
      renameSync(src, dst);
    }
    moved.push(f);
  }

  console.log(`${dry ? "would move" : "moved"} ${moved.length} slice(s)  ${from} → ${to}`);
  for (const f of moved) console.log(`  → ${f}`);
  if (skipped.length) {
    console.log(`\nskipped ${skipped.length}:`);
    for (const s of skipped) console.log(`  ! ${s.file}: ${s.why}`);
  }

  if (!dry && moved.length) {
    console.log(`
Next:
  harbor status --repo ${repo}          # queue should now show ${files.length} slice(s)
  git -C ${repo} add tasks && git -C ${repo} commit -m "tasks: import the harbor queue"
`);
  } else if (dry) {
    console.log("\n(dry run — nothing changed)");
  }

  return skipped.length && !force ? 1 : 0;
}

// Guard: this module is importable — sync.ts imports markDone from here, and an unguarded
// `process.exit(await main())` made importing it run the whole CLI (which then exited on
// 'no gate for this repo' before the caller did anything).
if (import.meta.main) process.exit(await main());
