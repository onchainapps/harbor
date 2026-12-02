#!/usr/bin/env bun
/**
 * watch.ts — the loop, running whether or not anyone remembered to start it.
 *
 * One cycle is: pick a slice → run it → merge it. Then wait. That is the whole thing.
 *
 * It is deliberately paranoid, because unattended is where a small mistake becomes a morning of cleanup:
 *   · refuses to start unless `status` says READY (armed, queue, gate has passed recently)
 *   · stops after N consecutive failures instead of grinding all night
 *   · never merges a slice that did not pass the gate — `merge` re-gates the merged result anyway
 *   · logs one line per cycle to .harbor/watch.log, because stdout scrolls and evidence should not
 *
 * Usage:
 *   bun workflow/src/watch.ts --repo DIR [--profile NAME] [--recipe NAME] [--interval 900]
 *                             [--cycles N] [--once] [--dry-run] [--no-merge] [--max-failures 3]
 *                             [--max-cost-usd N]
 *
 * Exit: 0 ran to completion · 1 stopped on failures · 2 usage
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pickGate } from "./recipe.ts";
import { readLedger, summarise } from "./ledger.ts";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const LOG = join(ROOT, ".harbor/watch.log");

function arg(argv: string[], n: string, d?: string): string | undefined {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : d;
}

async function sh(cmd: string[], quiet = false): Promise<number> {
  const p = Bun.spawn(cmd, {
    cwd: ROOT,
    stdout: quiet ? "pipe" : "inherit",
    stderr: quiet ? "pipe" : "inherit",
    env: { ...process.env, PATH: `${process.env.HOME}/.bun/bin:${process.env.PATH ?? ""}` },
  });
  return await p.exited;
}

async function shJson(cmd: string[]): Promise<{ code: number; json: unknown; raw: string }> {
  const p = Bun.spawn(cmd, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const raw = await new Response(p.stdout).text();
  const code = await p.exited;
  try {
    return { code, json: JSON.parse(raw), raw };
  } catch {
    return { code, json: null, raw };
  }
}

function logLine(line: string): void {
  const stamped = `${new Date().toISOString()} ${line}`;
  console.log(stamped);
  try {
    mkdirSync(join(ROOT, ".harbor"), { recursive: true });
    appendFileSync(LOG, `${stamped}\n`);
  } catch {
    /* a log failure must not stop the loop */
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<number> {
  const argv = Bun.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error(
      "usage: bun workflow/src/watch.ts --repo DIR [--profile NAME] [--recipe NAME] [--interval 900] [--cycles N] [--once] [--dry-run] [--no-merge] [--max-failures 3] [--max-cost-usd N]",
    );
    return 2;
  }
  const repoArg = arg(argv, "--repo");
  if (!repoArg) {
    console.error("watch: --repo is required");
    return 2;
  }
  const repo = resolve(repoArg);
  const profile = (arg(argv, "--profile") ?? process.env.HERMES_PROFILE ?? "").trim() || "default";
  // No --recipe? Use the repo's primary gate. A watch loop with no gate is a merge button on a timer.
  const recipe = arg(argv, "--recipe") ?? (await pickGate(repo)) ?? "";
  const agentOverride = arg(argv, "--agent") ?? "";
  if (!recipe) {
    console.error(`watch: no gate for ${repo} — run 'harbor init --repo ${repo}' first`);
    return 1;
  }
  const dry = argv.includes("--dry-run");
  const noMerge = argv.includes("--no-merge");
  const once = argv.includes("--once");
  const maxCycles = Number(arg(argv, "--cycles") ?? (once ? "1" : "0"));
  const intervalSec = Number(arg(argv, "--interval") ?? "900");
  const maxFailures = Number(arg(argv, "--max-failures") ?? "3");
  // A loop that stops on failures but not on spend will happily run until the card declines. Ceiling is on the
  // ledger's measured total, not on a guess.
  const maxCostArg = arg(argv, "--max-cost-usd");
  const maxCost = maxCostArg === undefined ? Infinity : Number(maxCostArg);

  // 1. Refuse to start unless the repo is ready. An unattended loop on an unarmed repo is the worst case.
  const st = await shJson(["bun", join(HERE, "status.ts"), "--repo", repo, "--profile", profile, "--json"]);
  const s = st.json as { ready?: boolean; blocking?: { id: string; detail: string }[]; queue?: { eligible: number } } | null;
  if (!s) {
    console.error("watch: could not read status — refusing to start blind");
    return 1;
  }
  if (!s.ready) {
    console.error("watch: repo is NOT READY — refusing to start an unattended loop.");
    for (const b of s.blocking ?? []) console.error(`  ✗ ${b.id}: ${b.detail}`);
    return 1;
  }

  logLine(`watch start · repo ${repo} · profile ${profile} · recipe ${recipe} · interval ${intervalSec}s${dry ? " · DRY RUN" : ""}${Number.isFinite(maxCost) ? ` · ceiling $${maxCost.toFixed(2)} this session` : ""}`);

  const spend = async () => summarise(await readLedger()).totalCostUsd;
  const baseline = await spend();
  let cycles = 0;
  let failures = 0;

  for (;;) {
    // 1b. Spend ceiling, checked before any work starts so a cycle never begins it cannot afford.
    const spent = (await spend()) - baseline;
    if (spent >= maxCost) {
      logLine(`watch stop · spend ceiling reached ($${spent.toFixed(4)} of $${maxCost.toFixed(2)} this session)`);
      return 0;
    }
    cycles++;

    // 2a. Drain first. A previous cycle may have left a branch unmerged; leaving it there while starting new
    //     work is how branches pile up faster than a human can look at them.
    if (!noMerge && !dry) {
      const drainArgs = ["bun", join(HERE, "merge.ts"), "--repo", repo];
      if (recipe) drainArgs.push("--gate", recipe);
      const drainCode = await sh(drainArgs);
      if (drainCode !== 0) {
        logLine(`watch stop · a pending branch does not pass the gate — clear it before new work starts`);
        return 1;
      }
    }

    // 2. Pick work. `intake --json` refuses ineligibles and names the reason for the rest.
    const q = await shJson(["bun", join(HERE, "intake.ts"), "--repo", repo, "--json"]);
    const qq = q.json as { chosen?: { file: string; title: string } | null } | null;
    const chosen = qq?.chosen ?? null;

    if (!chosen) {
      logLine(`cycle ${cycles} · nothing eligible — queue is empty or blocked`);
      if (maxCycles && cycles >= maxCycles) break;
      if (once) break;
      await sleep(intervalSec * 1000);
      continue;
    }

    const slicePath = join(repo, "tasks", chosen.file);
    logLine(`cycle ${cycles} · slice ${chosen.file}${Number.isFinite(maxCost) ? ` · spent so far $${spent.toFixed(4)}` : ""}`);

    // 3. Run it. `run` never merges and never pushes; it opens a branch and reports a verdict.
    const runArgs = ["bun", join(HERE, "run.ts"), "--repo", repo, "--slice", slicePath, "--profile", profile];
    if (recipe) runArgs.push("--recipe", recipe);
    if (agentOverride) runArgs.push("--agent", agentOverride);
    if (dry) runArgs.push("--dry-run");
    const runCode = await sh(runArgs);

    if (runCode !== 0) {
      failures++;
      logLine(`cycle ${cycles} · run did not pass (exit ${runCode}) · consecutive failures ${failures}/${maxFailures}`);
      if (failures >= maxFailures) {
        logLine(`watch stop · ${failures} consecutive failures — stopping rather than grinding`);
        return 1;
      }
    } else {
      failures = 0;
      // 4. Merge. `merge` re-gates the merged result, so this is not "trust the branch".
      if (!noMerge && !dry) {
        const mergeArgs = ["bun", join(HERE, "merge.ts"), "--repo", repo];
        if (recipe) mergeArgs.push("--gate", recipe);
        const mergeCode = await sh(mergeArgs);
        logLine(`cycle ${cycles} · merge ${mergeCode === 0 ? "ok" : `stopped (exit ${mergeCode})`}`);
      }
    }

    if (maxCycles && cycles >= maxCycles) break;
    if (once) break;
    await sleep(intervalSec * 1000);
  }

  logLine(`watch end · ${cycles} cycle(s) · session spend $${((await spend()) - baseline).toFixed(4)}`);
  return failures >= maxFailures ? 1 : 0;
}

process.exit(await main());
