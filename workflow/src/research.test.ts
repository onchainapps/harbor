/**
 * Tests for the research step: parsing URLs out of a slice, and fetching them into the worktree.
 *
 * No network: a local Bun.serve stands in for the outside world, so the test is deterministic and runs offline.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SOURCES, fetchResearch, researchSources, summariseSources, type FetchedSource } from "./research.ts";

const FETCH = new URL("../../fetch.ts", import.meta.url).pathname;

const slice = (research: string) => `# 07-thing

**Status:** ready

## Task

Do the thing.

## Research

${research}

## Acceptance

1. \`bun test\` exits 0.
`;

describe("research parsing", () => {
  test("accepts a bare url and names it from the host and path", () => {
    const s = researchSources(slice("- https://example.com/docs/api"));
    expect(s).toHaveLength(1);
    expect(s[0]!.url).toBe("https://example.com/docs/api");
    expect(s[0]!.name).toContain("example-com");
  });

  test("accepts label=url", () => {
    const s = researchSources(slice("- rfc = https://example.com/rfc8949"));
    expect(s[0]!.name).toBe("rfc");
    expect(s[0]!.url).toBe("https://example.com/rfc8949");
  });

  test("accepts a markdown link", () => {
    const s = researchSources(slice("- [upgrade guide](https://example.com/upgrade)"));
    expect(s[0]!.name).toBe("upgrade-guide");
    expect(s[0]!.url).toBe("https://example.com/upgrade");
  });

  test("dedupes by url and never repeats a name", () => {
    const s = researchSources(
      slice("- a = https://example.com/x\n- b = https://example.com/x\n- a = https://example.com/y"),
    );
    expect(s).toHaveLength(2);
    expect(new Set(s.map((x) => x.name)).size).toBe(2);
  });

  test("ignores prose and stops at the cap", () => {
    expect(researchSources(slice("Nothing here, just a sentence about docs."))).toEqual([]);
    const many = Array.from({ length: MAX_SOURCES + 5 }, (_, i) => `- u${i} = https://example.com/${i}`).join("\n");
    expect(researchSources(slice(many))).toHaveLength(MAX_SOURCES);
  });

  test("no section means no sources", () => {
    expect(researchSources("# x\n\n## Task\n\nstuff\n")).toEqual([]);
  });
});

describe("fetching into the worktree", () => {
  let server: ReturnType<typeof Bun.serve>;
  let dir = "";
  const body = `<html><body><article>${"The quick brown fox jumps over the lazy dog. ".repeat(20)}</article></body></html>`;

  beforeAll(async () => {
    server = Bun.serve({ port: 0, fetch: () => new Response(body, { headers: { "content-type": "text/html" } }) });
    dir = await mkdtemp(join(tmpdir(), "harbor-research-"));
  });

  afterAll(async () => {
    server.stop(true);
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("writes the page text and a manifest that records the source", async () => {
    const url = `http://127.0.0.1:${server.port}/page`;
    const res = await fetchResearch({
      sliceText: slice(`- doc = ${url}`),
      worktree: dir,
      slug: "07-thing",
      fetchScript: FETCH,
    });

    expect(res).not.toBeNull();
    expect(res!.sources[0]!.name).toBe("doc");
    expect(existsSync(join(dir, "research", "doc.txt"))).toBe(true);
    expect(existsSync(join(dir, "research", "SOURCES.md"))).toBe(true);

    const text = await Bun.file(join(dir, "research", "doc.txt")).text();
    expect(text).toContain("quick brown fox");

    const manifest = await Bun.file(join(dir, "research", "SOURCES.md")).text();
    expect(manifest).toContain(url);
    expect(manifest).toContain("| `doc` |");
  });

  test("a dead url is recorded as failed, not silently dropped", async () => {
    const res = await fetchResearch({
      sliceText: slice("- dead = http://127.0.0.1:1/nothing"),
      worktree: dir,
      slug: "07-thing",
      fetchScript: FETCH,
    });
    expect(res!.sources[0]!.ok).toBe(false);
    const manifest = await Bun.file(join(dir, "research", "SOURCES.md")).text();
    expect(manifest).toContain("What is missing");
    expect(manifest).toContain("do not fill the gap from memory");
  });

  test("no Research section means no directory is created", async () => {
    const other = await mkdtemp(join(tmpdir(), "harbor-research-none-"));
    const res = await fetchResearch({
      sliceText: "# x\n\n## Task\n\nnothing\n",
      worktree: other,
      slug: "x",
      fetchScript: FETCH,
    });
    expect(res).toBeNull();
    expect(existsSync(join(other, "research"))).toBe(false);
    await rm(other, { recursive: true, force: true });
  });
});

describe("summariser fan-out", () => {
  const source = (name: string): FetchedSource => ({
    name,
    url: `http://example.invalid/${name}`,
    ok: true,
    chars: 500,
    note: "ok",
    file: `research/${name}.txt`,
  });

  test("one summariser per source, notes indexed, failures recorded", async () => {
    const worktree = await mkdtemp(join(tmpdir(), "harbor-notes-run-"));
    await Bun.write(join(worktree, "research", "alpha.txt"), "source alpha text");
    await Bun.write(join(worktree, "research", "beta.txt"), "source beta text");

    // Writes a real note for alpha, nothing for beta: the failure path must be visible, not silent.
    const script = `case "$HARBOR_NOTE_SOURCE" in *alpha*) printf -- "- bullet one\\n- bullet two\\n\\nUNVERIFIED: nothing else\\n" > "$HARBOR_NOTE_OUT";; esac`;

    const notes = await summariseSources({
      sources: [source("alpha"), source("beta")],
      worktree,
      agentCmd: script,
      taskFile: join(worktree, "tasks/01.md"),
      concurrency: 2,
    });

    expect(notes.length).toBe(2);
    expect(notes.find((n) => n.source === "alpha")!.ok).toBe(true);
    expect(notes.find((n) => n.source === "beta")!.ok).toBe(false);

    const index = await Bun.file(join(worktree, "research", "NOTES.md")).text();
    expect(index).toContain("1/2 sources summarised");
    expect(index).toContain("alpha.note.md");
    expect(index).toContain("**failed**");

    await rm(worktree, { recursive: true, force: true });
  });

  test("no usable sources means no agents are spawned", async () => {
    const worktree = await mkdtemp(join(tmpdir(), "harbor-notes-empty-"));
    const notes = await summariseSources({
      sources: [{ ...source("dead"), ok: false }],
      worktree,
      agentCmd: "echo should-not-run",
      taskFile: "x.md",
    });
    expect(notes).toEqual([]);
    expect(existsSync(join(worktree, "research", "NOTES.md"))).toBe(false);
    await rm(worktree, { recursive: true, force: true });
  });
});
