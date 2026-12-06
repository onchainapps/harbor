#!/usr/bin/env bun
/**
 * skills.ts — skill libraries: a repo can vendor a *set* of skills from a git source, pinned and verified.
 *
 * A slice already declares `skills: [...]` in its recipe, and `run` resolves them from `<repo>/.hermes/skills/<name>`,
 * the profile, or the hub. What was missing is where a repo-local skill comes *from*: each project re-cloned a
 * skills repo by hand, at whatever commit was current that day, and nothing recorded which one the gate ran against.
 *
 * So: libraries are declared (url + ref + subdir), synced into `<repo>/.hermes/skills/` (which `run` symlinks into
 * every worktree), and pinned in a lockfile with a per-skill digest. `sync --check` makes drift a non-zero exit, which
 * means a recipe can gate it.
 *
 *   harbor skills add <git-url> [--name N] [--ref main] [--subdir skills]
 *   harbor skills sync [--check] [--install <profile>]
 *   harbor skills list [--json]
 *   harbor skills remove <name>
 *
 * All paths are repo-scoped: `.harbor/skills.json` (what you declared), `.harbor/skills.lock.json` (what you got).
 */

import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const REGISTRY_FILE = ".harbor/skills.json";
export const LOCK_FILE = ".harbor/skills.lock.json";
export const CACHE_DIR = ".harbor/skill-cache";
export const TARGET_DIR = ".hermes/skills";

export interface Library {
  /** Local alias; also the cache directory name. */
  name: string;
  url: string;
  /** Branch, tag or commit. Default `main`. */
  ref: string;
  /** Where skills live inside the source repo. Default `skills`. */
  subdir: string;
}

export interface Registry {
  libraries: Library[];
}

export interface SkillLock {
  name: string;
  /** sha256 over the sorted file list + contents, so an edited vendored skill is visible. */
  digest: string;
  files: number;
}

export interface LibraryLock {
  name: string;
  url: string;
  ref: string;
  commit: string;
  skills: SkillLock[];
}

export interface Lock {
  libraries: LibraryLock[];
}

/* --------------------------------------------------------------- helpers */

async function git(cwd: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: out.trim(), err: err.trim() };
}

async function gitRaw(cwd: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: out.trim(), err: err.trim() };
}

/** `https://host/org/repo.git` or `git@host:org/repo` → `repo`. */
export function nameFromUrl(url: string): string {
  const tail = url.replace(/\/+$/, "").split(/[/:]/).pop() ?? "";
  return tail.replace(/\.git$/, "").replace(/[^a-zA-Z0-9._-]/g, "-");
}

/* -------------------------------------------------------------- registry */

export async function readRegistry(repo: string): Promise<Registry> {
  const path = join(repo, REGISTRY_FILE);
  if (!existsSync(path)) return { libraries: [] };
  const raw = (await Bun.file(path).json()) as Partial<Registry>;
  const libraries = Array.isArray(raw.libraries) ? raw.libraries : [];
  for (const l of libraries) {
    if (!l || typeof l.name !== "string" || typeof l.url !== "string") {
      throw new Error(`${REGISTRY_FILE} has a library without name/url — fix the file before syncing`);
    }
  }
  return { libraries: libraries as Library[] };
}

async function writeRegistry(repo: string, reg: Registry): Promise<void> {
  const path = join(repo, REGISTRY_FILE);
  await mkdir(dirname(path), { recursive: true });
  const out = {
    libraries: reg.libraries.map((l) => ({
      name: l.name,
      url: l.url,
      ref: l.ref || "main",
      subdir: l.subdir || "skills",
    })),
  };
  await writeFile(path, `${JSON.stringify(out, null, 2)}\n`);
}

export async function addLibrary(
  repo: string,
  url: string,
  opts: { name?: string; ref?: string; subdir?: string } = {},
): Promise<Library> {
  const reg = await readRegistry(repo);
  const name = (opts.name ?? nameFromUrl(url)).trim();
  if (!name) throw new Error(`cannot derive a library name from '${url}' — pass --name`);
  if (reg.libraries.some((l) => l.name === name)) {
    throw new Error(`library '${name}' is already declared in ${REGISTRY_FILE} — remove it first or pick --name`);
  }
  const lib: Library = { name, url: url.trim(), ref: opts.ref ?? "main", subdir: opts.subdir ?? "skills" };
  reg.libraries.push(lib);
  await writeRegistry(repo, reg);
  return lib;
}

export async function removeLibrary(repo: string, name: string): Promise<boolean> {
  const reg = await readRegistry(repo);
  const before = reg.libraries.length;
  reg.libraries = reg.libraries.filter((l) => l.name !== name);
  if (reg.libraries.length === before) return false;
  await writeRegistry(repo, reg);
  const cache = join(repo, CACHE_DIR, name);
  if (existsSync(cache)) await rm(cache, { recursive: true, force: true });
  return true;
}

/* ------------------------------------------------------------------ sync */

/** Fetch (or clone) one library into the cache and return the checked-out commit. */
async function materialise(repo: string, lib: Library): Promise<string> {
  const cache = join(repo, CACHE_DIR, lib.name);
  const sub = lib.subdir || "skills";
  if (!existsSync(join(cache, ".git"))) {
    await mkdir(dirname(cache), { recursive: true });
    const clone = await gitRaw(dirname(cache), ["clone", "--quiet", lib.url, cache]);
    if (clone.code !== 0) throw new Error(`clone failed for '${lib.name}' (${lib.url}): ${clone.err || clone.out}`);
  }
  const fetch = await git(cache, ["fetch", "--quiet", "--tags", "origin", lib.ref]);
  if (fetch.code !== 0) throw new Error(`fetch '${lib.ref}' failed for '${lib.name}': ${fetch.err || fetch.out}`);
  const reset = await git(cache, ["reset", "--hard", "--quiet", "FETCH_HEAD"]);
  if (reset.code !== 0) throw new Error(`checkout '${lib.ref}' failed for '${lib.name}': ${reset.err || reset.out}`);
  const head = await git(cache, ["rev-parse", "HEAD"]);
  if (head.code !== 0) throw new Error(`cannot resolve HEAD for '${lib.name}'`);
  if (!existsSync(join(cache, sub))) {
    throw new Error(`'${lib.name}' has no '${sub}/' directory at '${lib.ref}' — pass --subdir`);
  }
  return head.out;
}

/** Skill directories inside a materialised library: a dir with a SKILL.md directly under `subdir`. */
export async function listSkills(libraryRoot: string, subdir = "skills"): Promise<string[]> {
  const base = join(libraryRoot, subdir);
  if (!existsSync(base)) return [];
  const out: string[] = [];
  for (const entry of await readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (existsSync(join(base, entry.name, "SKILL.md"))) out.push(entry.name);
  }
  return out.sort();
}

/** sha256 over every file, sorted by relative path — an edited vendored skill changes the digest. */
export async function digestDir(dir: string): Promise<{ digest: string; files: number }> {
  const entries: { rel: string; abs: string }[] = [];
  const walk = async (current: string, prefix: string): Promise<void> => {
    for (const e of await readdir(current, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const abs = join(current, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const info = await stat(abs);
      if (info.isDirectory()) await walk(abs, rel);
      else entries.push({ rel, abs });
    }
  };
  await walk(dir, "");
  entries.sort((a, b) => a.rel.localeCompare(b.rel));
  const hasher = new Bun.CryptoHasher("sha256");
  for (const e of entries) {
    hasher.update(e.rel);
    hasher.update("\0");
    hasher.update(new Uint8Array(await readFile(e.abs)));
    hasher.update("\0");
  }
  return { digest: hasher.digest("hex").slice(0, 16), files: entries.length };
}

export interface SyncPlanEntry {
  library: string;
  commit: string;
  skills: { name: string; digest: string; files: number; changed: boolean }[];
}

export interface SyncResult {
  plan: SyncPlanEntry[];
  drift: string[];
  written: number;
}

/**
 * Sync every declared library into `<repo>/.hermes/skills/`.
 *
 * `check` mode never writes: it compares the declared ref's commit and each skill's digest against the lock, which is
 * what makes this gateable (`harbor skills sync --check` exits 1 on drift).
 */
export async function syncLibraries(repo: string, opts: { check?: boolean; install?: string } = {}): Promise<SyncResult> {
  const reg = await readRegistry(repo);
  const lockPath = join(repo, LOCK_FILE);
  const previous: Lock = existsSync(lockPath) ? ((await Bun.file(lockPath).json()) as Lock) : { libraries: [] };
  const plan: SyncPlanEntry[] = [];
  const drift: string[] = [];
  let written = 0;

  for (const lib of reg.libraries) {
    const commit = await materialise(repo, lib);
    const cache = join(repo, CACHE_DIR, lib.name);
    const skills = await listSkills(cache, lib.subdir || "skills");
    if (!skills.length) {
      throw new Error(`'${lib.name}' declares no skills under '${lib.subdir || "skills"}/' at ${commit.slice(0, 8)}`);
    }
    const prevLib = previous.libraries.find((l) => l.name === lib.name);
    if (opts.check) {
      if (!prevLib) drift.push(`${lib.name}: not in ${LOCK_FILE} — run \`harbor skills sync\``);
      else if (prevLib.commit !== commit) {
        drift.push(`${lib.name}: source moved ${prevLib.commit.slice(0, 8)} → ${commit.slice(0, 8)} — re-sync and review`);
      }
    }

    const entry: SyncPlanEntry = { library: lib.name, commit, skills: [] };
    for (const name of skills) {
      const src = join(cache, lib.subdir || "skills", name);
      const { digest, files } = await digestDir(src);
      const prev = prevLib?.skills.find((s) => s.name === name);
      const changed = !prev || prev.digest !== digest;
      entry.skills.push({ name, digest, files, changed });

      if (opts.check) {
        // Always compare disk against the source of truth. Comparing the *lock* against the source would miss the
        // case this exists for: a vendored skill edited in place while the source sat still.
        const dest = join(repo, TARGET_DIR, name);
        if (!existsSync(dest)) drift.push(`${name}: declared by '${lib.name}' but missing from ${TARGET_DIR}/`);
        else {
          const onDisk = await digestDir(dest);
          if (onDisk.digest !== digest) drift.push(`${name}: vendored copy differs from '${lib.name}'@${commit.slice(0, 8)}`);
          else if (!prev) drift.push(`${name}: present but not locked`);
        }
        continue;
      }

      const dest = join(repo, TARGET_DIR, name);
      await mkdir(dirname(dest), { recursive: true });
      await rm(dest, { recursive: true, force: true });
      await cp(src, dest, { recursive: true });
      written++;

      if (opts.install) {
        const category = await skillCategory(dest);
        const target = join(
          process.env.HOME ?? "",
          ".hermes/profiles",
          opts.install,
          "skills",
          category,
          name,
        );
        await mkdir(dirname(target), { recursive: true });
        await rm(target, { recursive: true, force: true });
        await cp(dest, target, { recursive: true });
      }
    }
    plan.push(entry);
  }

  if (!opts.check) {
    const lock: Lock = {
      libraries: plan.map((p) => ({
        name: p.library,
        url: reg.libraries.find((l) => l.name === p.library)!.url,
        ref: reg.libraries.find((l) => l.name === p.library)!.ref,
        commit: p.commit,
        skills: p.skills.map((s) => ({ name: s.name, digest: s.digest, files: s.files })),
      })),
    };
    await mkdir(dirname(lockPath), { recursive: true });
    await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  }

  return { plan, drift, written };
}

/** `metadata.category` from the front-matter, else `library`. Only used for `--install`. */
async function skillCategory(dir: string): Promise<string> {
  try {
    const text = await readFile(join(dir, "SKILL.md"), "utf8");
    const m = /^---\n([\s\S]*?)\n---/.exec(text);
    const block = m?.[1] ?? "";
    const nested = /category:\s*["']?([a-zA-Z0-9_-]+)["']?/.exec(block);
    return nested?.[1] ?? "library";
  } catch {
    return "library";
  }
}

/* -------------------------------------------------------------------- CLI */

function argOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const repo = resolve(argOf(argv, "--repo") ?? process.cwd());
  const cmd = argv[0];
  const json = argv.includes("--json");
  const positional = argv.slice(1).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));

  const fail = (message: string): never => {
    console.error(`skills: ${message}`);
    process.exit(1);
  };

  if (cmd === "add") {
    const url = positional[0];
    if (!url) fail("usage: harbor skills add <git-url> [--name N] [--ref main] [--subdir skills] [--repo DIR]");
    const lib = await addLibrary(repo, url, {
      name: argOf(argv, "--name"),
      ref: argOf(argv, "--ref"),
      subdir: argOf(argv, "--subdir"),
    }).catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
    console.log(`declared '${lib.name}' → ${REGISTRY_FILE}\n  ${lib.url} @ ${lib.ref} (${lib.subdir}/)\nnext: harbor skills sync --repo ${repo}`);
    process.exit(0);
  }

  if (cmd === "remove") {
    const name = positional[0];
    if (!name) fail("usage: harbor skills remove <name> [--repo DIR]");
    const ok = await removeLibrary(repo, name);
    console.log(ok ? `removed '${name}' from ${REGISTRY_FILE}` : `no library '${name}' in ${REGISTRY_FILE}`);
    process.exit(ok ? 0 : 1);
  }

  if (cmd === "sync") {
    const check = argv.includes("--check");
    const install = argOf(argv, "--install");
    const res = await syncLibraries(repo, { check, install }).catch((e: unknown) =>
      fail(e instanceof Error ? e.message : String(e)),
    );
    if (json) {
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.drift.length ? 1 : 0);
    }
    if (check) {
      if (!res.drift.length) {
        console.log(`skills: in sync (${res.plan.length} librar${res.plan.length === 1 ? "y" : "ies"})`);
        process.exit(0);
      }
      console.error("skills: drift");
      for (const d of res.drift) console.error(`  · ${d}`);
      process.exit(1);
    }
    for (const p of res.plan) {
      const names = p.skills.map((s) => (s.changed ? `${s.name}*` : s.name)).join(", ");
      console.log(`${p.library} @ ${p.commit.slice(0, 8)} → ${p.skills.length} skill(s): ${names}`);
    }
    console.log(
      `synced ${res.written} skill(s) into ${TARGET_DIR}/ · locked in ${LOCK_FILE}` +
        (install ? ` · installed into profile '${install}'` : ""),
    );
    process.exit(0);
  }

  if (cmd === "list") {
    const reg = await readRegistry(repo);
    const lock: Lock = existsSync(join(repo, LOCK_FILE))
      ? ((await Bun.file(join(repo, LOCK_FILE)).json()) as Lock)
      : { libraries: [] };
    if (json) {
      console.log(JSON.stringify({ repo, libraries: reg.libraries, lock }, null, 2));
      process.exit(0);
    }
    if (!reg.libraries.length) {
      console.log(`no libraries declared — \`harbor skills add <git-url> --repo ${repo}\``);
      process.exit(0);
    }
    for (const lib of reg.libraries) {
      const l = lock.libraries.find((x) => x.name === lib.name);
      const pinned = l ? `pinned ${l.commit.slice(0, 8)}` : "not synced";
      console.log(`${lib.name.padEnd(20)} ${lib.ref.padEnd(10)} ${pinned.padEnd(18)} ${lib.url}`);
      for (const s of l?.skills ?? []) console.log(`  · ${s.name} (${s.files} files, ${s.digest})`);
    }
    process.exit(0);
  }

  console.error("usage: harbor skills <add|remove|sync|list> ...  (see `harbor help`)");
  process.exit(2);
}
