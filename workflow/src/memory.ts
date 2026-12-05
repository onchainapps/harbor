#!/usr/bin/env bun
/**
 * memory.ts — the project's why, in a file, on purpose.
 *
 * Commits record what changed. The ledger records what passed. Neither records *why we rejected the other design*,
 * *what we already tried and it did not work*, or *the trap in this environment that cost a morning*. A session that
 * is stale, compacted, or handed to someone else loses exactly that.
 *
 * So: one `MEMORY.md` in the repo, committed and diffable, with four sections. The rules that make it trustworthy:
 *
 *   · **append-only.** An agent may add a line; it may not rewrite one. The run fails if a line disappears — a
 *     memory that can be edited to fit the current story is worse than no memory.
 *   · **read at the start, not the end.** It goes into the prompt before the slice, bounded, so it costs a few
 *     hundred tokens and not a few thousand.
 *   · **human-editable, agent-appended.** It is a normal markdown file in the repo, not a database with a schema
 *     and no history.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

export const MEMORY_FILE = "MEMORY.md";

export const SECTIONS = {
  decisions: "Decisions",
  "dead-ends": "Dead ends",
  gotchas: "Gotchas",
  questions: "Open questions",
} as const;

export type SectionKey = keyof typeof SECTIONS;

const HEADER = `# MEMORY — ${""}why, not what

Committed on purpose. The git log says what changed; this says why the other option was rejected, what was already
tried, and which trap this environment hides.

**Append-only.** Add lines. Never rewrite or delete one — a memory that can be edited to fit today's story is worse
than no memory, and the run fails when a line disappears.

Sections: **Decisions** (chosen, with the reason), **Dead ends** (tried, failed, do not retry), **Gotchas**
(environment traps), **Open questions** (unresolved, for a human).
`;

/** The file with every section present, so an append never has to create structure. */
export function scaffold(): string {
  return [
    HEADER,
    ...Object.values(SECTIONS).map((title) => `\n## ${title}\n`),
  ].join("\n");
}

export async function readMemory(repo: string): Promise<string> {
  const p = join(repo, MEMORY_FILE);
  return existsSync(p) ? await Bun.file(p).text() : scaffold();
}

/** Append one entry to a section, creating the file if it does not exist. */
export async function appendMemory(
  repo: string,
  section: SectionKey,
  text: string,
  opts: { by?: string; date?: string } = {},
): Promise<string> {
  const path = join(repo, MEMORY_FILE);
  let content = await readMemory(repo);
  const title = SECTIONS[section];
  const entry = `- ${opts.date ?? new Date().toISOString().slice(0, 10)} · ${(opts.by ?? "harbor").trim()} · ${text.trim()}`;

  const marker = `## ${title}`;
  const start = content.indexOf(marker);
  if (start < 0) {
    content = `${content.trimEnd()}\n\n${marker}\n\n${entry}\n`;
  } else {
    // Insert at the end of that section: before the next "## " heading, or at EOF.
    const after = content.indexOf("\n## ", start + marker.length);
    const slice = after < 0 ? content.length : after + 1;
    const head = content.slice(0, slice).trimEnd();
    const tail = content.slice(slice);
    content = `${head}\n${entry}\n${tail ? `\n${tail.trimStart()}` : ""}`;
  }
  await Bun.write(path, content);
  return path;
}

/**
 * Lines that were in `before` and are gone from `after`. The guard that makes append-only real.
 *
 * Compared as a multiset so "the same line appears twice" is detected, and ignoring the scaffolding header so a
 * first-run scaffold does not look like a deletion.
 */
export function lostLines(before: string, after: string): string[] {
  const count = (text: string) => {
    const m = new Map<string, number>();
    for (const line of text.split("\n")) {
      // Collapse internal whitespace: "- a" vs "-  a  " is formatting, not a deleted sentence.
      const t = line.trim().replace(/\s+/g, " ");
      if (!t) continue;
      m.set(t, (m.get(t) ?? 0) + 1);
    }
    return m;
  };
  const b = count(before);
  const a = count(after);
  const lost: string[] = [];
  for (const [line, n] of b) {
    const kept = a.get(line) ?? 0;
    if (kept < n) lost.push(line);
  }
  return lost;
}

/**
 * The newest entries of one section, oldest first.
 *
 * Used by the gate to put the frontier on the screen a session always looks at. Section-scoped on purpose: a
 * "newest three bullets in the file" would print gotchas in a repo whose questions section is empty, and a gate
 * that shows the wrong thing is worse than one that shows nothing.
 */
export function sectionEntries(text: string, section: string, limit = 3, maxChars = 240): string[] {
  const marker = `## ${section}`;
  const start = text.indexOf(marker);
  if (start < 0) return [];
  const body = text.slice(start + marker.length);
  const next = body.indexOf("\n## ");
  const block = next < 0 ? body : body.slice(0, next);
  const entries: string[] = [];
  for (const raw of block.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("- ")) {
      entries.push(line.slice(2).trim());
    } else if (entries.length && /^\s{2,}/.test(raw)) {
      // A hard-wrapped entry. These files get wrapped by hand and by editors; a parser that takes only the
      // first line prints a severed clause next to PASS, which is worse than printing nothing.
      entries[entries.length - 1] += ` ${line}`;
    }
  }
  return entries.slice(-limit).map((e) => truncateAtWord(e, maxChars));
}

/** Cut a long entry at a word boundary so the gate screen shows a sentence, not a severed clause. */
function truncateAtWord(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > maxChars * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The unresolved frontier, newest last. Empty when the section is missing or has no entries. */
export function openQuestions(text: string, limit = 3, maxChars = 400): string[] {
  return sectionEntries(text, SECTIONS.questions, limit, maxChars);
}

/**
 * A bounded view for the prompt: the header, then the most recent entries of each section.
 *
 * The point is that it costs a few hundred tokens and is read every run. A memory nobody reads because it is 40 kB
 * is the same as no memory.
 */
export function summarise(text: string, maxChars = 3000, perSection = 8): string {
  if (!text.trim()) return "";
  const lines = text.split("\n");
  const out: string[] = [];
  let current = "";
  const buckets = new Map<string, string[]>();
  for (const line of lines) {
    if (line.startsWith("## ")) {
      current = line.slice(3).trim();
      if (!buckets.has(current)) buckets.set(current, []);
      continue;
    }
    if (current && line.trim().startsWith("- ")) buckets.get(current)!.push(line.trimEnd());
  }
  for (const [title, entries] of buckets) {
    if (!entries.length) continue;
    out.push(`## ${title}`);
    out.push(...entries.slice(-perSection));
    out.push("");
  }
  const joined = out.join("\n").trim();
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}\n… (truncated — read ${MEMORY_FILE})` : joined;
}

/* ------------------------------------------------------------------- CLI */

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const arg = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const repo = arg("--repo") ?? process.cwd();
  const cmd = argv[0];

  if (cmd === "add") {
    // Positionals only: flags and the values that follow them are not part of the sentence. Without this,
    // `add "text" --section decisions` wrote "text decisions" into the file.
    const VALUE_FLAGS = new Set(["--section", "--repo"]);
    const words: string[] = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]!;
      if (VALUE_FLAGS.has(a)) {
        i++; // skip its value
        continue;
      }
      if (a.startsWith("--")) continue;
      words.push(a);
    }
    const text = words.join(" ").trim();
    const section = (arg("--section") ?? "decisions") as SectionKey;
    if (!text) {
      console.error("usage: harbor memory add \"<what and why>\" [--section decisions|dead-ends|gotchas|questions] [--repo DIR]");
      process.exit(2);
    }
    if (!(section in SECTIONS)) {
      console.error(`memory: unknown section '${section}' (${Object.keys(SECTIONS).join(" | ")})`);
      process.exit(2);
    }
    const path = await appendMemory(repo, section, text, { by: process.env.USER ?? "human" });
    console.log(`appended to ${SECTIONS[section]} → ${path}`);
    process.exit(0);
  }

  const content = await readMemory(repo);
  if (argv.includes("--summary")) {
    console.log(summarise(content));
  } else {
    console.log(content);
  }
  process.exit(0);
}
