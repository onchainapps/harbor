/**
 * Provenance: the rebuild must carry the incumbent's feature set (issue #30).
 *
 * The concrete failure: a daily rebuilt from `30872f44` + one hunk passed every gate and dropped the CED prefill split
 * the served binary had. Prefill 3,433 → ~1.5k tok/s; `MANIFEST` named the right source and the wrong feature set.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkProvenance, compareProvenance, parseProvenance, readProvenance, writeProvenance } from "./provenance.ts";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbor-prov-"));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const git = (cwd: string, args: string[]) => {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if ((p.exitCode ?? 1) !== 0) throw new Error(p.stderr.toString());
  return p.stdout.toString().trim();
};

describe("slice provenance section", () => {
  const slice = `# 04 — daily promotion

## Provenance

- commit \`30872f44\`
- feature \`file:crates/engine/ced.rs\`
- feature \`grep:ced_prefill_split\`
- incumbent \`ds41-kvrep270-20261213\`
- prefill 2500

## Acceptance

- builds
`;

  test("commits, features, incumbent and a prefill floor are read", () => {
    const spec = parseProvenance(slice);
    expect(spec.commits).toEqual(["30872f44"]);
    expect(spec.features).toEqual(["file:crates/engine/ced.rs", "grep:ced_prefill_split"]);
    expect(spec.incumbent).toBe("ds41-kvrep270-20261213");
    expect(spec.prefill).toBe(2500);
  });

  test("a slice with no section has no requirements", () => {
    expect(parseProvenance("# x\n\n## Files\n\n- `a.ts`\n")).toEqual({ commits: [], features: [] });
  });
});

describe("checking a tree", () => {
  let repo = "";
  let head = "";

  beforeAll(async () => {
    repo = join(dir, "repo");
    await mkdir(join(repo, "crates", "engine"), { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    await writeFile(join(repo, "crates/engine/ced.rs"), "fn ced_prefill_split() {}\n");
    await writeFile(join(repo, "README.md"), "x\n");
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base"]);
    head = git(repo, ["rev-parse", "HEAD"]);
    await writeFile(join(repo, "second.txt"), "2\n");
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "second"]);
  });

  test("an ancestor commit, a marker file and a grep marker all pass", async () => {
    const res = await checkProvenance(repo, {
      commits: [head],
      features: ["file:crates/engine/ced.rs", "grep:ced_prefill_split"],
    });
    expect(res.ok).toBe(true);
    expect(res.missing).toEqual([]);
  });

  test("a commit that is not on the branch is named", async () => {
    const res = await checkProvenance(repo, { commits: ["deadbeefdeadbeef"], features: [] });
    expect(res.ok).toBe(false);
    expect(res.missing[0]).toContain("deadbeefdeadbeef");
  });

  test("a missing marker file names the path; a missing grep pattern names the pattern", async () => {
    const file = await checkProvenance(repo, { commits: [], features: ["file:crates/engine/kv.rs"] });
    expect(file.missing[0]).toContain("crates/engine/kv.rs");

    const grep = await checkProvenance(repo, { commits: [], features: ["grep:vision_sidecar"] });
    expect(grep.missing[0]).toContain("vision_sidecar");
  });
});

describe("comparing freezes", () => {
  const incumbent = {
    commits: ["30872f44"],
    features: ["ced_prefill_split", "kv_replication"],
    binary: { sha256: "5d65d6f9af4e" },
    prefill: { tokPerSec: 3433 },
  };

  test("a candidate carrying both features with equal-or-better prefill passes", () => {
    const r = compareProvenance(incumbent, {
      commits: ["30872f44", "980d7238"],
      features: ["ced_prefill_split", "kv_replication"],
      binary: { sha256: "f81dd0256576" },
      prefill: { tokPerSec: 3433 },
    });
    expect(r.ok).toBe(true);
  });

  test("a candidate that dropped CED fails, and so does a prefill regression", () => {
    const dropped = compareProvenance(incumbent, {
      features: ["kv_replication"],
      prefill: { tokPerSec: 4000 },
    });
    expect(dropped.ok).toBe(false);
    expect(dropped.problems.join(" ")).toContain("ced_prefill_split");

    const slow = compareProvenance(incumbent, {
      features: ["ced_prefill_split", "kv_replication"],
      prefill: { tokPerSec: 1500 },
    });
    expect(slow.ok).toBe(false);
    expect(slow.problems.join(" ")).toContain("regressed");
  });

  test("no recorded prefill is a refusal unless the check is skipped", () => {
    const cand = { features: ["ced_prefill_split", "kv_replication"] };
    expect(compareProvenance(incumbent, cand).ok).toBe(false);
    expect(compareProvenance(incumbent, cand, { checkPrefill: false }).ok).toBe(true);
  });

  test("an identical binary naming no new commits proves nothing", () => {
    const r = compareProvenance(incumbent, {
      commits: [],
      features: ["ced_prefill_split", "kv_replication"],
      binary: { sha256: "5d65d6f9af4e" },
      prefill: { tokPerSec: 3433 },
    });
    expect(r.ok).toBe(false);
    expect(r.problems.join(" ")).toContain("identical");
  });
});

describe("PROVENANCE file", () => {
  test("written into a freeze and read back", async () => {
    const freeze = join(dir, "freeze");
    await mkdir(freeze, { recursive: true });
    const path = await writeProvenance(freeze, { sourceHead: "abc", features: ["ced"], prefill: { tokPerSec: 1 } });
    expect(path).toContain("PROVENANCE.json");
    expect(readProvenance(freeze)?.features).toEqual(["ced"]);
    expect(readProvenance(join(dir, "nope"))).toBeNull();
  });
});
