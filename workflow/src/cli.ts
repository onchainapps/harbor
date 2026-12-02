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

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const SRC = join(ROOT, "workflow/src");
const TASKS = join(ROOT, "tasks");
const TEMPLATE = join(ROOT, "workflow/templates/slice.md");

async function run(script: string, args: string[]): Promise<number> {
  const proc = Bun.spawn(["bun", join(SRC, script), ...args], {
    cwd: ROOT,
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...process.env, PATH: `${process.env.HOME}/.bun/bin:${process.env.PATH ?? ""}` },
  });
  return await proc.exited;
}

function usage(): void {
  console.log(`harbor — gate before loop, the loop never merges

  harbor gate [recipe] [--repo DIR] [--pr] [--json]
  harbor init --repo DIR [--name slug] [--dry-run]
  harbor doctor --repo DIR [--json]
  harbor intake [--json] [--tasks DIR] [--pick N]
  harbor run --repo DIR --slice FILE [--recipe NAME] [--profile AGENT] [--dry-run]
  harbor ledger [report|append --json '<rec>']
  harbor slices
  harbor new <slug> "<title>"
  harbor lesson "<text>"
  harbor skill install [--profile <name>] [--global]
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

    case "intake":
    case "queue":
      return run("intake.ts", rest);

    case "ledger":
      return run("ledger.ts", rest);

    case "run":
      return run("run.ts", rest);

    case "init":
      return run("init.ts", rest);

    case "skill": {
      // Install the harbor skill into a profile so the agent finds it without being told.
      const sub = rest[0];
      if (sub !== "install") {
        console.error("usage: harbor skill install [--profile <name>] [--global]");
        return 2;
      }
      const prof = (() => {
        const i = rest.indexOf("--profile");
        return (i >= 0 ? rest[i + 1] : undefined)?.trim() || process.env.HERMES_PROFILE?.trim() || "default";
      })();
      const home = process.env.HOME ?? "";
      const global = rest.includes("--global");
      const target = global
        ? join(home, ".hermes/skills/devops/harbor")
        : join(home, ".hermes/profiles", prof, "skills/devops/harbor");
      const source = join(ROOT, "skills/devops/harbor");
      if (!existsSync(source)) {
        console.error(`skill source missing: ${source}`);
        return 1;
      }
      await mkdir(target, { recursive: true });
      await Bun.write(join(target, "SKILL.md"), await Bun.file(join(source, "SKILL.md")).text());
      console.log(`installed harbor skill → ${target}`);
      console.log(`verify: hermes ${global ? "" : `-p ${prof} `}skills list | grep harbor`);
      return 0;
    }

    case "slices": {
      if (!existsSync(TASKS)) {
        console.log("no tasks/ directory — nothing queued");
        return 0;
      }
      const glob = new Bun.Glob("*.md");
      const rows: string[] = [];
      for await (const f of glob.scan(TASKS)) {
        const text = await Bun.file(join(TASKS, f)).text();
        const status = /^\*\*Status:\*\*\s*(\S+)/m.exec(text)?.[1] ?? "?";
        const size = /^\*\*Size:\*\*\s*(\S+)/m.exec(text)?.[1] ?? "?";
        const title = /^#\s*(.+)$/m.exec(text)?.[1] ?? f;
        rows.push(`${f.padEnd(28)} ${status.padEnd(16)} ${size.padEnd(3)} ${title}`);
      }
      rows.sort();
      console.log(`\n${rows.length} slice(s)\n`);
      for (const r of rows) console.log(`  ${r}`);
      if (rows.length === 0) console.log("  (empty queue — the loop has nothing to eat)");
      return 0;
    }

    case "new": {
      const [slug, ...titleParts] = rest;
      if (!slug) {
        console.error('usage: harbor new <slug> "<title>"');
        return 2;
      }
      const title = titleParts.join(" ") || slug;
      await mkdir(TASKS, { recursive: true });
      const target = join(TASKS, `${slug}.md`);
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
