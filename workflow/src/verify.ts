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
  steps: Step[];
}

interface StepResult {
  id: string;
  cmd: string;
  exit: number | null;
  ms: number;
  skipped: boolean;
  tail: string[]; // last lines of output
}

interface Verdict {
  verdict: "pass" | "fail";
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
  const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);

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

  return {
    id: step.id,
    cmd: step.cmd,
    exit,
    ms: Math.round(performance.now() - started),
    skipped: false,
    tail: lines.slice(-TAIL_LINES),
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

for (const step of recipe.steps) {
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

const verdict: Verdict = {
  verdict: failedOn ? "fail" : "pass",
  recipe: recipe.name,
  repo,
  startedAt,
  ms: Math.round(performance.now() - t0),
  steps: results,
  ...(failedOn ? { failedOn } : {}),
};

await mkdir(EVIDENCE_DIR, { recursive: true });
const stamp = startedAt.replace(/[:.]/g, "-");
const evidencePath = join(EVIDENCE_DIR, `${stamp}-${recipe.name.replace(/[^\w.-]/g, "_")}.json`);
await Bun.write(evidencePath, `${JSON.stringify(verdict, null, 2)}\n`);

if (args.json) {
  console.log(JSON.stringify(verdict, null, 2));
} else if (args.pr) {
  const secs = (verdict.ms / 1000).toFixed(1);
  const out: string[] = [];
  out.push(`**Gate:** \`${recipe.name}\` — **${verdict.verdict}** in ${secs}s`, "");
  out.push("| step | cmd | exit | ms |");
  out.push("|---|---|---|---|");
  for (const s of verdict.steps) out.push(`| ${s.id} | \`${s.cmd}\` | ${s.exit} | ${s.ms} |`);
  if (failedOn) {
    const step = verdict.steps.find((s) => s.id === failedOn)!;
    out.push("", `Failing output (\`${failedOn}\`), last lines:`, "```", ...step.tail, "```");
  }
  out.push("", `Evidence: \`${evidencePath}\``);
  console.log(out.join("\n"));
} else {
  const secs = (verdict.ms / 1000).toFixed(1);
  console.log(`${verdict.verdict.toUpperCase()}  ${recipe.name}  ${secs}s  (${results.length} steps)`);
  console.log(`evidence: ${evidencePath}`);
}

process.exit(verdict.verdict === "pass" ? 0 : 1);
