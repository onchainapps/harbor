#!/usr/bin/env bun
/**
 * doctor.ts — checks that the things harbor depends on are actually present and working.
 *
 * This is the executable half of POINTERS.md: a DEPEND entry that isn't checked is a DEPEND entry that
 * silently becomes optional. Exit 0 = armed, 1 = not armed, 2 = usage.
 *
 * Usage: bun workflow/src/doctor.ts --repo <path> [--max-age-min 720] [--json]
 */

import { existsSync, readFileSync } from "node:fs";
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
const profile = (arg(argv, "--profile") ?? process.env.HERMES_PROFILE ?? "").trim() || "default";
const exec = argv.includes("--exec");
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

/* --- the deny hook: WIRED, not merely present ------------------------------------------------ */
//
// Issue #1: this used to be `existsSync(repo/.hermes/hooks/block-destructive-git.mjs)`, which reads ARMED for a
// repo whose hook is never invoked. A hook that exists but is not in the profile's hooks.pre_tool_call is a file,
// not a guardrail. Check the wiring, the target on disk, and — optionally — that it behaves.

interface HookEntry {
  config: string;
  matcher: string;
  command: string;
}

/** Pull `command:`/`matcher:` pairs out of the `hooks:` block, without a YAML dependency. */
function hookEntries(home: string, prof: string): HookEntry[] {
  const configs = [join(home, ".hermes/config.yaml"), join(home, ".hermes/profiles", prof, "config.yaml")].filter(
    (p) => existsSync(p),
  );
  const out: HookEntry[] = [];
  for (const config of configs) {
    const lines = readFileSync(config, "utf8").split("\n");
    const start = lines.findIndex((l) => /^hooks:\s*$/.test(l.replace(/\s+$/, "")));
    if (start < 0) continue;
    let matcher = "*";
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i]!.replace(/\s+$/, "");
      if (!line.trim()) continue;
      if (/^\S/.test(line)) break; // next top-level key ends the block
      const m = /matcher:\s*(.+)$/.exec(line);
      if (m) matcher = m[1]!.trim();
      const c = /command:\s*(.+)$/.exec(line);
      if (c) out.push({ config, matcher, command: c[1]!.trim() });
    }
  }
  return out;
}

const home = process.env.HOME ?? "";
const hooked = hookEntries(home, profile);

if (hooked.length === 0) {
  add(
    "hook:wired",
    "fail",
    `no pre_tool_call hook wired for profile '${profile}' — the loop would rely on prompt instructions alone. Do not arm.`,
  );
} else {
  for (const h of hooked) {
    const ok = existsSync(h.command);
    add(
      "hook:wired",
      ok ? "ok" : "fail",
      ok
        ? `${profile} ${h.matcher} → ${h.command.split("/").slice(-1)[0]}`
        : `wired but missing on disk: ${h.command}`,
    );
  }
}

// Drift: a hook file in this repo that no wiring points at. Present, therefore trusted, therefore dead.
const repoHooks = join(repo, ".hermes/hooks");
if (existsSync(repoHooks)) {
  const wiredPaths = new Set(hooked.map((h) => h.command));
  const glob = new Bun.Glob("*.mjs");
  for await (const f of glob.scan(repoHooks)) {
    if (f.includes("test") || f.includes(".kit.")) continue;
    const full = join(repoHooks, f);
    if (!wiredPaths.has(full)) {
      add(
        "hook:drift",
        "warn",
        `${f} sits in this repo but the profile wiring points elsewhere — present is not wired`,
      );
    }
  }
}

// Behaviour: run the hook's own test if it ships one. Presence is a claim; this is the check.
if (exec && hooked.length > 0) {
  for (const h of hooked) {
    const dir = h.command.slice(0, h.command.lastIndexOf("/"));
    const base = h.command.slice(h.command.lastIndexOf("/") + 1);
    const stem = base.replace(/\.mjs$/, "");
    // Sibling tests are named by convention, not by rule (`test-destructive-git.mjs` for
    // `block-destructive-git.mjs`), so collect them and pick the first non-vitest one that looks related.
    const files: string[] = [];
    for await (const f of new Bun.Glob("*test*.mjs").scan(dir)) files.push(join(dir, f));
    const runnable = files.filter(
      (p) => !/(?:from\s+["']vitest["']|require\(\s*["']vitest["']\s*\)|import\s+["']vitest["'])/.test(readFileSync(p, "utf8")),
    );
    const key = stem.split("-").pop() ?? stem;
    const candidate =
      runnable.find((p) => p.endsWith(`test-${stem}.mjs`)) ??
      runnable.find((p) => p.toLowerCase().includes(key.toLowerCase())) ??
      runnable[0];
    if (!candidate) {
      add(
        "hook:behaviour",
        "warn",
        files.length
          ? `${stem} ships only a vitest suite — wiring checked, behaviour not (run it with vitest)`
          : `no sibling test for ${base} — wiring checked, behaviour not`,
      );
      continue;
    }
    const p = Bun.spawnSync(["bun", candidate], { stdout: "pipe", stderr: "pipe" });
    add(
      "hook:behaviour",
      p.exitCode === 0 ? "ok" : "fail",
      p.exitCode === 0 ? `${base} passes its own test` : `${base} FAILED its own test (exit ${p.exitCode})`,
    );
  }
}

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
