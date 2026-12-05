/**
 * Project memory: the why, in a file, append-only.
 *
 * The property that matters is that a rewrite is *detected*. A memory an agent can edit to fit the current story is
 * worse than no memory, because the next session trusts it.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECTIONS, appendMemory, lostLines, openQuestions, readMemory, scaffold, summarise } from "./memory.ts";

let dir = "";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbor-memory-"));
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("scaffold", () => {
  test("has every section, so an append never has to create structure", () => {
    const s = scaffold();
    for (const title of Object.values(SECTIONS)) expect(s).toContain(`## ${title}`);
    expect(s).toContain("Append-only");
  });

  test("a repo with no memory still yields the scaffold", async () => {
    const empty = await mkdtemp(join(tmpdir(), "harbor-memory-empty-"));
    expect(await readMemory(empty)).toContain("## Dead ends");
    await rm(empty, { recursive: true, force: true });
  });
});

describe("appending", () => {
  test("creates the file and puts the line in the requested section", async () => {
    const repo = join(dir, "a");
    await appendMemory(repo, "dead-ends", "retry loop hid the real error", { by: "agent", date: "2026-12-04" });
    const text = await Bun.file(join(repo, "MEMORY.md")).text();
    expect(text).toContain("## Dead ends");
    expect(text).toContain("- 2026-12-04 · agent · retry loop hid the real error");
  });

  test("lands inside its own section, not at the end of the file", async () => {
    const repo = join(dir, "b");
    await appendMemory(repo, "gotchas", "port 5173 is hardcoded in vite config");
    await appendMemory(repo, "questions", "should the zone require auth in dev?");
    const text = await Bun.file(join(repo, "MEMORY.md")).text();
    const gotchas = text.indexOf("## Gotchas");
    const line = text.indexOf("port 5173 is hardcoded");
    const questions = text.indexOf("## Open questions");
    expect(line).toBeGreaterThan(gotchas);
    expect(line).toBeLessThan(questions);
  });
});

describe("append-only detection", () => {
  test("finds a removed line", () => {
    const before = "## Decisions\n- a\n- b\n";
    const after = "## Decisions\n- a\n";
    expect(lostLines(before, after)).toEqual(["- b"]);
  });

  test("a rewrite that keeps nothing loses everything", () => {
    const before = "# MEMORY\n\n## Decisions\n- keep the gate small\n";
    const after = "# MEMORY\n\n- everything before was wrong\n";
    expect(lostLines(before, after)).toContain("- keep the gate small");
  });

  test("pure appends lose nothing", () => {
    const before = "## Decisions\n- a\n";
    const after = "## Decisions\n- a\n- b\n";
    expect(lostLines(before, after)).toEqual([]);
  });

  test("reordering is not deletion", () => {
    const before = "## Decisions\n- a\n- b\n";
    const after = "## Decisions\n- b\n- a\n";
    expect(lostLines(before, after)).toEqual([]);
  });

  test("blank lines and whitespace are ignored", () => {
    const before = "## Decisions\n\n- a\n";
    const after = "## Decisions\n-  a  \n\n";
    expect(lostLines(before, after)).toEqual([]);
  });
});

describe("open questions on the gate screen", () => {
  const mem = [
    "# MEMORY",
    "",
    "## Decisions",
    "- a decision, not a question",
    "",
    "## Gotchas",
    "- a gotcha, also not a question",
    "",
    "## Open questions",
    "- 2026-12-01 · harbor · oldest question",
    "- 2026-12-05 · harbor · should leases be probed?",
    "- 2026-12-05 · harbor · does wild_west get a remote?",
  ].join("\n");

  test("returns the newest entries, oldest first, with the bullet stripped", () => {
    expect(openQuestions(mem, 2)).toEqual([
      "2026-12-05 · harbor · should leases be probed?",
      "2026-12-05 · harbor · does wild_west get a remote?",
    ]);
  });

  test("a hard-wrapped entry is one question, not a severed first line", () => {
    const wrapped = [
      "## Open questions",
      "- 2026-12-05 · harbor · a question that was",
      "  wrapped by an editor mid-sentence",
      "- next one",
    ].join("\n");
    expect(openQuestions(wrapped, 3)).toEqual([
      "2026-12-05 · harbor · a question that was wrapped by an editor mid-sentence",
      "next one",
    ]);
  });

  test("never leaks entries from another section", () => {
    const qs = openQuestions(mem, 10);
    expect(qs).toHaveLength(3);
    expect(qs.join("\n")).not.toContain("decision");
    expect(qs.join("\n")).not.toContain("gotcha");
  });

  test("a missing or empty section yields nothing rather than guessing", () => {
    expect(openQuestions("# MEMORY\n\n## Decisions\n- only a decision\n")).toEqual([]);
    expect(openQuestions("")).toEqual([]);
    expect(openQuestions(scaffold())).toEqual([]);
  });

  test("one runaway entry is truncated, not printed wholesale next to PASS", () => {
    const long = `## Open questions\n- ${"x".repeat(500)}\n`;
    const [q] = openQuestions(long, 3, 80);
    expect(q!.length).toBeLessThanOrEqual(80);
    expect(q!.endsWith("…")).toBe(true);
  });
});

describe("summary for the prompt", () => {
  test("keeps the most recent entries per section and stays bounded", async () => {
    const repo = join(dir, "c");
    for (let i = 1; i <= 20; i++) await appendMemory(repo, "decisions", `decision ${i}`, { date: "2026-12-04" });
    const text = await readMemory(repo);
    const s = summarise(text, 800, 3);
    expect(s).toContain("decision 20");
    expect(s).toContain("decision 18");
    expect(s).not.toContain("decision 1 ");
    expect(s.length).toBeLessThanOrEqual(900);
  });

  test("an empty memory summarises to nothing rather than to headers", () => {
    expect(summarise("")).toBe("");
    expect(summarise(scaffold())).toBe("");
  });
});
