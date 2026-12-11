#!/usr/bin/env bun
/**
 * intake.ts — the queue refuses bad work.
 *
 * Research finding this encodes: the factories that work all filter before spending tokens. The ones that
 * don't, spend their Fridays deleting AI slop. A slice is only eligible when it is small, bounded, and has a
 * checkable acceptance criterion. "Idea in a markdown file" is not a slice.
 *
 * Usage:
 *   bun workflow/src/intake.ts                    # human report
 *   bun workflow/src/intake.ts --json             # machine object
 *   bun workflow/src/intake.ts --tasks <dir>      # non-default queue
 *   bun workflow/src/intake.ts --pick 3           # take the Nth eligible, not the first
 *
 * Exit: 0 = something is eligible · 1 = nothing eligible · 2 = usage
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");

/**
 * Where a queue lives.
 *
 * Precedence: explicit `--tasks DIR` > `<repo>/tasks/` > harbor's own `tasks/`.
 *
 * `--repo` is authoritative — if you named a repo, you get that repo's queue, created on demand for writes and
 * reported as empty for reads. Silently falling back to harbor's own queue is how two projects end up sharing
 * one, which is the bug this function exists to prevent.
 */
export function resolveTasksDir(opts: { tasks?: string; repo?: string } = {}): string {
  if (opts.tasks) return resolve(opts.tasks);
  if (opts.repo) return join(resolve(opts.repo), "tasks");
  return join(ROOT, "tasks");
}

export interface Slice {
  file: string;
  slug: string;
  title: string;
  status: string;
  size: string;
  dependsOn: string[];
  hasAcceptance: boolean;
  hasFiles: boolean;
}

export interface Verdict {
  file: string;
  eligible: boolean;
  reason: string;
}

/** Rewrite `**Status:**` in a slice, optionally appending a one-line note. Used when a run ends in a way that must not
 * look like queued work: a review-rejected slice that still says `ready` will be claimed again by the next `pursue`,
 * with nobody having decided that it should be retried.
 */
export function setSliceStatus(text: string, status: string, note?: string): string {
  const line = `**Status:** ${status}`;
  const out = /^\*\*Status:\*\*.*$/m.test(text)
    ? text.replace(/^\*\*Status:\*\*.*$/m, line)
    : `${text.replace(/\s*$/, "")}\n\n${line}\n`;
  if (!note) return out;
  return `${out.replace(/\s*$/, "")}\n\n> ${note}\n`;
}

const ELIGIBLE_STATUS = new Set(["ready", "triage"]);

function field(text: string, name: string): string {
  const re = new RegExp(`^\\*\\*${name}:\\*\\*\\s*(.+)$`, "m");
  return re.exec(text)?.[1]?.trim() ?? "";
}

/** Body of a `## Heading` section, up to the next `## `. No regex lookahead games: JS has no \Z. */
export function section(text: string, name: string): string {
  const lines = text.split("\n");
  const head = new RegExp(`^##\\s*${name}\\s*$`, "i");
  const start = lines.findIndex((l) => head.test(l.trim()));
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

export function parseSlice(file: string, text: string): Slice {
  const title = /^#\s*(.+)$/m.exec(text)?.[1]?.trim() ?? file;
  const slug = file.replace(/\.md$/, "");
  const depRaw = field(text, "Depends on");
  const dependsOn = depRaw && !/^none$/i.test(depRaw)
    ? [...depRaw.matchAll(/#(\d+)/g)].map((m) => m[1]!)
    : [];

  const acceptanceBody = section(text, "Acceptance");
  const filesBody = section(text, "Files");
  // A section that still says "Mechanical, reproducible criteria only." is the template, not a plan.
  // So are the template's placeholder bullets (`<command>`, `<test file>`, `<observable outcome>` …):
  // `harbor new` writes Status: ready, so without this an untouched card is eligible.
  const TEMPLATE_PLACEHOLDER = /<\s*(command|test file|observable outcome|skill|near-miss skill|NN|title)\s*>/i;
  const substance = (body: string) =>
    !TEMPLATE_PLACEHOLDER.test(body) &&
    body
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith(">") && !l.startsWith("<!--"))
      .some((l) => !/^mechanical, reproducible criteria only\.?$/i.test(l));

  return {
    file,
    slug,
    title,
    // The template ships the menu (`ready | claimed | …`). An unfilled menu is not a status.
    status: /[|]/.test(field(text, "Status"))
      ? "unset"
      : field(text, "Status").toLowerCase() || "unset",
    size: (field(text, "Size").toUpperCase().match(/\b(XL|L|M|S)\b/)?.[1] ?? "?").toUpperCase(),
    dependsOn,
    hasAcceptance: substance(acceptanceBody),
    hasFiles: substance(filesBody),
  };
}

/** Row-local rules: things wrong with this slice regardless of what else is in the queue. */
export function judgeLocal(s: Slice): Verdict | null {
  if (!ELIGIBLE_STATUS.has(s.status)) {
    return {
      file: s.file,
      eligible: false,
      reason:
        s.status === "unset"
          ? "status not filled in — set `**Status:** ready` when it is ready to claim"
          : `status is '${s.status}'`,
    };
  }
  if (s.status === "triage") {
    return { file: s.file, eligible: false, reason: "needs triage before it can be claimed" };
  }
  if (s.size === "XL") {
    return { file: s.file, eligible: false, reason: "size XL — split it" };
  }
  if (!s.hasAcceptance) {
    return { file: s.file, eligible: false, reason: "no acceptance criteria — not a slice yet" };
  }
  if (!s.hasFiles) {
    return { file: s.file, eligible: false, reason: "no file boundary — unbounded blast radius" };
  }
  return null;
}

/** Eligibility is a gate, not a filter: each rejection says why, so the queue can be fixed. */
export function judge(slice: Slice, all: Slice[]): Verdict {
  const local = judgeLocal(slice);
  if (local) return local;
  for (const dep of slice.dependsOn) {
    const parent = all.find((s) => s.slug.startsWith(dep) || s.slug === dep);
    if (!parent) return { file: slice.file, eligible: false, reason: `depends on #${dep}, which does not exist` };
    if (parent.status !== "done") {
      return { file: slice.file, eligible: false, reason: `blocked by #${dep} (${parent.status})` };
    }
  }
  return { file: slice.file, eligible: true, reason: "eligible" };
}

async function load(tasksDir: string): Promise<{ slices: Slice[]; verdicts: Verdict[] }> {
  const slices: Slice[] = [];
  if (!existsSync(tasksDir)) return { slices, verdicts: [] };
  const glob = new Bun.Glob("*.md");
  for await (const f of glob.scan(tasksDir)) {
    const text = await Bun.file(join(tasksDir, f)).text();
    slices.push(parseSlice(f, text));
  }
  slices.sort((a, b) => a.file.localeCompare(b.file));
  const verdicts = slices.map((s) => judge(s, slices));
  return { slices, verdicts };
}

/* ------------------------------------------------------------------- main */

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const arg = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error("usage: bun workflow/src/intake.ts [--json] [--tasks DIR] [--repo DIR] [--pick N]");
    process.exit(2);
  }

  const tasksDir = resolveTasksDir({ tasks: arg("--tasks"), repo: arg("--repo") });
  const json = argv.includes("--json");
  const pick = Number(arg("--pick") ?? "0");

  const { slices, verdicts } = await load(tasksDir);
  const eligible = verdicts.filter((v) => v.eligible);
  const chosen = eligible[pick] ?? null;
  const chosenSlice = chosen ? slices.find((s) => s.file === chosen.file) : null;

  if (json) {
    console.log(JSON.stringify({ tasksDir, total: slices.length, eligible, skipped: verdicts.filter((v) => !v.eligible), chosen: chosenSlice }, null, 2));
    process.exit(chosen ? 0 : 1);
  }

  console.log(`intake  ${tasksDir}\n  ${slices.length} slice(s), ${eligible.length} eligible\n`);
  for (const v of verdicts) {
    const mark = v.eligible ? "✓" : "✗";
    console.log(`  ${mark} ${v.file.padEnd(30)} ${v.reason}`);
  }
  if (!chosen) {
    console.log("\nnothing eligible — the loop has nothing to eat");
    process.exit(1);
  }
  console.log(`\nchosen: ${chosen.file}  (${chosenSlice?.title})`);
  process.exit(0);
}
