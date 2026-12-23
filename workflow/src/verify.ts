#!/usr/bin/env bun
/**
 * verify.ts — the gate.
 *
 * Runs a recipe (an ordered list of commands) in a repo and returns a verdict a stranger could reproduce.
 * No dependencies, no Hermes imports: if `bun` runs, this runs — under cron, under any agent profile,
 * under CI, or by hand.
 *
 * Usage:
 *   bun workflow/src/verify.ts --recipe mirror-trader
 *   bun workflow/src/verify.ts --recipe ./workflow/recipes/x.json --repo /path/to/repo
 *   bun workflow/src/verify.ts --recipe mirror-trader --json     # machine output only
 *   bun workflow/src/verify.ts --recipe mirror-trader --pr       # PR-ready evidence block
 *
 * Exit: 0 = pass, 1 = fail, 2 = usage/recipe error.
 */

import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadRecipe as loadRecipeShared, recipeRepoPath, type Recipe, type Step } from "./recipe.ts";
import { acquireLeases, leasesFor, releaseLeases } from "./leases.ts";
import { MEMORY_FILE, openQuestions, readMemory } from "./memory.ts";
import { captureMetrics, compareGolden } from "./probe.ts";
import { checkStepLog, type LogFinding } from "./log.ts";

interface StepResult {
  id: string;
  cmd: string;
  exit: number | null;
  ms: number;
  status: StepStatus;
  tail: string[]; // last lines of output
  /** Numbers pulled out of the output by `capture`, e.g. `{ toks: 61.2 }`. */
  metrics?: Record<string, number>;
  /** Golden-file probe result when the step declared `golden`. */
  probe?: { golden: string; ok: boolean; detail: string };
  /** What the step's log said, when the step declared `log` or `expect`. */
  log?: LogFinding;
}

// A fixed vocabulary, borrowed from Selûne's evidence records: a missing tool is not a failing test, and telling
// them apart is what stops you debugging a phantom at 02:00. No "skipped": a step that does not run is not allowed
// to exist — the run stops at the first failure. "blocked" is ours: the environment cannot give this gate what it
// needs (a port another cycle holds), which is neither the code's fault nor a missing binary.
type StepStatus = "passed" | "failed" | "timeout" | "tool-error" | "blocked";

interface Verdict {
  verdict: "pass" | "fail";
  status: StepStatus;
  digest: string; // sha256 of the record body, so the file cannot be edited into a pass
  recipe: string;
  repo: string;
  startedAt: string;
  ms: number;
  steps: StepResult[];
  failedOn?: string;
  /** Every captured number, namespaced by step id (`spec5.toks`). The evidence trail for a speed bar. */
  metrics?: Record<string, number>;
  /** The newest unresolved entries from the repo's MEMORY.md, printed next to the verdict. Never affects pass/fail. */
  openQuestions?: string[];
}

const HERE = dirname(new URL(import.meta.url).pathname);
const REPO_ROOT = resolve(HERE, "../..");
const RECIPES_DIR = join(REPO_ROOT, "workflow/recipes");
const EVIDENCE_DIR = join(REPO_ROOT, ".harbor/evidence");
const TAIL_LINES = 25;

interface Args {
  recipe: string;
  repo: string;
  json: boolean;
  pr: boolean;
  /** Deliberate human override: record a protect violation as a warning instead of a failure. */
  allowProtected: boolean;
}

function usage(msg?: string): never {
  if (msg) console.error(`verify: ${msg}`);
  console.error("usage: bun workflow/src/verify.ts --recipe <name|path> [--repo DIR] [--json] [--pr] [--allow-protected]");
  process.exit(2);
}

function parseArgs(argv: string[]): Args {
  const out: Args = { recipe: "", repo: "", json: false, pr: false, allowProtected: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--recipe") out.recipe = argv[++i] ?? "";
    else if (a === "--repo") out.repo = argv[++i] ?? "";
    else if (a === "--json") out.json = true;
    else if (a === "--pr") out.pr = true;
    else if (a === "--allow-protected") out.allowProtected = true;
    else if (a === "--help" || a === "-h") usage();
    else usage(`unknown argument: ${a}`);
  }
  if (!out.recipe) usage("--recipe is required");
  return out;
}

async function loadRecipeForGate(ref: string): Promise<Recipe> {
  try {
    return await loadRecipeShared(ref);
  } catch (err) {
    usage(err instanceof Error ? err.message : String(err));
  }
}

async function runStep(repo: string, step: Step, sandbox: "none" | "bwrap" = "none"): Promise<StepResult> {
  const started = performance.now();
  // bwrap: read-only root, the worktree writable, private /tmp, own pid namespace, dies with the parent.
  // Network is deliberately NOT unshared — `bun install` has to reach the registry.
  const argv =
    sandbox === "bwrap"
      ? [
          "bwrap",
          "--ro-bind", "/", "/",
          "--dev", "/dev",
          "--proc", "/proc",
          "--tmpfs", "/tmp",
          "--bind", repo, repo,
          "--die-with-parent",
          "--unshare-pid",
          "--chdir", repo,
          "bash", "-c", step.cmd,
        ]
      : ["bash", "-c", step.cmd];
  const proc = Bun.spawn(argv, {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      // -c, not -lc: a login shell prints profile noise into the evidence.
      // Bun is prepended explicitly so cron (no profile) still resolves it.
      PATH: `${process.env.HOME}/.bun/bin:${process.env.PATH ?? ""}`,
      CI: "1",
      FORCE_COLOR: "0",
    },
  });

  const timeoutMs = (step.timeoutSec ?? 900) * 1000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exit = await proc.exited;
  clearTimeout(timer);

  const lines = `${stdout}\n${stderr}`
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);

  // stream a little so a long step isn't silent
  for (const l of lines.slice(-5)) console.error(`   | ${l}`);

  const missingTool =
    exit === 127 || /command not found|No such file or directory: .*\bbin\//.test(stderr);

  // Measurements and probes only make sense for a step that ran. A failing step's output is evidence, not a metric.
  let metrics: Record<string, number> | undefined;
  if (step.capture && exit === 0) {
    try {
      metrics = captureMetrics(step.capture, `${stdout}\n${stderr}`);
    } catch (err) {
      console.error(`   ! ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const probe = step.golden && exit === 0 ? await compareGolden(repo, step) : undefined;
  // Read the log whether or not the step exited 0: a crashed program's last lines are the evidence for why.
  const logFinding = await checkStepLog(repo, step, `${stdout}\n${stderr}`);
  const logFailed = logFinding?.ok === false;

  const status: StepStatus = timedOut
    ? "timeout"
    : exit === 0
      ? probe && !probe.ok
        ? "failed"
        : logFailed
          ? "failed"
          : "passed"
      : missingTool
        ? "tool-error"
        : "failed";

  return {
    id: step.id,
    cmd: step.cmd,
    exit,
    ms: Math.round(performance.now() - started),

    status,
    tail: [
      ...lines.slice(-TAIL_LINES),
      ...(probe && !probe.ok ? [`probe failed: ${probe.detail}`] : []),
      ...(logFailed ? [...logFinding!.reasons, ...(logFinding!.record?.tail ?? []).map((l) => `log| ${l}`)] : []),
    ],
    ...(metrics && Object.keys(metrics).length ? { metrics } : {}),
    ...(probe ? { probe } : {}),
    ...(logFinding ? { log: logFinding } : {}),
  };
}

/** sha256 over the record body — the digest goes in the filename and is recomputed on read. */
function digestOf(body: unknown): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
}

/* ------------------------------------------------------------------ guard */

async function git(repo: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return { code: await p.exited, out, err };
}

/**
 * Held-out guard. Fails the gate when the working tree changes a protected path.
 *
 * Two sources are checked, because either alone is a hole:
 *   - `git diff --name-only <base>`  → committed changes on this branch
 *   - `git ls-files --others`        → new untracked files (how you add a held-out test)
 */
async function runGuard(repo: string, protect: string[], base: string, allow = false): Promise<StepResult> {
  const t0 = performance.now();
  const id = "guard:protected";
  const norm = (p: string) => p.replace(/^\.\//, "");

  // No `base` in the recipe? Detect one rather than defaulting to a guess: plenty of repos are `master`,
  // not `main`, and a wrong default would either fail closed forever or, worse, diff against nothing.
  let ref = base;
  const candidates = ref ? [ref] : ["main", "master", "origin/HEAD"];
  for (const c of candidates) {
    const r = await git(repo, ["rev-parse", "--verify", "--quiet", `${c}^{commit}`]);
    if (r.code === 0) {
      ref = c;
      break;
    }
  }
  if (!ref || (await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).code !== 0) {
    return {
      id,
      cmd: `git diff --name-only <base>`,
      exit: null,
      ms: Math.round(performance.now() - t0),
      status: "tool-error",
      tail: [
        `no usable base ref (tried ${candidates.join(", ")}) — cannot prove the held-out paths are untouched`,
      ],
    };
  }

  const [diff, untracked] = await Promise.all([
    git(repo, ["diff", "--name-only", base]),
    git(repo, ["ls-files", "--others", "--exclude-standard"]),
  ]);

  const changed = [...diff.out.split("\n"), ...untracked.out.split("\n")]
    .map((l) => norm(l.trim()))
    .filter(Boolean);

  const hits = changed.filter((f) => protect.some((p) => f === norm(p) || f.startsWith(norm(p))));

  return {
    id,
    cmd: `git diff --name-only ${base} (protect: ${protect.join(", ")})`,
    exit: hits.length ? 1 : 0,
    ms: Math.round(performance.now() - t0),
    // A deliberate override is recorded as an override, not as a pass. The evidence says a protected path moved.
    status: hits.length && !allow ? "failed" : "passed",
    tail: hits.length
      ? allow
        ? [
            `OVERRIDE: protected path(s) modified with --allow-protected: ${hits.join(", ")}`,
            "This verdict is only valid if a human made the change on purpose.",
          ]
        : [
            `protected path modified: ${hits.join(", ")}`,
            "Reverse the change; paths a recipe lists under `protect` are a human decision, not the agent's.",
          ]
      : [`${changed.length} changed path(s), none protected`],
  };
}

const args = parseArgs(Bun.argv.slice(2));
const recipe = await loadRecipeForGate(args.recipe);

if (recipe.sandbox === "bwrap" && !Bun.which("bwrap")) {
  usage(`recipe '${recipe.name}' asks for bwrap but it is not on PATH — install bubblewrap or set sandbox: "none"`);
}
const repo = args.repo ? resolve(args.repo) : recipe.repo ? recipeRepoPath(recipe.repo) : process.cwd();

if (!existsSync(repo)) usage(`repo does not exist: ${repo}`);

const startedAt = new Date().toISOString();
const t0 = performance.now();
const results: StepResult[] = [];
let failedOn: string | undefined;

if (!args.json) console.error(`gate: ${recipe.name}  repo: ${repo}\n`);

// Exclusive resources are taken before the guard and before any step: if another run holds the cards or the port,
// every command below would fail for a reason that looks like a code bug.
const leaseResources = leasesFor(recipe);
let leased: Awaited<ReturnType<typeof acquireLeases>>["handles"] = [];
if (leaseResources.length) {
  const grabbed = await acquireLeases(leaseResources, { dir: join(REPO_ROOT, ".harbor/leases"), slice: recipe.name });
  leased = grabbed.handles;
  const result: StepResult = {
    id: "leases",
    cmd: `acquire ${leaseResources.join(", ")}`,
    exit: grabbed.conflicts.length ? 1 : 0,
    ms: 0,
    status: grabbed.conflicts.length ? "blocked" : "passed",
    tail: grabbed.conflicts.length
      ? [
          ...grabbed.conflicts.map((c) => c.reason),
          "Another run holds this resource. Gates that need hardware need it exclusively — stagger, or raise the lease timeout.",
        ]
      : [`${leaseResources.join(", ")} acquired`],
  };
  results.push(result);
  if (grabbed.conflicts.length) {
    failedOn = result.id;
    if (!args.json) {
      console.error(`→ leases  [${leaseResources.join(", ")}]`);
      for (const l of result.tail) console.error(`   | ${l}`);
      console.error("✗ leases blocked\n");
    }
  } else if (!args.json) {
    console.error(`✓ leases  ${leaseResources.join(", ")}\n`);
  }
}

// Held-out guard runs first: if a protected path was touched, no command is worth running.
if (recipe.protect?.length && !failedOn) {
  if (!args.json) console.error(`→ guard:protected  [${recipe.protect.join(", ")}]`);
  const g = await runGuard(repo, recipe.protect, recipe.base ?? "main", args.allowProtected);
  results.push(g);
  if (!args.json) for (const l of g.tail) console.error(`   | ${l}`);
  if (g.status !== "passed") {
    failedOn = g.id;
    if (!args.json) console.error(`✗ ${g.id} ${g.status} in ${g.ms}ms\n`);
  } else if (!args.json) {
    console.error(`✓ ${g.id} ${g.ms}ms\n`);
  }
}

for (const step of failedOn ? [] : recipe.steps) {
  if (!args.json) console.error(`→ ${step.id}: ${step.cmd}`);
  const r = await runStep(repo, step, recipe.sandbox ?? "none");
  results.push(r);
  if (!args.json && r.metrics) {
    for (const [k, v] of Object.entries(r.metrics)) console.error(`   · ${k} = ${v}`);
  }
  if (!args.json && r.probe) console.error(`   · probe ${r.probe.ok ? "ok" : "FAILED"}: ${r.probe.detail}`);
  if (!args.json && r.log) {
    if (r.log.record)
      console.error(
        `   · log ${r.log.record.path}: ${r.log.record.lines} lines, ${r.log.record.bytes}b, ${r.log.record.digest}`,
      );
    for (const x of r.log.reasons) console.error(`   ! ${x}`);
    // On failure the end of the log is the answer to "and then what happened?" — show it, not just the path.
    if (!r.log.ok && r.log.record) {
      for (const l of r.log.record.tail.slice(-5)) console.error(`   log| ${l}`);
    }
  }

  const required = step.required !== false;
  const rejected = r.exit !== 0 || r.probe?.ok === false || r.log?.ok === false;
  if (rejected && required) {
    failedOn = step.id;
    const why =
      r.exit !== 0
        ? `exited ${r.exit}`
        : r.probe?.ok === false
          ? "failed its probe"
          : "failed its log check";
    if (!args.json) console.error(`✗ ${step.id} ${why} in ${r.ms}ms\n`);
    break;
  }
  if (!args.json) console.error(`✓ ${step.id} ${r.ms}ms\n`);
}

// Overall status is the status of the step that stopped the run, or "passed".
const failedStep = failedOn ? results.find((r) => r.id === failedOn) : undefined;
const status: StepStatus = failedStep?.status ?? "passed";

// The frontier, on the one screen a session always reads. Best-effort: an unreadable or unparseable memory file
// must never turn a code verdict into a failure, so this is bounded and swallowed.
let questions: string[] = [];
try {
  questions = openQuestions(await readMemory(repo), 3);
} catch {
  questions = [];
}

const body = {
  verdict: failedOn ? ("fail" as const) : ("pass" as const),
  status,
  recipe: recipe.name,
  repo,
  startedAt,
  ms: Math.round(performance.now() - t0),
  steps: results,
  ...(failedOn ? { failedOn } : {}),
  ...(() => {
    // Namespaced metrics, so two steps can both report `toks` without colliding, and so a diff of two evidence files
    // shows exactly which measurement moved.
    const all: Record<string, number> = {};
    for (const s of results) for (const [k, v] of Object.entries(s.metrics ?? {})) all[`${s.id}.${k}`] = v;
    return Object.keys(all).length ? { metrics: all } : {};
  })(),
  ...(questions.length ? { openQuestions: questions } : {}),
};
const digest = digestOf(body);
const verdict: Verdict = { ...body, digest } as Verdict;

await mkdir(EVIDENCE_DIR, { recursive: true });
const stamp = startedAt.replace(/[:.]/g, "-");
const evidencePath = join(
  EVIDENCE_DIR,
  `${stamp}-${recipe.name.replace(/[^\w.-]/g, "_")}-${digest}.json`,
);
await Bun.write(evidencePath, `${JSON.stringify(verdict, null, 2)}\n`);

if (args.json) {
  console.log(JSON.stringify(verdict, null, 2));
} else if (args.pr) {
  const secs = (verdict.ms / 1000).toFixed(1);
  const out: string[] = [];
  out.push(
    `**Gate:** \`${recipe.name}\` — **${verdict.verdict}** (${verdict.status}) in ${secs}s · evidence \`${digest}\``,
    "",
  );
  out.push("| step | cmd | status | exit | ms |");
  out.push("|---|---|---|---|---|");
  for (const s of verdict.steps) out.push(`| ${s.id} | \`${s.cmd}\` | ${s.status} | ${s.exit} | ${s.ms} |`);
  if (failedOn) {
    const step = verdict.steps.find((s) => s.id === failedOn)!;
    const note =
      step.status === "tool-error"
        ? "\n**tool-error** — the command was not found. This is a missing dependency, not a failing test."
        : step.status === "timeout"
          ? "\n**timeout** — the step was killed. Check whether the environment is slow or hung."
          : "";
    out.push("", `Failing output (\`${failedOn}\`), last lines:`, "```", ...step.tail, "```", note);
  }
  if (questions.length) {
    out.push("", `**Open questions** (from \`${MEMORY_FILE}\` — the frontier; the gate says nothing about them):`);
    for (const q of questions) out.push(`- ${q}`);
  }
  out.push("", `Evidence: \`${evidencePath}\``);
  console.log(out.join("\n"));
} else {
  const secs = (verdict.ms / 1000).toFixed(1);
  console.log(
    `${verdict.verdict.toUpperCase()}  ${recipe.name}  ${verdict.status}  ${secs}s  (${results.length} steps)  ${digest}`,
  );
  console.log(`evidence: ${evidencePath}`);
  if (questions.length) {
    console.log(`\nopen questions — ${MEMORY_FILE} (newest ${questions.length}, unresolved):`);
    for (const q of questions) console.log(`  · ${q}`);
  }
}

// Always release: a lease that outlives its run blocks every later run until someone deletes it by hand.
process.on("exit", () => releaseLeases(leased));
process.exit(verdict.verdict === "pass" ? 0 : 1);
