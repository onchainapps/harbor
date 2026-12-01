#!/usr/bin/env bun
/**
 * doctor.ts — checks that the things harbor depends on are actually present and working.
 *
 * This is the executable half of POINTERS.md: a DEPEND entry that isn't checked is a DEPEND entry that
 * silently becomes optional. Exit 0 = armed, 1 = not armed, 2 = usage.
 *
 * Usage: bun workflow/src/doctor.ts --repo <path> [--max-age-min 720] [--json]
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

type Level = "ok" | "warn" | "fail";

interface Check {
  id: string;
  level: Level;
  detail: string;
}

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const RECIPES = join(ROOT, "workflow/recipes");
const EVIDENCE = join(ROOT, ".harbor/evidence");

function arg(argv: string[], name: string, fallback = ""): string {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? fallback) : fallback;
}

const argv = Bun.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.error("usage: bun workflow/src/doctor.ts --repo <path> [--max-age-min N] [--json]");
  process.exit(2);
}
const repoArg = arg(argv, "--repo");
const maxAgeMin = Number(arg(argv, "--max-age-min", "720"));
const json = argv.includes("--json");

if (!repoArg) {
  console.error("doctor: --repo is required");
  process.exit(2);
}

const repo = resolve(repoArg);
const checks: Check[] = [];
const add = (id: string, level: Level, detail: string) => checks.push({ id, level, detail });

/* --- the floor: is there anything to gate at all? --- */

if (!existsSync(repo)) {
  add("repo", "fail", `does not exist: ${repo}`);
} else if (!existsSync(join(repo, ".git"))) {
  add("repo", "fail", `${repo} is not a git repo — no worktrees, no branches, no rollback`);
} else {
  add("repo", "ok", repo);
}

/* --- recipes: the gate must be defined and named for this repo --- */

let recipeCount = 0;
let repoRecipes: string[] = [];
let repoRecipePath = "";
try {
  const glob = new Bun.Glob("*.json");
  for await (const f of glob.scan(RECIPES)) {
    recipeCount++;
    const p = join(RECIPES, f);
    try {
      const r = (await Bun.file(p).json()) as { repo?: string; steps?: unknown[] };
      if (r.repo && resolve(r.repo) === repo) repoRecipes.push(f.replace(/\.json$/, ""));
      if (!r.steps?.length) add(`recipe:${f}`, "warn", "has no steps");
    } catch {
      add(`recipe:${f}`, "fail", "is not valid JSON");
    }
  }
} catch {
  add("recipes", "fail", `no recipes directory at ${RECIPES}`);
}
// A repo may have several gates (fast loop gate + slow pre-merge gate). The shortest name is the fast one:
// `repo` before `repo-bundle`. That is a convention, so it is written down here rather than guessed.
repoRecipes.sort((a, b) => a.length - b.length || a.localeCompare(b));
const repoRecipe = repoRecipes[0] ?? null;
if (repoRecipe) repoRecipePath = join(RECIPES, `${repoRecipe}.json`);
add(
  "recipes",
  repoRecipe ? "ok" : "fail",
  repoRecipe
    ? `${recipeCount} defined, "${repoRecipe}" targets this repo${repoRecipes.length > 1 ? ` (+ ${repoRecipes.length - 1} slower gate(s))` : ""}`
    : `${recipeCount} defined, none targets ${repo} — the loop cannot start without a gate`,
);

/* --- evidence: has the gate actually run recently, and did it pass? --- */

if (existsSync(EVIDENCE)) {
  const glob = new Bun.Glob("*.json");
  let newest: { file: string; at: Date; verdict: string } | null = null;
  for await (const f of glob.scan(EVIDENCE)) {
    if (!repoRecipe || !f.includes(repoRecipe.replace(/[^\w.-]/g, "_"))) continue;
    const at = Bun.file(join(EVIDENCE, f)).lastModified;
    const d = new Date(at);
    if (!newest || d > newest.at) {
      try {
        const j = (await Bun.file(join(EVIDENCE, f)).json()) as { verdict?: string };
        newest = { file: f, at: d, verdict: j.verdict ?? "?" };
      } catch {
        /* ignore unreadable evidence */
      }
    }
  }
  if (!newest) {
    add("evidence", "warn", "gate has never run for this repo — run `harbor gate` first");
  } else {
    const ageMin = Math.round((Date.now() - newest.at.getTime()) / 60000);
    const stale = ageMin > maxAgeMin;
    add(
      "evidence",
      newest.verdict === "pass" && !stale ? "ok" : stale ? "warn" : "fail",
      `last ${newest.verdict} ${ageMin}m ago${stale ? ` (older than ${maxAgeMin}m — re-run before arming)` : ""}`,
    );
  }
} else {
  add("evidence", "warn", "no evidence directory yet");
}

/* --- DEPEND pointers, per POINTERS.md --- */

const skillDir = join(repo, ".hermes/skills");
const DEPEND_SKILLS = ["task-kickoff-brief", "gauntlet-loop", "visual-verification-gate"];
if (existsSync(skillDir)) {
  for (const s of DEPEND_SKILLS) {
    const p = join(skillDir, s, "SKILL.md");
    add(`skill:${s}`, existsSync(p) ? "ok" : "warn", existsSync(p) ? "present" : "absent — load path differs or skill not installed");
  }
} else {
  add("skills", "warn", `no .hermes/skills in repo — repo-specific skills not found (fine if this repo has none)`);
}

const hook = join(repo, ".hermes/hooks/block-destructive-git.mjs");
add(
  "hook:deny",
  existsSync(hook) ? "ok" : "fail",
  existsSync(hook)
    ? "destructive-git deny hook present"
    : "no deny hook — the loop would rely on prompt instructions alone. Do not arm.",
);

/* --- the toolchain itself --- */

add("bun", "ok", `v${Bun.version}`);

/* --- report --- */

const fails = checks.filter((c) => c.level === "fail");
const warns = checks.filter((c) => c.level === "warn");
const armed = fails.length === 0;

if (json) {
  console.log(JSON.stringify({ repo, armed, checks }, null, 2));
} else {
  const sym: Record<Level, string> = { ok: "✓", warn: "!", fail: "✗" };
  console.log(`doctor  ${repo}\n`);
  for (const c of checks) console.log(`  ${sym[c.level]} ${c.id.padEnd(28)} ${c.detail}`);
  console.log(
    `\n${armed ? "ARMED" : "NOT ARMED"} — ${fails.length} failure(s), ${warns.length} warning(s)`,
  );
}

process.exit(armed ? 0 : 1);
