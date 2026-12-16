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
 *                             [--max-cost-usd N] [--policy reviewed|gated] [--review-pending] [--max-reviews N] [--no-sync]
 *
 * Exit: 0 ran to completion · 1 stopped on failures · 2 usage
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pickGate } from "./recipe.ts";
import { reviewPending } from "./review.ts";
import { syncRepo } from "./sync.ts";
import { readLedger, summarise } from "./ledger.ts";
import { parseAgentRoute, pushAgentRoute, type AgentRoute } from "./agent.ts";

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

/**
 * One goal unit of work, shared by `watch --goal` and anything else that wants a single budget step.
 *
 * `pursue` owns the decision (checks → slice → run); this only adapts it to the loop's per-cycle shape. Extracted so
 * the wiring is testable without an armed repo — `watch` refuses to start unless a recipe targets the repo.
 */
export async function goalStep(opts: {
  repo: string;
  profile?: string;
  recipe?: string;
  dryRun?: boolean;
  maxRuns?: number;
  route?: AgentRoute;
  log?: (line: string) => void;
}): Promise<{ status: "done" | "stopped"; reason: string; message: string; runs: number }> {
  const { pursue } = await import("./pursue.ts");
  return pursue({ ...opts, maxRuns: opts.maxRuns ?? 1 });
}

async function main(): Promise<number> {
  const argv = Bun.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error(
      "usage: bun workflow/src/watch.ts --repo DIR [--profile NAME] [--agent-model M] [--agent-provider P] [--recipe NAME] [--interval 900] [--cycles N] [--once] [--dry-run] [--no-merge] [--goal] [--max-failures 3] [--max-cost-usd N] [--policy reviewed|gated] [--review-pending] [--max-reviews N] [--no-sync]",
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
  const route = parseAgentRoute(argv);
  // No --recipe? Use the repo's primary gate. A watch loop with no gate is a merge button on a timer.
  const recipe = arg(argv, "--recipe") ?? (await pickGate(repo)) ?? "";
  const agentOverride = arg(argv, "--agent") ?? "";
  // Merge policy is the operator's decision and it is explicit: `reviewed` refuses branches a reviewer rejected
  // (or nobody reviewed), `gated` merges on the gate alone.
  const policy = (arg(argv, "--policy") ?? "reviewed") as string;
  // Review what previous cycles produced. Without this, `--policy reviewed` parks the loop's own output and waits
  // for an operator to type `harbor review` — the stall the policy was meant to remove.
  const reviewPendingFlag = argv.includes("--review-pending");
  const maxReviews = Number(arg(argv, "--max-reviews") ?? "3");
  if (!recipe) {
    console.error(`watch: no gate for ${repo} — run 'harbor init --repo ${repo}' first`);
    return 1;
  }
  const dry = argv.includes("--dry-run");
  const noMerge = argv.includes("--no-merge");
  const once = argv.includes("--once");
  // Two policies, one scheduler: the default picks a slice and runs it; `--goal` advances the repo's standing goal by
  // one budget unit per cycle (the same engine `harbor pursue` uses), and stops when the goal is met.
  const goalMode = argv.includes("--goal");
  const maxCycles = Number(arg(argv, "--cycles") ?? (once ? "1" : "0"));
  const intervalSec = Number(arg(argv, "--interval") ?? "900");
  const maxFailures = Number(arg(argv, "--max-failures") ?? "3");
  // A loop that stops on failures but not on spend will happily run until the card declines. Ceiling is on the
  // ledger's measured total, not on a guess.
  const maxCostArg = arg(argv, "--max-cost-usd");
  const maxCost = maxCostArg === undefined ? Infinity : Number(maxCostArg);

  // 1. One watch per repo. The queue is per-repo, so the lock is too: two loops would pick the same slice,
  //    fight over the same branch name, and interleave merges. A stale pid (crashed loop) is reclaimed.
  const lock = join(repo, ".harbor/watch.lock");
  mkdirSync(join(repo, ".harbor"), { recursive: true });
  if (existsSync(lock)) {
    const held = Number(readFileSync(lock, "utf8").trim() || "0");
    const alive = held > 0 && (() => {
      try {
        process.kill(held, 0);
        return true;
      } catch {
        return false;
      }
    })();
    if (alive) {
      console.error(`watch: another loop is already running on ${repo} (pid ${held}).`);
      console.error(`      one watch per repo — a second would pick the same slice and race the same branch.`);
      return 1;
    }
    console.error(`watch: reclaiming stale lock from pid ${held} (not running)`);
  }
  writeFileSync(lock, `${process.pid}\n`);
  const release = () => {
    try {
      if (readFileSync(lock, "utf8").trim() === String(process.pid)) unlinkSync(lock);
    } catch {
      /* already gone */
    }
  };
  process.on("exit", release);
  process.on("SIGINT", () => {
    release();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    release();
    process.exit(143);
  });

  // 1. Refuse to start unless the repo is ready. An unattended loop on an unarmed repo is the worst case.
  const st = await shJson(["bun", join(HERE, "status.ts"), "--repo", repo, "--profile", profile, "--json"]);
  const s = st.json as { armed?: boolean; ready?: boolean; blocking?: { id: string; detail: string }[] } | null;
  if (!s) {
    console.error("watch: could not read status — refusing to start blind");
    return 1;
  }
  // Armed, not "ready right now": an empty queue is a normal state for a long-running loop, not a reason to die.
  if (s.armed === false) {
    console.error("watch: repo is NOT ARMED — refusing to start an unattended loop.");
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

    // 2a-1. Learn what happened while nobody was looking: a human may have merged a PR in the forge, which makes
    // the branch an ancestor of origin/trunk. Without this the loop re-serves slices whose PRs already landed.
    if (!dry) {
      try {
        const s = await syncRepo({ repo, trunk: "main" });
        if (s.landedElsewhere.length) {
          logLine(`cycle ${cycles} · merged upstream: ${s.landedElsewhere.map((x) => x.branch).join(", ")}`);
        }
      } catch (err) {
        logLine(`cycle ${cycles} · sync failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2a0. Review the backlog first, so the drain has verdicts to act on.
    if (reviewPendingFlag && !dry) {
      const batch = await reviewPending({ repo, profile, agentCmd: agentOverride || undefined, route, max: maxReviews });
      for (const b of batch) {
        if (b.review) logLine(`cycle ${cycles} · review ${b.branch}: ${b.review.verdict} (${b.review.ms}ms)`);
      }
      if (!batch.length) logLine(`cycle ${cycles} · nothing pending review`);
    }

    // 2a. Drain first. A previous cycle may have left a branch unmerged; leaving it there while starting new
    //     work is how branches pile up faster than a human can look at them.
    if (!noMerge && !dry) {
      const drainArgs = ["bun", join(HERE, "merge.ts"), "--repo", repo, "--policy", policy];
      if (recipe) drainArgs.push("--gate", recipe);
      const drainCode = await sh(drainArgs);
      if (drainCode !== 0) {
        logLine(`watch stop · a pending branch does not pass the gate — clear it before new work starts`);
        return 1;
      }
    }

    // 2. Pick work. In `--goal` mode the unit of work is one budget step toward the goal, not the next queue file.
    if (goalMode) {
      const res = await goalStep({
        repo,
        profile,
        recipe: recipe || undefined,
        dryRun: dry,
        maxRuns: 1,
        route,
        log: (l) => logLine(`cycle ${cycles} · ${l}`),
      });
      logLine(`cycle ${cycles} · goal ${res.status} (${res.reason}) · ${res.message}`);
      if (res.status === "done") break;
      if (res.reason === "no-goal" || res.reason === "no-checks") {
        logLine("watch stop · the goal is not pursuable — fix GOAL.md before looping");
        return 1;
      }
      if (res.reason === "run-failed" || res.reason === "dirty") {
        failures++;
        logLine(`cycle ${cycles} · goal step failed · consecutive failures ${failures}/${maxFailures}`);
        if (failures >= maxFailures) return 1;
      } else {
        failures = 0;
      }
      if (maxCycles && cycles >= maxCycles) break;
      if (once) break;
      await sleep(intervalSec * 1000);
      continue;
    }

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
    pushAgentRoute(runArgs, route);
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
        const mergeArgs = ["bun", join(HERE, "merge.ts"), "--repo", repo, "--policy", policy];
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

// Guard: this module is importable — sync.ts imports markDone from here, and an unguarded
// `process.exit(await main())` made importing it run the whole CLI (which then exited on
// 'no gate for this repo' before the caller did anything).
if (import.meta.main) process.exit(await main());
