#!/usr/bin/env bun
/**
 * pursue.ts — the goal engine: run until the goal's checks pass, or the budget says stop.
 *
 * Hermes's engine judges with a model after every turn. Harbor does not need that: the goal's `CHECK:` commands are
 * the judge, and they run before any slice, after every slice, and at the end. A model that says "looks done" is a
 * vibe; `scripts/measure.sh --min 2.0` exiting 0 is evidence.
 *
 * What this adds over `run` and `watch`:
 *   · the unit of progress is the *goal*, not the queue — it keeps picking the next eligible slice until the checks
 *     pass, the budget runs out, or a run fails;
 *   · checks gate the loop in both directions: a passing check before any work means the goal is already done;
 *   · `WAIT UNTIL:` parks instead of burning a run on a closed GPU window;
 *   · stopping is recorded: `goal done` (with the check output as evidence) or a budget line in MEMORY.md.
 *
 *   harbor pursue [--repo DIR] [--max-runs 6] [--profile AGENT] [--agent-model M] [--agent-provider P] [--recipe NAME] [--dry-run] [--json]
 *
 * Exit: 0 goal met · 1 budget exhausted / run failed · 2 usage or no usable goal.
 */

import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { GOAL_FILE, advancesOf, checksOf, markAchieved, parseGoal, readGoal, readState, waitUntilOf } from "./goal.ts";
import { appendMemory } from "./memory.ts";
import { advancesMatch } from "./policy.ts";
import { pickGate } from "./recipe.ts";
import { judgeLocal, judge as judgeQueue, parseSlice, resolveTasksDir, type Slice } from "./intake.ts";
import { readdir } from "node:fs/promises";
import { parseAgentRoute, pushAgentRoute, type AgentRoute } from "./agent.ts";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const RUN = join(ROOT, "workflow/src/run.ts");

export interface CheckOutcome {
  cmd: string;
  exit: number;
  ms: number;
  tail: string;
}

export interface PursueOpts {
  repo: string;
  maxRuns?: number;
  profile?: string;
  recipe?: string;
  /** Per-run Hermes overlay, forwarded to `run` (issue #32). */
  route?: AgentRoute;
  dryRun?: boolean;
  /** Stub/script agent, passed through to `run --agent`. Used to exercise the loop without a model. */
  agent?: string;
  /** Injected for tests: run one slice, resolve to its exit code. */
  runSlice?: (slice: string) => Promise<number>;
  /** Injected for tests: list eligible slice paths, best first. */
  nextSlices?: () => Promise<string[]>;
  /** Injected for tests: clock. */
  now?: () => number;
  /** Injected for tests: status of the last ledger line (used to stop on a `dirty` run). */
  statusOfLastRun?: () => Promise<string | undefined>;
  /** Allow slices that do not name an unmet check as a detour; budget is per pursue call. */
  allowDetour?: boolean;
  detourBudget?: number;
  /** Stop after N runs where no check flipped (default 3). */
  maxStalled?: number;
  log?: (line: string) => void;
}

export type StopReason =
  | "met"
  | "budget"
  | "run-failed"
  | "dirty"
  | "no-queue"
  | "no-goal"
  | "no-checks"
  | "no-advance"
  | "stalled";

export interface PursueResult {
  status: "done" | "stopped";
  reason: StopReason;
  runs: number;
  checks: CheckOutcome[];
  evidence?: string;
  message: string;
}

/** Run one shell check from the repo root. Bounded output, bounded time — a check is a sentence, not a log. */
export async function runCheck(repo: string, cmd: string, timeoutSec = 900): Promise<CheckOutcome> {
  const t0 = performance.now();
  return await new Promise<CheckOutcome>((done) => {
    const proc = spawn("bash", ["-c", cmd], {
      cwd: repo,
      env: { ...process.env, PATH: `${process.env.HOME}/.bun/bin:${process.env.PATH ?? ""}`, CI: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const cap = (buf: Buffer) => {
      out += buf.toString();
      if (out.length > 20_000) out = out.slice(-20_000);
    };
    proc.stdout.on("data", cap);
    proc.stderr.on("data", cap);
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutSec * 1000);
    proc.on("close", (code) => {
      clearTimeout(timer);
      const lines = out.split("\n").map((l) => l.trimEnd()).filter(Boolean);
      done({ cmd, exit: code ?? -1, ms: Math.round(performance.now() - t0), tail: lines.slice(-15).join("\n") });
    });
  });
}

async function runChecks(repo: string, checks: string[]): Promise<CheckOutcome[]> {
  const out: CheckOutcome[] = [];
  for (const cmd of checks) {
    const r = await runCheck(repo, cmd);
    out.push(r);
    if (r.exit !== 0) break; // a failing check is the answer; running the rest wastes the window
  }
  return out;
}

function evidenceOf(checks: CheckOutcome[]): string {
  return checks.map((c) => `\`${c.cmd}\` exit ${c.exit} (${c.ms}ms)`).join(" · ");
}

/** Slices the queue considers runnable right now, best first. Same rules as `harbor intake`. */
export async function eligibleSlices(repo: string): Promise<string[]> {
  const dir = resolveTasksDir({ repo });
  if (!existsSync(dir)) return [];
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  const slices: Slice[] = [];
  for (const f of files) {
    const path = join(dir, f);
    slices.push(parseSlice(f, await Bun.file(path).text()));
  }
  const eligible = slices
    .filter((s) => judgeLocal(s) === null)
    .filter((s) => judgeQueue(s, slices).eligible);
  return eligible.map((s) => join(dir, s.file));
}

async function lastRunStatus(): Promise<string | undefined> {
  const path = process.env.HARBOR_LEDGER ?? join(ROOT, "runs.jsonl");
  try {
    const lines = (await Bun.file(path).text()).trim().split("\n").filter(Boolean);
    const last = lines[lines.length - 1];
    return last ? ((JSON.parse(last) as { status?: string }).status ?? undefined) : undefined;
  } catch {
    return undefined;
  }
}

export async function pursue(opts: PursueOpts): Promise<PursueResult> {
  const repo = resolve(opts.repo);
  const log = opts.log ?? ((l: string) => console.log(l));
  const now = opts.now ?? (() => Date.now());
  const maxRuns = opts.maxRuns ?? 6;

  const text = await readGoal(repo);
  if (!text) {
    return { status: "stopped", reason: "no-goal", runs: 0, checks: [], message: `no ${GOAL_FILE} in ${repo}` };
  }
  const state = await readState(repo);
  if (state?.status !== "active") {
    return {
      status: "stopped",
      reason: "no-goal",
      runs: 0,
      checks: [],
      message: `goal is ${state?.status ?? "unset"} — nothing to pursue`,
    };
  }

  const checks = checksOf(text);
  if (!checks.length) {
    return {
      status: "stopped",
      reason: "no-checks",
      runs: 0,
      checks: [],
      message:
        "goal has no checks, so there is nothing deterministic to stop on. Add `CHECK: <command>` lines (or a `## Checks` block) — the engine will not let a model decide when the work is done.",
    };
  }

  // Park instead of burning a run inside a closed window.
  const until = waitUntilOf(text);
  if (until && until > now()) {
    const mins = Math.ceil((until - now()) / 60_000);
    log(`→ waiting ${mins}m until ${new Date(until).toISOString()} (WAIT UNTIL in ${GOAL_FILE})`);
    if (!opts.dryRun) await new Promise((r) => setTimeout(r, Math.min(until - now(), 6 * 3600_000)));
  }

  const runSlice =
    opts.runSlice ??
    (async (slice: string) => {
      const recipe = opts.recipe ?? (await pickGate(repo)) ?? "";
      const args = ["run.ts", "--repo", repo, "--slice", slice];
      if (recipe) args.push("--recipe", recipe);
      if (opts.profile) args.push("--profile", opts.profile);
      if (opts.agent) args.push("--agent", opts.agent);
      pushAgentRoute(args, opts.route);
      if (opts.dryRun) args.push("--dry-run");
      const proc = spawn("bun", [RUN, ...args.slice(1)], { cwd: ROOT, stdio: "inherit", env: process.env });
      return await new Promise<number>((r) => proc.on("close", (c) => r(c ?? 1)));
    });
  const nextSlices = opts.nextSlices ?? (() => eligibleSlices(repo));

  let runs = 0;
  let lastChecks: CheckOutcome[] = [];
  let passing = 0;
  let stalled = 0;
  let detours = opts.allowDetour ? (opts.detourBudget ?? 1) : 0;

  for (let i = 0; i < maxRuns; i++) {
    log(`\n── pursue ${i + 1}/${maxRuns} · ${parseGoal(text).title}`);
    lastChecks = await runChecks(repo, checks);
    for (const c of lastChecks) log(`   ${c.exit === 0 ? "✓" : "✗"} check: ${c.cmd} (${c.ms}ms)`);
    if (lastChecks.every((c) => c.exit === 0)) {
      const evidence = evidenceOf(lastChecks);
      await markAchieved(repo, `checks passed: ${evidence}`, { by: "harbor pursue" });
      return {
        status: "done",
        reason: "met",
        runs,
        checks: lastChecks,
        evidence,
        message: `goal met — ${evidence}`,
      };
    }
    // Direction check (issue #26): a correct gate is not a moved goal. If N runs pass without a check flipping, stop
    // and demand a re-plan instead of grinding through the whole queue.
    const passingNow = lastChecks.filter((c) => c.exit === 0).length;
    if (passingNow > passing) {
      passing = passingNow;
      stalled = 0;
    } else {
      stalled++;
    }
    if (stalled >= (opts.maxStalled ?? 3)) {
      await appendMemory(repo, "questions", `pursue: goal stalled — ${stalled} run(s) without a check moving (${evidenceOf(lastChecks)})`, {
        by: "harbor",
      });
      return {
        status: "stopped",
        reason: "stalled",
        runs,
        checks: lastChecks,
        message: `stopped: no check moved in ${stalled} run(s) — re-plan the path before spending more budget`,
      };
    }

    if (opts.dryRun) {
      log("   (dry-run: not running a slice)");
      break;
    }

    const queue = await nextSlices();
    if (!queue.length) {
      await appendMemory(repo, "questions", `pursue: goal is not met and the queue is empty — add a slice that moves it (${evidenceOf(lastChecks)})`, {
        by: "harbor",
      });
      return {
        status: "stopped",
        reason: "no-queue",
        runs,
        checks: lastChecks,
        message: `stopped: no eligible slice. Failing check: ${lastChecks.find((c) => c.exit !== 0)?.cmd ?? "?"}`,
      };
    }

    // Only slices that claim to advance an unmet check are goal work; anything else is a detour and needs an explicit
    // allowance (and a budget), so research spikes stay bounded.
    const unmet = lastChecks.filter((c) => c.exit !== 0).map((c) => c.cmd);
    const scored: { path: string; advances?: string; unknown?: boolean }[] = [];
    for (const path of queue) {
      const text = await Bun.file(path).text().catch(() => null);
      // An unreadable slice cannot be judged: treat it as advancing rather than starving the loop on a path that does
      // not exist (tests, or a queue entry removed between listing and picking).
      scored.push(text === null ? { path, unknown: true } : { path, advances: advancesOf(text) });
    }
    const advancing = scored.filter((s) => s.unknown || advancesMatch(s.advances, unmet));
    let slice = advancing[0]?.path ?? "";
    if (!slice) {
      if (detours > 0 && scored[0]) {
        slice = scored[0].path;
        detours--;
        log(`→ detour (${detours} left): ${slice} does not name an unmet check`);
      } else {
        await appendMemory(
          repo,
          "questions",
          `pursue: no eligible slice advances an unmet check — add \`**Advances:**\` to a slice or allow a detour (${unmet.join("; ")})`,
          { by: "harbor" },
        );
        return {
          status: "stopped",
          reason: "no-advance",
          runs,
          checks: lastChecks,
          message: `stopped: ${scored.length} eligible slice(s), none advances an unmet check — the goal is being starved by unrelated work`,
        };
      }
    }
    log(`→ slice: ${slice}`);
    runs++;
    const exit = await runSlice(slice);
    if (exit !== 0) {
      return {
        status: "stopped",
        reason: "run-failed",
        runs,
        checks: lastChecks,
        message: `stopped: ${slice} did not pass its gate (exit ${exit}); the goal is not met`,
      };
    }
    // A run can pass the gate and still end `dirty`: the worktree had uncommitted work that was salvaged to wip/*.
    // Continuing toward the goal from a green-but-unsaved tree is how work gets lost twice.
    const last = await (opts.statusOfLastRun ?? lastRunStatus)();
    if (last === "dirty") {
      return {
        status: "stopped",
        reason: "dirty",
        runs,
        checks: lastChecks,
        message: `stopped: ${slice} passed the gate but its worktree was dirty (salvaged to wip/*); inspect before continuing`,
      };
    }
  }

  const failing = lastChecks.find((c) => c.exit !== 0);
  await appendMemory(
    repo,
    "questions",
    `pursue: budget exhausted after ${runs} run(s) — still failing: ${failing ? `\`${failing.cmd}\` (exit ${failing.exit})` : "nothing re-checked"}`,
    { by: "harbor" },
  );
  return {
    status: "stopped",
    reason: "budget",
    runs,
    checks: lastChecks,
    message: `stopped: ${runs} run(s) used, goal still not met${failing ? ` — \`${failing.cmd}\` exits ${failing.exit}` : ""}`,
  };
}

/* -------------------------------------------------------------------- CLI */

function argOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const json = argv.includes("--json");
  const repo = resolve(argOf(argv, "--repo") ?? process.cwd());
  const maxRuns = Number(argOf(argv, "--max-runs") ?? "6") || 6;
  const detourArg = argOf(argv, "--allow-detour");
  const res = await pursue({
    repo,
    maxRuns,
    allowDetour: detourArg !== undefined,
    detourBudget: Number(detourArg ?? "0") || 1,
    maxStalled: Number(argOf(argv, "--max-stalled") ?? "3") || 3,
    profile: argOf(argv, "--profile"),
    recipe: argOf(argv, "--recipe"),
    agent: argOf(argv, "--agent"),
    route: parseAgentRoute(argv),
    dryRun: argv.includes("--dry-run"),
    ...(json ? { log: (l: string) => process.stderr.write(`${l}\n`) } : {}),
  });
  if (json) console.log(JSON.stringify(res, null, 2));
  else console.log(`\n${res.status.toUpperCase()} — ${res.message}`);
  process.exit(res.status === "done" ? 0 : 1);
}
