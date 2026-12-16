#!/usr/bin/env bun
/**
 * research.ts — turn a slice's `## Research` URLs into local text BEFORE the agent starts.
 *
 * Why this exists in this shape: the gate cannot verify a claim about the world, so free-form browsing is off the
 * table — an agent can return confident, wrong API usage that still typechecks. What it *can* have is a bounded,
 * human-approved set of pages, fetched deterministically, sitting in the worktree as text it can cite.
 *
 * The URLs come from the slice, not from the model. Same slice → same inputs. A failed fetch is recorded, never
 * silently skipped.
 *
 * Usage (CLI, for a one-off):
 *   bun workflow/src/research.ts --slice tasks/07-x.md --into /tmp/out
 */

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { section } from "./intake.ts";
import { hermesOneshot, type AgentRoute } from "./agent.ts";

/** Hard ceiling. A slice that needs more than this is a research task, not a code slice. */
export const MAX_SOURCES = 12;

export interface Source {
  name: string;
  url: string;
}

export interface FetchedSource extends Source {
  ok: boolean;
  chars: number;
  note: string;
  file: string;
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "source"
  );
}

/**
 * Parse the `## Research` section. Accepts the three shapes people actually write:
 *   - https://example.com/docs
 *   - rfc-8949 = https://example.com/rfc
 *   - [upgrade guide](https://example.com/guide)
 * Deduped by URL, capped at MAX_SOURCES.
 */
export function researchSources(sliceText: string): Source[] {
  const body = section(sliceText, "Research");
  if (!body.trim()) return [];

  const out: Source[] = [];
  const seen = new Set<string>();
  const seenNames = new Set<string>();

  for (const raw of body.split("\n")) {
    const line = raw.replace(/^\s*[-*]\s*/, "").trim();
    if (!line || line.startsWith(">") || line.startsWith("<!--")) continue;

    let label = "";
    let url = "";

    const md = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/.exec(line);
    const kv = /^([^=\s][^=]*)=\s*(https?:\/\/\S+)$/.exec(line);
    const bare = /(https?:\/\/\S+)/.exec(line);

    if (md) {
      label = md[1]!;
      url = md[2]!;
    } else if (kv) {
      label = kv[1]!.trim();
      url = kv[2]!;
    } else if (bare) {
      url = bare[1]!;
      try {
        const u = new URL(url);
        label = `${u.hostname}${u.pathname}`.replace(/\/$/, "");
      } catch {
        label = "source";
      }
    } else {
      continue; // prose, not a source
    }

    url = url.replace(/[.,;]+$/, "");
    if (seen.has(url)) continue;
    seen.add(url);

    let name = slugify(label);
    let n = 2;
    while (seenNames.has(name)) name = `${slugify(label)}-${n++}`;
    seenNames.add(name);

    out.push({ name, url });
    if (out.length >= MAX_SOURCES) break;
  }

  return out;
}

/** Fetch each source with the repo's own fetch.ts, then write a manifest the gate and the human can read. */
export async function fetchResearch(opts: {
  sliceText: string;
  worktree: string;
  slug: string;
  /** Absolute path to fetch.ts — the caller knows where harbor lives. */
  fetchScript: string;
}): Promise<{ dir: string; sources: FetchedSource[]; manifest: string } | null> {
  const sources = researchSources(opts.sliceText);
  if (!sources.length) return null;

  const dir = join(opts.worktree, "research");
  await mkdir(dir, { recursive: true });

  const args = [opts.fetchScript, dir, ...sources.map((s) => `${s.name}=${s.url}`)];
  const proc = Bun.spawn(["bun", ...args], { cwd: opts.worktree, stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  await proc.exited;

  const fetched: FetchedSource[] = [];
  for (const s of sources) {
    const file = join(dir, `${s.name}.txt`);
    // fetch.ts writes an authoritative header into each file: SOURCE / STATUS / CHARS. Read that, not its stdout —
    // scraping a human-facing table is how a working fetch got reported as "0/1 usable" once already.
    const text = existsSync(file) ? await Bun.file(file).text() : "";
    const head = text.split("\n", 4).join("\n");
    const chars = Number(/^CHARS:\s*(\d+)/m.exec(head)?.[1] ?? 0);
    const status = Number(/^STATUS:\s*(\d+)/m.exec(head)?.[1] ?? 0);
    const ok = status === 200 && chars >= 400;
    fetched.push({
      ...s,
      ok,
      chars,
      note: ok
        ? "ok"
        : status && status !== 200
          ? `HTTP ${status}`
          : chars > 0
            ? "short — probably a block page or paywall"
            : stderr.trim().split("\n")[0] || "no file written",
      file: `research/${basename(file)}`,
    });
  }

  const failed = fetched.filter((s) => !s.ok);
  const manifest = [
    `# Sources for ${opts.slug}`,
    "",
    `Fetched ${new Date().toISOString()} · ${fetched.length - failed.length}/${fetched.length} usable.`,
    "",
    "These are the only external inputs this slice was given. The URLs came from the slice, not from the agent.",
    "",
    "| name | url | chars | status |",
    "|---|---|---|---|",
    ...fetched.map((s) => `| \`${s.name}\` | ${s.url} | ${s.chars} | ${s.ok ? "ok" : `**${s.note}**`} |`),
    "",
    ...(failed.length
      ? [
          "## What is missing",
          "",
          "A source failed to fetch. Treat any claim that depends on it as unverified — do not fill the gap from memory.",
          "",
        ]
      : []),
  ].join("\n");

  await Bun.write(join(dir, "SOURCES.md"), manifest);
  return { dir, sources: fetched, manifest };
}

/* ------------------------------------------------------------------- fan-out */

/** Hard ceiling on summariser agents. A slice that needs more than this is a research task, not a code slice. */
export const MAX_NOTE_AGENTS = 6;

export interface NoteResult {
  source: string;
  note: string;
  ok: boolean;
  bytes: number;
  noteText: string;
}

const NOTE_RUBRIC = `You are summarising ONE source for another agent that will write code from it.

Read the file named in $HARBOR_NOTE_SOURCE. Write $HARBOR_NOTE_OUT with:

- 3 to 6 bullets: only what bears on the task in $HARBOR_TASK_FILE. Nothing general, nothing encyclopaedic.
- One verbatim quote (a single line, in \`backticks\`) that the writer could cite as evidence.
- A final line \`UNVERIFIED: <what this source does NOT establish>\` — the gap matters more than the summary.

Do not write code. Do not touch any other file. If the source does not answer the task, say so in one line and stop.`;

/**
 * One summariser agent per source, in parallel. The point is not extra tokens — it is that the agent writing the
 * code gets short, cited notes instead of a 100 kB page, and each note states what its source does NOT prove.
 */
export async function summariseSources(opts: {
  sources: FetchedSource[];
  worktree: string;
  agentCmd?: string;
  profile?: string;
  route?: AgentRoute;
  taskFile: string;
  concurrency?: number;
}): Promise<NoteResult[]> {
  const usable = opts.sources.filter((s) => s.ok).slice(0, MAX_NOTE_AGENTS);
  if (!usable.length) return [];

  const limit = Math.max(1, Math.min(opts.concurrency ?? 3, usable.length));
  const results: NoteResult[] = [];
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const i = cursor++;
      const s = usable[i];
      if (!s) return;
      const notePath = join(opts.worktree, "research", `${s.name}.note.md`);
      const cmd = opts.agentCmd
        ? ["bash", "-lc", opts.agentCmd]
        : hermesOneshot(NOTE_RUBRIC, { profile: opts.profile, route: opts.route });
      const proc = Bun.spawn(cmd, {
        cwd: opts.worktree,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          HARBOR_NOTE_SOURCE: join(opts.worktree, "research", `${s.name}.txt`),
          HARBOR_NOTE_OUT: notePath,
          HARBOR_TASK_FILE: opts.taskFile,
        },
      });
      await proc.exited;
      const exists = existsSync(notePath);
      const noteText = exists ? await Bun.file(notePath).text() : "";
      results.push({
        source: s.name,
        note: `research/${s.name}.note.md`,
        ok: exists && noteText.trim().length > 40,
        bytes: noteText.length,
        noteText: noteText.trim(),
      });
    }
  };

  await Promise.all(Array.from({ length: limit }, worker));
  results.sort((a, b) => a.source.localeCompare(b.source));

  const index = [
    `# Notes for ${opts.taskFile.split("/").pop()}`,
    "",
    `${results.filter((r) => r.ok).length}/${results.length} sources summarised.`,
    "",
    "| source | note | bytes |",
    "|---|---|---|",
    ...results.map((r) => `| \`${r.source}\` | ${r.ok ? `\`${r.note}\`` : "**failed**"} | ${r.bytes} |`),
    "",
  ].join("\n");
  await Bun.write(join(opts.worktree, "research", "NOTES.md"), index);

  return results;
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const arg = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const slice = arg("--slice");
  const into = arg("--into");
  if (!slice || !into) {
    console.error("usage: research.ts --slice <slice.md> --into <dir>");
    process.exit(2);
  }
  const text = await Bun.file(slice).text();
  const sources = researchSources(text);
  console.log(JSON.stringify(sources, null, 2));
  const res = await fetchResearch({
    sliceText: text,
    worktree: into,
    slug: basename(slice).replace(/\.md$/, ""),
    fetchScript: join(import.meta.dir, "../../fetch.ts"),
  });
  if (res) console.log(res.manifest);
}
