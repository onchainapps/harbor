#!/usr/bin/env bun
/**
 * doctor.ts — checks that the things harbor depends on are actually present and working.
 *
 * This is the executable half of POINTERS.md: a DEPEND entry that isn't checked is a DEPEND entry that
 * silently becomes optional. Exit 0 = armed, 1 = not armed, 2 = usage.
 *
 * Usage: bun workflow/src/doctor.ts --repo <path> [--max-age-min 720] [--json]
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { listRecipes, pickGate } from "./recipe.ts";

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
  console.error("usage: bun workflow/src/doctor.ts --repo <path> [--max-age-min N] [--strict] [--json]");
  process.exit(2);
}
const repoArg = arg(argv, "--repo");
const maxAgeMin = Number(arg(argv, "--max-age-min", "720"));
const profile = (arg(argv, "--profile") ?? process.env.HERMES_PROFILE ?? "").trim() || "default";
const exec = argv.includes("--exec");
const strict = argv.includes("--strict");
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
  // The signal that was missing before a rebuild ate a day's work: a dirty tree in an armed repo.
  const dirty = Bun.spawnSync(["git", "-C", repo, "status", "--porcelain"], { stdout: "pipe", stderr: "pipe" })
    .stdout.toString()
    .split("\n")
    .filter(Boolean);
  add(
    "clean",
    dirty.length ? "warn" : "ok",
    dirty.length
      ? `${dirty.length} file(s) dirty — run \`harbor salvage --repo ${repo}\` before anything removes this tree`
      : "clean tree",
  );
}

/* --- recipes: the gate must be defined and named for this repo --- */

// One loader for every consumer (verify / doctor / status / run), including `extends` chains. A `primary: true`
// recipe wins over the shortest-name convention; see recipe.ts.
const recipes = await listRecipes();
const gateName = await pickGate(repo);
const broken = recipes.filter((r) => !r.name);
for (const b of broken) add(`recipe:${b.file}`, "fail", "is not valid JSON or has no name");

add(
  "recipes",
  gateName ? "ok" : "fail",
  gateName
    ? `${recipes.length} defined, "${gateName}" is the gate for this repo`
    : `${recipes.length} defined, none targets ${repo} — the loop cannot start without a gate`,
);

/* --- evidence: has the gate actually run recently, and did it pass? --- */

if (existsSync(EVIDENCE)) {
  const glob = new Bun.Glob("*.json");
  let newest: { at: Date; verdict: string } | null = null;
  let newestPass: Date | null = null;
  for await (const f of glob.scan(EVIDENCE)) {
    if (!gateName || !f.includes(gateName.replace(/[^\w.-]/g, "_"))) continue;
    const at = new Date(Bun.file(join(EVIDENCE, f)).lastModified);
    try {
      const j = (await Bun.file(join(EVIDENCE, f)).json()) as { verdict?: string };
      const verdict = j.verdict ?? "?";
      if (!newest || at > newest.at) newest = { at, verdict };
      // A failed attempt on a bad branch does not mean the gate is unarmed. What matters is that it CAN pass,
      // and how long ago it last did.
      if (verdict === "pass" && (!newestPass || at > newestPass)) newestPass = at;
    } catch {
      /* ignore unreadable evidence */
    }
  }
  if (!newest) {
    add("evidence", "warn", "gate has never run for this repo — run `harbor gate` first");
  } else if (!newestPass) {
    const ageMin = Math.round((Date.now() - newest.at.getTime()) / 60000);
    add("evidence", "fail", `no passing run recorded (last was ${newest.verdict}, ${ageMin}m ago)`);
  } else {
    const ageMin = Math.round((Date.now() - newestPass.getTime()) / 60000);
    const stale = ageMin > maxAgeMin;
    add(
      "evidence",
      stale ? "warn" : "ok",
      `last pass ${ageMin}m ago${stale ? ` (older than ${maxAgeMin}m — re-run before arming)` : ""}${
        newest.verdict === "fail" ? ` · a later attempt failed` : ""
      }`,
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

/* --- hermes: the runtime that run/watch drive --- */

const hermesProbe = Bun.spawnSync(["hermes", "--version"], { stdout: "pipe", stderr: "pipe" });
if (hermesProbe.exitCode === 0) {
  const v = hermesProbe.stdout.toString().trim().split("\n")[0] ?? "";
  add("hermes", "ok", `cli ${v}`);
} else {
  add("hermes", "warn", "hermes not on PATH — the gate works, but run/watch cannot drive an agent");
}
const skillsDir = join(process.env.HOME ?? "", ".hermes/profiles", profile, "skills");
add(
  "hermes:skills",
  existsSync(skillsDir) ? "ok" : "warn",
  existsSync(skillsDir) ? `${profile}: skills dir present` : `${profile}: no skills dir — harbor skill install --profile ${profile}`,
);

/* --- salvage: a rescue nobody applied is work waiting to rot --- */

const salvageDir = process.env.HARBOR_SALVAGE_DIR ?? join(ROOT, ".harbor/salvage");
if (existsSync(salvageDir)) {
  const patches = readdirSync(salvageDir).filter((f) => f.endsWith(".patch"));
  if (patches.length) {
    // A patch is "referenced" when a ledger line points at it — that is the run that produced it, and its branch is
    // the thing a human would apply. Anything left over is a rescue from an earlier session nobody picked up.
    const referenced = new Set<string>();
    const ledger = process.env.HARBOR_LEDGER ?? join(ROOT, "runs.jsonl");
    if (existsSync(ledger)) {
      for (const line of readFileSync(ledger, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as { salvaged?: { patch?: string } };
          if (rec.salvaged?.patch) referenced.add(rec.salvaged.patch.split("/").pop() ?? "");
        } catch {
          /* a bad ledger line does not hide the patches */
        }
      }
    }
    const unreferenced = patches.filter((p) => !referenced.has(p));
    const oldest = unreferenced
      .map((p) => {
        try {
          return { p, days: Math.floor((Date.now() - Bun.file(join(salvageDir, p)).lastModified) / 86_400_000) };
        } catch {
          return { p, days: 0 };
        }
      })
      .sort((a, b) => b.days - a.days)[0];
    add(
      "salvage",
      unreferenced.length ? "warn" : "ok",
      unreferenced.length
        ? `${unreferenced.length} patch(es) no run references — apply or delete; oldest ${oldest!.p} (${oldest!.days}d)`
        : `${patches.length} patch(es), all referenced by a run`,
    );
  }
}

/* --- report --- */

const fails = checks.filter((c) => c.level === "fail");
const warns = checks.filter((c) => c.level === "warn");
// `--strict` is for CI and for the "am I about to lose work" question: a warning is then a failure.
const blocking = strict ? [...fails, ...warns] : fails;

// Two different questions, previously answered as one:
//   gate      — is there a verifier for this repo, and did it pass recently?
//   guardrail — is a deny hook wired for this profile, so an unattended agent has a leash?
// A repo can be perfectly fine to work in and unfit to leave alone. Collapsing them into a bare "NOT ARMED" makes
// a healthy repo read as broken, and makes a hookless profile look like a missing gate.
const gateFail = checks.some(
  (c) => (c.id === "recipes" || c.id === "evidence" || c.id.startsWith("recipe:")) && c.level === "fail",
);
const guardrailFail = checks.some((c) => (c.id === "hook:wired" || c.id === "hook:behaviour") && c.level === "fail");
const gateOk = !gateFail;
const guardrailOk = !guardrailFail;
const armed = blocking.length === 0;

if (json) {
  console.log(JSON.stringify({ repo, armed, strict, gateOk, guardrailOk, checks }, null, 2));
} else {
  const sym: Record<Level, string> = { ok: "✓", warn: "!", fail: "✗" };
  console.log(`doctor  ${repo}\n`);
  for (const c of checks) console.log(`  ${sym[c.level]} ${c.id.padEnd(28)} ${c.detail}`);
  const verdict = armed
    ? "ARMED"
    : gateOk && !guardrailOk
      ? "SUPERVISED ONLY — gate ok, no guardrail for this profile: fine to work in, not fine to leave unattended"
      : "NOT ARMED";
  console.log(
    `\n${verdict} — ${fails.length} failure(s), ${warns.length} warning(s)${strict && warns.length ? " (strict: warnings block)" : ""}`,
  );
}

process.exit(armed ? 0 : 1);
