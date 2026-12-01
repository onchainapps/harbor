#!/usr/bin/env bun
/**
 * fetch.ts — pull pages, reduce them to readable text, dump to files.
 *
 * House rule for this repo: TypeScript + Bun, no Python.
 * No bs4, no cheerio, no w3m in the default path — the extraction below is
 * regex-based and deliberately dumb. It is a research tool, not a browser.
 *
 * Usage:
 *   bun fetch.ts <outdir> name=url [name=url ...]
 *   bun fetch.ts --w3m <outdir> name=url ...     # pipe through w3m instead
 *
 * Output: <outdir>/<name>.txt with a SOURCE/CHARS header, plus a summary table.
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";

interface Job {
  name: string;
  url: string;
  ok: boolean;
  chars: number;
  note: string;
}

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const TIMEOUT_MS = 45_000;
const MIN_USEFUL = 400; // below this we assume a block page, not an article

/* ------------------------------------------------------------------ args */

function parseArgs(argv: string[]): { outdir: string; useW3m: boolean; jobs: { name: string; url: string }[] } {
  let useW3m = false;
  const rest: string[] = [];
  for (const a of argv) {
    if (a === "--w3m") useW3m = true;
    else rest.push(a);
  }
  const [outdir, ...pairs] = rest;
  if (!outdir || pairs.length === 0) {
    console.error("usage: bun fetch.ts [--w3m] <outdir> name=url [name=url ...]");
    process.exit(2);
  }
  const jobs = pairs.map((p) => {
    const i = p.indexOf("=");
    if (i < 1) {
      console.error(`bad pair (expected name=url): ${p}`);
      process.exit(2);
    }
    return { name: p.slice(0, i), url: p.slice(i + 1) };
  });
  return { outdir, useW3m, jobs };
}

/* ------------------------------------------------------------- html → text */

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘",
  rdquo: "”", ldquo: "“", middot: "·", bull: "•", copy: "©",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, ent: string) => {
    if (ent.startsWith("#")) {
      const cp = ent[1] === "x" || ent[1] === "X"
        ? parseInt(ent.slice(2), 16)
        : parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : whole;
    }
    return ENTITIES[ent.toLowerCase()] ?? whole;
  });
}

/** Crude but stable: kill the furniture, keep the prose, mark the structure. */
export function htmlToText(html: string): string {
  let s = html;

  // comments + elements whose contents are never prose
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  for (const tag of ["script", "style", "noscript", "svg", "form", "iframe", "template"]) {
    s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, "gi"), "");
  }
  // page furniture (single occurrence each is fine to nuke globally)
  for (const tag of ["nav", "footer", "header", "aside"]) {
    s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, "gi"), "");
  }

  // headings: keep depth
  for (let lvl = 1; lvl <= 6; lvl++) {
    s = s.replace(
      new RegExp(`<h${lvl}\\b[^>]*>([\\s\\S]*?)</h${lvl}>`, "gi"),
      (_m, inner: string) => `\n\n${"#".repeat(lvl)} ${stripTags(inner)}\n\n`,
    );
  }

  // code blocks before inline code, so indentation survives
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) =>
    `\n\n\`\`\`\n${decodeEntities(stripTags(inner)).trimEnd()}\n\`\`\`\n\n`);

  // structure markers
  s = s.replace(/<(ul|ol)\b[^>]*>/gi, "\n\n");
  s = s.replace(/<li\b[^>]*>/gi, "- ");
  s = s.replace(/<\/li>/gi, "\n");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|div|section|article|blockquote|tr|table|ul|ol|dl|figure)>/gi, "\n\n");
  s = s.replace(/<\/t[dh]>/gi, " | ");
  s = s.replace(/<hr\b[^>]*>/gi, "\n\n---\n\n");

  // drop everything else
  s = stripTags(s);
  s = decodeEntities(s);

  // normalise whitespace, but never touch the inside of a fenced block
  const out: string[] = [];
  let inCode = false;
  let lastNonEmpty = "";

  for (const line of s.split("\n")) {
    if (line.trimStart().startsWith("```")) {
      inCode = !inCode;
      out.push("```");
      lastNonEmpty = "```";
      continue;
    }
    if (inCode) {
      out.push(line.replace(/[ \t]+$/, ""));
      continue;
    }

    const bullet = line.trimStart().startsWith("- ");
    let t = line.replace(/[ \t\u00a0]+/g, " ").trim();
    if (bullet) t = `- ${t.replace(/^-\s*/, "")}`;
    t = t.replace(/ \| $/, "").trimEnd();

    if (t === "") {
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      continue;
    }
    // drop a line that merely repeats the previous one (nav echo, duplicated wrapper text)
    if (!bullet && t === lastNonEmpty) continue;

    out.push(t);
    lastNonEmpty = t;
  }
  return out.join("\n").trim();
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, " ");
}

/* ------------------------------------------------------------------ fetch */

async function viaW3m(raw: string): Promise<string> {
  const p = Bun.spawnSync(["w3m", "-dump", "-cols", "110", "-T", "text/html"], {
    stdin: new TextEncoder().encode(raw),
  });
  return new TextDecoder().decode(p.stdout);
}

async function run(outdir: string, useW3m: boolean, job: { name: string; url: string }): Promise<Job> {
  const res: Job = { ...job, ok: false, chars: 0, note: "" };
  try {
    const r = await fetch(job.url, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const raw = await r.text();
    const type = r.headers.get("content-type") ?? "";
    const isJson = type.includes("json") || raw.trimStart().startsWith("{");
    let text: string;
    if (isJson) {
      text = raw; // API responses stay as-is
    } else if (useW3m) {
      text = await viaW3m(raw);
    } else {
      text = htmlToText(raw);
    }

    const body = `SOURCE: ${job.url}\nSTATUS: ${r.status}\nCHARS: ${text.length}\n\n${text}\n`;
    await Bun.write(join(outdir, `${job.name}.txt`), body);

    res.chars = text.length;
    // a JSON payload is allowed to be small; an HTML page that is small is a block page
    res.ok = r.ok && (isJson ? text.length > 0 : text.length >= MIN_USEFUL);
    if (!r.ok) res.note = `http ${r.status}`;
    else if (!isJson && text.length < MIN_USEFUL) res.note = "short — probably a block page";
  } catch (err) {
    res.note = err instanceof Error ? err.message : String(err);
    await Bun.write(join(outdir, `${job.name}.txt`), `SOURCE: ${job.url}\nERROR: ${res.note}\n`);
  }
  return res;
}

/* ------------------------------------------------------------------- main */

async function main(): Promise<void> {
  const { outdir, useW3m, jobs } = parseArgs(Bun.argv.slice(2));
  await mkdir(outdir, { recursive: true });

  const results = await Promise.all(jobs.map((j) => run(outdir, useW3m, j)));

  const pad = Math.max(...results.map((r) => r.name.length), 4);
  console.log(`${"name".padEnd(pad)}  chars  ok   note`);
  for (const r of results.sort((a, b) => a.name.localeCompare(b.name))) {
    console.log(
      `${r.name.padEnd(pad)}  ${String(r.chars).padStart(5)}  ${r.ok ? "yes" : "NO "}  ${r.note}`,
    );
  }

  const bad = results.filter((r) => !r.ok);
  if (bad.length) {
    console.error(
      `\n${bad.length}/${results.length} failed. Retry those with --w3m, or check the URL by hand.`,
    );
    process.exit(1);
  }
  console.log(`\n${results.length}/${results.length} ok → ${outdir}`);
}

// Guard: importing this module (tests) must not fire the CLI.
if (import.meta.main) await main();
