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
import { dirname, isAbsolute, join, resolve } from "node:path";

interface Step {
  id: string;
  cmd: string;
  timeoutSec?: number;
  required?: boolean; // default true
}

interface Recipe {
  name: string;
  repo?: string;
  notes?: string;
  /** Ref the guard diffs against. Default "main". */
  base?: string;
  /**
   * Held-out paths. A change touching any of these fails the gate before any command runs.
   * This is the mechanism that stops an agent weakening the test it is being graded by.
   */
  protect?: string[];
  /**
   * Environment prep for a FRESH worktree. Not part of the gate: verify.ts ignores this key; run.ts executes
   * it after creating the worktree, because a worktree is born without node_modules (LESSONS L4).
   */
  bootstrap?: string[];
  /** Skills the agent must load for this repo's slices (passed through to the harness). */
  skills?: string[];
  steps: Step[];
}

interface StepResult {
  id: string;
  cmd: string;
  exit: number | null;
  ms: number;
  status: StepStatus;
  tail: string[]; // last lines of output
}

// A fixed vocabulary, borrowed from Selûne's evidence records: a missing tool is not a failing test,
// and telling them apart is what stops you debugging a phantom at 02:00.
// No "skipped": a step that does not run is not allowed to exist — the run stops at the first failure.
type StepStatus = "passed" | "failed" | "timeout" | "tool-error";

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
}

const HERE = dirname(new URL(import.meta.url).pathname);
const REPO_ROOT = resolve(HERE, "../..");
const RECIPES_DIR = join(REPO_ROOT, "workflow/recipes");
const EVIDENCE_DIR = join(REPO_ROOT, ".harbor/evidence");
const TAIL_LINES = 25;

function usage(msg?: string): never {
  if (msg) console.error(`verify: ${msg}`);
  console.error("usage: bun workflow/src/verify.ts --recipe <name|path> [--repo DIR] [--json] [--pr]");
  process.exit(2);
}

function parseArgs(argv: string[]) {
  const out = { recipe: "", repo: "", json: false, pr: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--recipe") out.recipe = argv[++i] ?? "";
    else if (a === "--repo") out.repo = argv[++i] ?? "";
    else if (a === "--json") out.json = true;
    else if (a === "--pr") out.pr = true;
    else if (a === "--help" || a === "-h") usage();
    else usage(`unknown argument: ${a}`);
  }
  if (!out.recipe) usage("--recipe is required");
  return out;
}

async function loadRecipe(ref: string): Promise<Recipe> {
  const candidates = isAbsolute(ref)
    ? [ref]
    : [join(RECIPES_DIR, `${ref}.json`), join(RECIPES_DIR, ref), resolve(ref)];
  const path = candidates.find((p) => existsSync(p));
  if (!path) usage(`recipe not found: ${ref} (looked in ${RECIPES_DIR})`);

  const recipe = (await Bun.file(path!).json()) as Recipe;
  if (!recipe.steps?.length) usage(`recipe has no steps: ${path}`);
  for (const s of recipe.steps) {
    if (!s.id || !s.cmd) usage(`recipe step needs id and cmd: ${JSON.stringify(s)}`);
  }
  return recipe;
}

async function runStep(repo: string, step: Step): Promise<StepResult> {
  const started = performance.now();
  const proc = Bun.spawn(["bash", "-c", step.cmd], {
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

  const status: StepStatus = timedOut
    ? "timeout"
    : exit === 0
      ? "passed"
      : missingTool
        ? "tool-error"
        : "failed";

  return {
    id: step.id,
    cmd: step.cmd,
    exit,
    ms: Math.round(performance.now() - started),

    status,
    tail: lines.slice(-TAIL_LINES),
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
async function runGuard(repo: string, protect: string[], base: string): Promise<StepResult> {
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
    cmd: `git diff --name-only ${ref} (protect: ${protect.join(", ")})`,
    exit: hits.length ? 1 : 0,
    ms: Math.round(performance.now() - t0),
    status: hits.length ? "failed" : "passed",
    tail: hits.length
      ? [`held-out path modified: ${hits.join(", ")}`, "Reverse the change; held-out tests are not the agent's to edit."]
      : [`${changed.length} changed path(s), none protected`],
  };
}

const args = parseArgs(Bun.argv.slice(2));
const recipe = await loadRecipe(args.recipe);
const repo = resolve(args.repo || recipe.repo || process.cwd());

if (!existsSync(repo)) usage(`repo does not exist: ${repo}`);

const startedAt = new Date().toISOString();
const t0 = performance.now();
const results: StepResult[] = [];
let failedOn: string | undefined;

if (!args.json) console.error(`gate: ${recipe.name}  repo: ${repo}\n`);

// Held-out guard runs first: if a protected path was touched, no command is worth running.
if (recipe.protect?.length) {
  if (!args.json) console.error(`→ guard:protected  [${recipe.protect.join(", ")}]`);
  const g = await runGuard(repo, recipe.protect, recipe.base ?? "main");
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
  const r = await runStep(repo, step);
  results.push(r);

  const required = step.required !== false;
  if (r.exit !== 0 && required) {
    failedOn = step.id;
    if (!args.json) console.error(`✗ ${step.id} exited ${r.exit} in ${r.ms}ms\n`);
    break;
  }
  if (!args.json) console.error(`✓ ${step.id} ${r.ms}ms\n`);
}

// Overall status is the status of the step that stopped the run, or "passed".
const failedStep = failedOn ? results.find((r) => r.id === failedOn) : undefined;
const status: StepStatus = failedStep?.status ?? "passed";

const body = {
  verdict: failedOn ? ("fail" as const) : ("pass" as const),
  status,
  recipe: recipe.name,
  repo,
  startedAt,
  ms: Math.round(performance.now() - t0),
  steps: results,
  ...(failedOn ? { failedOn } : {}),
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
  out.push("", `Evidence: \`${evidencePath}\``);
  console.log(out.join("\n"));
} else {
  const secs = (verdict.ms / 1000).toFixed(1);
  console.log(
    `${verdict.verdict.toUpperCase()}  ${recipe.name}  ${verdict.status}  ${secs}s  (${results.length} steps)  ${digest}`,
  );
  console.log(`evidence: ${evidencePath}`);
}

process.exit(verdict.verdict === "pass" ? 0 : 1);
