#!/usr/bin/env bun
/**
 * cli.ts — the single entry point.
 *
 * Not for ergonomics. For enforceability: one place where "the gate must exist", "the deny hook must exist",
 * and "a slice must be legitimate" are checked by code instead of remembered by an agent.
 *
 *   harbor gate [recipe]        run a gate (defaults to the repo's recipe)
 *   harbor doctor               is this repo armed?
 *   harbor slices               list the queue
 *   harbor new <slug> "title"   create a slice from the template
 *   harbor lesson "..."         append a lesson
 *   harbor help
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveTasksDir } from "./intake.ts";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const SRC = join(ROOT, "workflow/src");
const TEMPLATE = join(ROOT, "workflow/templates/slice.md");

/** `--flag value` reader for the CLI's own cases. */
function argOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/**
 * The child scripts run with cwd=ROOT (that is what `run` spawns), but the *caller* means paths relative to where
 * they typed the command. Resolve path-valued flags here, before the cwd changes — otherwise `--repo .` silently
 * means "the harbor checkout", which is exactly the expensive kind of wrong.
 */
function absolutePaths(args: string[]): string[] {
  const PATH_FLAGS = new Set(["--repo", "--tasks", "--slice", "--body", "--file", "--goal"]);
  const out = [...args];
  for (let i = 0; i < out.length - 1; i++) {
    const a = out[i]!;
    const v = out[i + 1]!;
    if (!PATH_FLAGS.has(a)) continue;
    if (!v || v.startsWith("-") || v.startsWith("/") || v.startsWith("~")) continue;
    out[i + 1] = resolve(process.cwd(), v);
  }
  return out;
}

async function run(script: string, args: string[]): Promise<number> {
  const proc = Bun.spawn(["bun", join(SRC, script), ...absolutePaths(args)], {
    cwd: ROOT,
    stdio: ["inherit", "inherit", "inherit"],
    // Children run with cwd=ROOT; the caller's directory travels separately so a positional file path (`GOAL.md`,
    // `tasks/07.md`) can be resolved the way the person who typed it meant it.
    env: {
      ...process.env,
      HARBOR_CWD: process.cwd(),
      PATH: `${process.env.HOME}/.bun/bin:${process.env.PATH ?? ""}`,
    },
  });
  return await proc.exited;
}

function usage(): void {
  console.log(`harbor — gate before loop, the loop never merges

  harbor gate [recipe] [--repo DIR] [--pr] [--json]
  harbor status [--repo DIR] [--profile NAME] [--json]
  harbor recipe list | show <name>
  harbor init --repo DIR [--name slug] [--dry-run]
  harbor doctor --repo DIR [--json]
  harbor intake [--json] [--tasks DIR] [--pick N]
  harbor run --repo DIR --slice FILE [--recipe NAME] [--profile AGENT] [--agent-model M] [--agent-provider P] [--dry-run]
  harbor ledger [report|append --json '<rec>']
  harbor skills add <git-url> | sync [--check] | list | remove <name>
  harbor goal set <file|-> | show | status | launch | done "<evidence>" | clear
  harbor salvage --repo <tree> [--slug name]
  harbor promote --incumbent <freeze> --candidate <freeze> [--no-prefill]
  harbor promote --check-slice <slice.md> --repo <path>
  harbor pursue [--repo DIR] [--max-runs N] [--max-stalled N] [--allow-detour [N]] [--profile AGENT] [--agent-model M] [--agent-provider P] [--dry-run]
  harbor watch --repo DIR [--once] [--goal]   # loop: pick → run → merge → wait; --goal advances GOAL.md
  harbor slices
  harbor new <slug> "<title>"
  harbor lesson "<text>"
  harbor skill install [--profile <name>] [--global] [--all]
  harbor version
  harbor upgrade
  harbor help

Roots: ${ROOT}`);
}

async function main(): Promise<number> {
  const [cmd, ...rest] = Bun.argv.slice(2);

  switch (cmd) {
    case "gate":
    case "verify": {
      const args = [...rest];
      if (args.length > 0 && !args[0].startsWith("--")) {
        args.unshift("--recipe");
      }
      return run("verify.ts", args);
    }

    case "doctor":
      return run("doctor.ts", rest);

    case "status":
      return run("status.ts", rest);

    case "recipe":
      return run("recipe.ts", rest);

    case "intake":
      return run("intake.ts", rest);

    case "queue":
      // `harbor queue migrate` moves a queue; bare `harbor queue` lists it.
      return rest[0] === "migrate" ? run("queue.ts", rest) : run("intake.ts", rest);

    case "ledger":
      return run("ledger.ts", rest);

    case "run":
      return run("run.ts", rest);

    case "memory":
      return run("memory.ts", rest);

    case "skills":
      // `harbor skills add|remove|list|sync` — vendored skill libraries, pinned in a lockfile.
      return run("skills.ts", rest);

    case "goal":
      // `harbor goal set|show|status|done|clear` — the standing intent, carried into every run's prompt.
      return run("goal.ts", rest);

    case "promote":
      // `harbor promote --incumbent <freeze> --candidate <freeze>` — prove the candidate carries the incumbent.
      return run("provenance.ts", rest);

    case "salvage":
      // `harbor salvage --repo <tree>` — commit a dirty tree to wip/* and export a patch before anything removes it.
      return run("salvage.ts", rest);

    case "pursue":
      // The goal engine: checks decide, slices are the unit of work, the budget is the backstop.
      return run("pursue.ts", rest);

    case "sync":
      return run("sync.ts", rest);

    case "review":
      return run("review.ts", rest);

    case "merge":
      return run("merge.ts", rest);

    case "watch":
      // `harbor watch install|status|uninstall` manages the timer; bare `harbor watch` runs the loop.
      return ["install", "status", "uninstall"].includes(rest[0] ?? "")
        ? run("watch-install.ts", rest)
        : run("watch.ts", rest);

    case "init":
      return run("init.ts", rest);

    case "version":
    case "--version":
    case "-v": {
      const pkg = (await Bun.file(join(ROOT, "package.json")).json()) as { version?: string };
      const head = await new Response(
        Bun.spawn(["git", "-C", ROOT, "rev-parse", "--short", "HEAD"], { stdout: "pipe", stderr: "pipe" }).stdout,
      ).text();
      const behind = await new Response(
        Bun.spawn(["git", "-C", ROOT, "rev-list", "--count", "HEAD..origin/main"], {
          stdout: "pipe",
          stderr: "pipe",
        }).stdout,
      ).text();
      const n = Number(behind.trim());
      console.log(`harbor ${pkg.version ?? "0.0.0"} (${head.trim() || "no git"})`);
      console.log(`root: ${ROOT}`);
      if (Number.isFinite(n) && n > 0) {
        console.log(`\n${n} commit(s) behind origin/main — run \`harbor upgrade\``);
      } else {
        console.log("up to date with the last fetch (run `harbor upgrade` to fetch and pull)");
      }
      return 0;
    }

    case "upgrade": {
      // What an agent should run when CHANGELOG says something changed. Deliberately boring: fetch, count,
      // fast-forward, reinstall, remind about the skill. No merge commits, no rebase, no cleverness.
      const run = async (cmd: string[]) => {
        const p = Bun.spawn(cmd, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
        const text = await new Response(p.stdout).text();
        const err = await new Response(p.stderr).text();
        return { code: await p.exited, text: `${text}${err}`.trim() };
      };
      const before = (await run(["git", "rev-parse", "--short", "HEAD"])).text;
      await run(["git", "fetch", "--quiet", "origin"]);
      const behind = Number((await run(["git", "rev-list", "--count", "HEAD..origin/main"])).text || "0");
      if (!Number.isFinite(behind) || behind === 0) {
        console.log(`harbor is up to date (${before})`);
        return 0;
      }
      console.log(`${behind} commit(s) behind origin/main — fast-forwarding`);
      const pull = await run(["git", "pull", "--ff-only", "--quiet"]);
      if (pull.code !== 0) {
        console.error("upgrade refused: not a fast-forward. Resolve by hand — do not force.");
        console.error(pull.text.split("\n").slice(0, 3).join("\n"));
        return 1;
      }
      const after = (await run(["git", "rev-parse", "--short", "HEAD"])).text;
      if (existsSync(join(ROOT, "bun.lock"))) await run(["bun", "install", "--frozen-lockfile"]);
      const log = await run(["git", "log", "--oneline", `--format=%h %s`, `${before}..${after}`]);
      console.log(`${before} → ${after}`);
      for (const line of log.text.split("\n").filter(Boolean).slice(0, 12)) console.log(`  ${line}`);
      console.log("\nread CHANGELOG.md if the version changed, then re-install the skill:");
      console.log("  harbor skill install --profile <name>");
      return 0;
    }

    case "skill": {
      const sub = rest[0];
      if (sub !== "install") {
        console.error("usage: harbor skill install [--profile <name>] [--global] [--all]");
        return 2;
      }
      const prof = (() => {
        const i = rest.indexOf("--profile");
        return (i >= 0 ? rest[i + 1] : undefined)?.trim() || process.env.HERMES_PROFILE?.trim() || "default";
      })();
      const home = process.env.HOME ?? "";
      const global = rest.includes("--global");
      const all = rest.includes("--all");
      const base = global ? join(home, ".hermes/skills") : join(home, ".hermes/profiles", prof, "skills");

      // `--all` installs every skill this repo ships (skills/<category>/<name>/SKILL.md), not just harbor's own.
      const sources: { category: string; name: string; dir: string }[] = [];
      if (all) {
        const root = join(ROOT, "skills");
        if (existsSync(root)) {
          for (const category of readdirSync(root)) {
            const catDir = join(root, category);
            if (!statSync(catDir).isDirectory()) continue;
            for (const name of readdirSync(catDir)) {
              const dir = join(catDir, name);
              if (existsSync(join(dir, "SKILL.md")) && statSync(dir).isDirectory()) sources.push({ category, name, dir });
            }
          }
        }
      } else {
        sources.push({ category: "devops", name: "harbor", dir: join(ROOT, "skills/devops/harbor") });
      }
      if (!sources.length) {
        console.error(`no skills found under ${join(ROOT, "skills")}`);
        return 1;
      }
      for (const s of sources) {
        const target = join(base, s.category, s.name);
        await mkdir(target, { recursive: true });
        for (const f of readdirSync(s.dir)) {
          const src = join(s.dir, f);
          if (statSync(src).isDirectory()) continue;
          await Bun.write(join(target, f), await Bun.file(src).arrayBuffer());
        }
        console.log(`installed ${s.category}/${s.name} → ${target}`);
      }
      console.log(`verify: hermes ${global ? "" : `-p ${prof} `}skills list | grep -E "harbor|${sources.map((s) => s.name).join("|")}"`);
      return 0;
    }

    case "slices": {
      const dir = resolveTasksDir({ tasks: argOf(rest, "--tasks"), repo: argOf(rest, "--repo") });
      const json = rest.includes("--json");
      if (!existsSync(dir)) {
        if (json) console.log(JSON.stringify({ tasksDir: dir, slices: [] }, null, 2));
        else console.log(`no queue at ${dir} — nothing queued`);
        return 0;
      }
      const glob = new Bun.Glob("*.md");
      const rows: { file: string; status: string; size: string; title: string }[] = [];
      for await (const f of glob.scan(dir)) {
        const text = await Bun.file(join(dir, f)).text();
        rows.push({
          file: f,
          status: /^\*\*Status:\*\*\s*(\S+)/m.exec(text)?.[1] ?? "?",
          size: /^\*\*Size:\*\*\s*(\S+)/m.exec(text)?.[1] ?? "?",
          title: /^#\s*(.+)$/m.exec(text)?.[1] ?? f,
        });
      }
      rows.sort((a, b) => a.file.localeCompare(b.file));
      if (json) {
        console.log(JSON.stringify({ tasksDir: dir, slices: rows }, null, 2));
        return 0;
      }
      console.log(`\n${rows.length} slice(s) in ${dir}\n`);
      for (const r of rows) console.log(`  ${r.file.padEnd(28)} ${r.status.padEnd(16)} ${r.size.padEnd(3)} ${r.title}`);
      if (rows.length === 0) console.log("  (empty queue — the loop has nothing to eat)");
      return 0;
    }

    case "new": {
      const positional = rest.filter((x, i) => !x.startsWith("--") && !["--repo", "--tasks"].includes(rest[i - 1] ?? ""));
      const [slug, ...titleParts] = positional;
      if (!slug) {
        console.error('usage: harbor new <slug> "<title>" [--repo DIR]');
        return 2;
      }
      const title = titleParts.join(" ") || slug;
      const dir = resolveTasksDir({ tasks: argOf(rest, "--tasks"), repo: argOf(rest, "--repo") });
      await mkdir(dir, { recursive: true });
      const target = join(dir, `${slug}.md`);
      if (existsSync(target)) {
        console.error(`exists: ${target}`);
        return 1;
      }
      const body = (await Bun.file(TEMPLATE).text())
        .replace(/^# Slice NN — <title>/m, `# ${slug} — ${title}`)
        .replace(/^# Slice NN .*/m, `# ${slug} — ${title}`)
        .replace(/^\*\*Status:\*\*.*$/m, "**Status:** ready")
        .replace(/^\*\*Size:\*\*.*$/m, "**Size:** S");
      await Bun.write(target, body);
      console.log(`created ${target}\n\nFill the Acceptance and Files sections. If you cannot, it is not a slice yet.`);
      return 0;
    }

    case "lesson": {
      const text = rest.join(" ").trim();
      if (!text) {
        console.error('usage: harbor lesson "<what happened; what it cost; the rule>"');
        return 2;
      }
      const file = join(ROOT, "workflow/LESSONS.md");
      const stamp = new Date().toISOString().slice(0, 10);
      await Bun.write(
        file,
        Bun.file(file).size
          ? (await Bun.file(file).text()) + `\n\n## L · ${stamp} · ${text.split(" — ")[0] || "lesson"}\n\n${text}\n`
          : `# Lessons\n\n## L · ${stamp} · lesson\n\n${text}\n`,
      );
      console.log(`appended to ${file}`);
      return 0;
    }

    case undefined:
    case "help":
    case "--help":
    case "-h":
      usage();
      return 0;

    default:
      console.error(`unknown command: ${cmd}\n`);
      usage();
      return 2;
  }
}

process.exit(await main());
