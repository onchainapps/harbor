/**
 * Skill libraries: declare a git source, vendor its skills into `.hermes/skills/`, pin them in a lockfile.
 *
 * The property under test is the one that makes this gateable: a *changed* vendored skill, or a source that moved,
 * has to be visible. A sync that silently follows `main` is the thing this replaces.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOCK_FILE,
  REGISTRY_FILE,
  TARGET_DIR,
  addLibrary,
  digestDir,
  listSkills,
  nameFromUrl,
  readRegistry,
  removeLibrary,
  syncLibraries,
} from "./skills.ts";

let root = "";
let remote = "";
let source = "";

async function sh(cwd: string, args: string[]): Promise<string> {
  const p = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  const err = await new Response(p.stderr).text();
  const code = await p.exited;
  if (code !== 0) throw new Error(`${args.join(" ")} failed: ${err || out}`);
  return out.trim();
}

const SKILL_A = "---\nname: alpha\ndescription: alpha skill\nmetadata:\n  category: security\n---\n\n# alpha\n";

async function commitSource(files: Record<string, string>, message: string): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(source, rel);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, body);
  }
  await sh(source, ["git", "add", "-A"]);
  await sh(source, ["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", message]);
  await sh(source, ["git", "push", "-q", "origin", "main"]);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "harbor-skills-"));
  source = join(root, "src");
  remote = join(root, "remote.git");
  // Remote first, then a source repo that already has it as `origin` — otherwise the first push has nowhere to go.
  await sh(root, ["git", "init", "-q", "--bare", remote]);
  await mkdir(source, { recursive: true });
  await sh(root, ["git", "init", "-q", "-b", "main", source]);
  await sh(source, ["git", "remote", "add", "origin", remote]);
  await commitSource(
    {
      "skills/alpha/SKILL.md": SKILL_A,
      "skills/alpha/references/notes.md": "notes\n",
      "skills/beta/SKILL.md": "---\nname: beta\ndescription: beta skill\n---\n",
      "README.md": "a skills repo\n",
    },
    "initial",
  );
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe("names and discovery", () => {
  test("library name comes from the URL, with .git and separators stripped", () => {
    expect(nameFromUrl("https://github.com/HarmonicLabs/hlabs-skills.git")).toBe("hlabs-skills");
    expect(nameFromUrl("git@github.com:org/some_skills")).toBe("some_skills");
  });

  test("a skill is a directory with a SKILL.md, not a loose file", async () => {
    expect(await listSkills(source)).toEqual(["alpha", "beta"]);
  });

  test("digest covers nested files and ignores .git", async () => {
    const a = await digestDir(join(source, "skills/alpha"));
    expect(a.files).toBe(2);
    expect(a.digest).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("declare, sync, pin", () => {
  test("sync vendors every declared skill and writes a lockfile", async () => {
    const repo = join(root, "project");
    await mkdir(repo, { recursive: true });
    await addLibrary(repo, remote, { name: "lib", ref: "main" });

    const reg = await readRegistry(repo);
    expect(reg.libraries[0]!.url).toBe(remote);

    const res = await syncLibraries(repo);
    expect(res.written).toBe(2);
    expect(existsSync(join(repo, TARGET_DIR, "alpha/SKILL.md"))).toBe(true);
    expect(existsSync(join(repo, TARGET_DIR, "alpha/references/notes.md"))).toBe(true);
    expect(existsSync(join(repo, TARGET_DIR, "beta/SKILL.md"))).toBe(true);

    const lock = (await Bun.file(join(repo, LOCK_FILE)).json()) as {
      libraries: { commit: string; skills: { name: string; digest: string }[] }[];
    };
    expect(lock.libraries[0]!.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(lock.libraries[0]!.skills.map((s) => s.name)).toEqual(["alpha", "beta"]);
    expect(lock.libraries[0]!.skills[0]!.digest).toBe((await digestDir(join(repo, TARGET_DIR, "alpha"))).digest);

    const clean = await syncLibraries(repo, { check: true });
    expect(clean.drift).toEqual([]);
  });

  test("an edited vendored skill is drift, and --check does not repair it", async () => {
    const repo = join(root, "edited");
    await mkdir(repo, { recursive: true });
    await addLibrary(repo, remote, { name: "lib" });
    await syncLibraries(repo);

    await writeFile(join(repo, TARGET_DIR, "alpha/SKILL.md"), `${SKILL_A}\nsneaky edit\n`);
    const res = await syncLibraries(repo, { check: true });
    expect(res.drift.join("\n")).toContain("alpha");
    expect(res.drift.join("\n")).toContain("differs");
    // check mode must leave the file alone
    expect(await Bun.file(join(repo, TARGET_DIR, "alpha/SKILL.md")).text()).toContain("sneaky edit");
  });

  test("a source that moved is drift even when the copy is untouched", async () => {
    const repo = join(root, "moved");
    await mkdir(repo, { recursive: true });
    await addLibrary(repo, remote, { name: "lib" });
    await syncLibraries(repo);

    await commitSource({ "skills/beta/SKILL.md": "---\nname: beta\ndescription: beta v2\n---\n" }, "beta v2");
    const res = await syncLibraries(repo, { check: true });
    expect(res.drift.join("\n")).toMatch(/source moved/);
  });

  test("a deleted copy is named, not silently re-created by --check", async () => {
    const repo = join(root, "deleted");
    await mkdir(repo, { recursive: true });
    await addLibrary(repo, remote, { name: "lib" });
    await syncLibraries(repo);
    await rm(join(repo, TARGET_DIR, "beta"), { recursive: true, force: true });
    const res = await syncLibraries(repo, { check: true });
    expect(res.drift.join("\n")).toContain("missing");
  });
});

describe("registry hygiene", () => {
  test("a duplicate library name is refused", async () => {
    const repo = join(root, "dupes");
    await mkdir(repo, { recursive: true });
    await addLibrary(repo, remote, { name: "lib" });
    await expect(addLibrary(repo, remote, { name: "lib" })).rejects.toThrow(/already declared/);
  });

  test("remove drops the declaration and the cache", async () => {
    const repo = join(root, "remove");
    await mkdir(repo, { recursive: true });
    await addLibrary(repo, remote, { name: "lib" });
    expect(await removeLibrary(repo, "lib")).toBe(true);
    expect((await readRegistry(repo)).libraries).toEqual([]);
    expect(existsSync(join(repo, ".harbor/skill-cache/lib"))).toBe(false);
    expect(JSON.parse(await Bun.file(join(repo, REGISTRY_FILE)).text()).libraries).toEqual([]);
  });

  test("a library with no skills under subdir is an error, not an empty success", async () => {
    const repo = join(root, "empty");
    await mkdir(repo, { recursive: true });
    await addLibrary(repo, remote, { name: "lib", subdir: "nope" });
    await expect(syncLibraries(repo)).rejects.toThrow(/no 'nope\/' directory/);
  });
});
