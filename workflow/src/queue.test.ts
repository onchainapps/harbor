/**
 * Unit tests for intake (queue refusal) and ledger (cost accounting).
 * Run: bun test
 */

import { describe, expect, test } from "bun:test";
import { judge, judgeLocal, parseSlice, resolveTasksDir, setSliceStatus, type Slice } from "./intake.ts";
import { filterByRepo, summarise, type RunRecord } from "./ledger.ts";
import { runKey } from "./paths.ts";

const sliceText = (over: Partial<Record<"status" | "size" | "depends" | "acceptance" | "files", string>> = {}) =>
  `# 07 — do the thing

**Status:** ${over.status ?? "ready"}
**Size:** ${over.size ?? "S"}
**Depends on:** ${over.depends ?? "none"}

## Task

Something observable.

## Acceptance

${over.acceptance ?? "1. `bun test` exits 0.\n2. `tests/thing.test.ts` has a test that fails before and passes after."}

## Files

${over.files ?? "- **May create/modify:** `src/thing.ts`, `tests/thing.test.ts`\n- **Must not touch:** `package.json`"}
`;

const parse = (text: string, file = "07-thing.md") => parseSlice(file, text);

describe("intake parsing", () => {
  test("reads status, size and dependencies", () => {
    const s = parse(sliceText({ status: "ready", size: "M" }));
    expect(s.status).toBe("ready");
    expect(s.size).toBe("M");
    expect(s.dependsOn).toEqual([]);
  });

  test("extracts After #NN dependencies", () => {
    const s = parse(sliceText({ depends: "After #03" }));
    expect(s.dependsOn).toEqual(["03"]);
  });

  test("treats the template scaffold as no acceptance criteria", () => {
    const template = `# Slice NN — <title>

## Acceptance

Mechanical, reproducible criteria only.

## Files

- **May create/modify:** \`src/…\`, \`tests/…\`
`;
    const s = parse(template, "01-x.md");
    expect(s.hasAcceptance).toBe(false);
  });

  test("refuses the shipped template's placeholder bullets (harbor new writes Status: ready)", () => {
    const template = `# 05-placeholder — temporary repro

**Status:** ready
**Size:** S
**Depends on:** none

## Task

One paragraph, outcomes not activities.

## Acceptance

Mechanical, reproducible criteria only.

1. \`<command>\` exits 0.
2. \`<test file>\` contains a test that fails before this change and passes after.
3. Behavioural: \`<observable outcome>\`.

## Files

- **May create/modify:** \`src/…\`, \`tests/…\`
- **Must not touch:** \`package.json\`
`;
    const s = parse(template, "05-placeholder.md");
    expect(s.hasAcceptance).toBe(false);
    expect(judge(s, [s]).eligible).toBe(false);
  });
});

describe("intake refusal", () => {
  const eta = (s: Slice) => judge(s, [s]);

  test("accepts a ready, small, bounded slice", () => {
    expect(eta(parse(sliceText())).eligible).toBe(true);
  });

  test("refuses anything not ready", () => {
    expect(eta(parse(sliceText({ status: "claimed" }))).eligible).toBe(false);
  });

  test("refuses XL", () => {
    const v = eta(parse(sliceText({ size: "XL" })));
    expect(v.eligible).toBe(false);
    expect(v.reason).toContain("split");
  });

  test("refuses a slice with no acceptance criteria", () => {
    expect(eta(parse(sliceText({ acceptance: "> TBD" }))).eligible).toBe(false);
  });

  test("refuses a slice with no file boundary", () => {
    expect(eta(parse(sliceText({ files: "> unknown" }))).eligible).toBe(false);
  });

  test("blocks on an unfinished dependency", () => {
    const parent = parse(sliceText({ status: "ready" }), "03-parent.md");
    parent.slug = "03-parent";
    const child = parse(sliceText({ depends: "After #03" }), "07-child.md");
    const v = judge(child, [parent, child]);
    expect(v.eligible).toBe(false);
    expect(v.reason).toContain("blocked by #03");
  });

  test("unblocks once the dependency is done", () => {
    const parent = parse(sliceText({ status: "done" }), "03-parent.md");
    const child = parse(sliceText({ depends: "After #03" }), "07-child.md");
    expect(judge(child, [parent, child]).eligible).toBe(true);
  });

  test("blocks on a dependency that does not exist", () => {
    const child = parse(sliceText({ depends: "After #99" }), "07-child.md");
    expect(judge(child, [child]).reason).toContain("does not exist");
  });
});

describe("queue location", () => {
  test("--repo is authoritative: the queue lives in the repo", () => {
    expect(resolveTasksDir({ repo: "/tmp/some-repo" })).toBe("/tmp/some-repo/tasks");
  });

  test("--repo wins even when the repo has no tasks dir yet", () => {
    // The bug this prevents: falling back to harbor's own queue and quietly queueing work for another project.
    expect(resolveTasksDir({ repo: "/tmp/does-not-exist-repo" })).toBe("/tmp/does-not-exist-repo/tasks");
  });

  test("--tasks beats --repo", () => {
    expect(resolveTasksDir({ tasks: "/tmp/explicit", repo: "/tmp/some-repo" })).toBe("/tmp/explicit");
  });

  test("no flags falls back to harbor's own queue", () => {
    expect(resolveTasksDir().endsWith("/tasks")).toBe(true);
  });
});

describe("ledger", () => {
  const rec = (over: Partial<RunRecord>): RunRecord => ({ slice: "x", verdict: "pass", ...over });

  test("cost per accepted change counts failures and retries", () => {
    const rows: RunRecord[] = [
      rec({ costUsd: 1.0, review: "merged" }),
      rec({ costUsd: 2.0, verdict: "fail", review: "rejected" }),
      rec({ costUsd: 3.0, review: "merged" }),
    ];
    const s = summarise(rows);
    expect(s.merged).toBe(2);
    expect(s.rejected).toBe(1);
    // 6 dollars total, 2 accepted changes — failures are not free
    expect(s.costPerAcceptedChange).toBeCloseTo(3.0);
  });

  test("returns null when nothing merged", () => {
    expect(summarise([rec({ costUsd: 5, review: "rejected" })]).costPerAcceptedChange).toBeNull();
  });

  test("empty ledger is not an error", () => {
    expect(summarise([]).runs).toBe(0);
  });

  test("cost is per repo, not per fleet", () => {
    // Two projects, wildly different costs. A shared average would describe neither.
    const rows: RunRecord[] = [
      rec({ repo: "/p/a", costUsd: 4, review: "merged" }),
      rec({ repo: "/p/b", costUsd: 0.02, review: "merged" }),
      rec({ repo: "/p/a", costUsd: 0, verdict: "fail", review: "rejected" }),
    ];
    expect(filterByRepo(rows, "/p/a").length).toBe(2);
    expect(summarise(filterByRepo(rows, "/p/a")).costPerAcceptedChange).toBeCloseTo(4);
    expect(summarise(filterByRepo(rows, "/p/b")).costPerAcceptedChange).toBeCloseTo(0.02);
    expect(summarise(rows).costPerAcceptedChange).toBeCloseTo(2.01); // the average nobody wants
  });

  test("repo matching resolves paths", () => {
    const rows: RunRecord[] = [rec({ repo: "/p/a" })];
    expect(filterByRepo(rows, "/p/./a").length).toBe(1);
    expect(filterByRepo(rows, "/p/b").length).toBe(0);
  });

  test("scratch filenames are keyed by repo AND slug", () => {
    // Two projects both having 01-readme.md is normal. A slug-only key lets repo A's usage file land on repo B.
    const a = runKey("/p/a", "01-readme");
    const b = runKey("/p/b", "01-readme");
    expect(a).not.toBe(b);
    expect(a).toBe(runKey("/p/./a", "01-readme")); // stable
    expect(a).toMatch(/^[a-z0-9.-]+$/); // filesystem-safe
    expect(a).toContain("01-readme");
  });
});

describe("a slice a run must not leave looking queued", () => {
  const slice = "# 07 — x\n\n**Status:** ready\n**Size:** S\n\n## Acceptance\n\n- it works\n\n## Files\n\n- `src/x.ts`\n";

  test("status is rewritten in place, note appended, other fields untouched", () => {
    const out = setSliceStatus(slice, "blocked", "review-reject 2026-12-10T00:00:00Z — scope creep");
    expect(out).toContain("**Status:** blocked");
    expect(out).not.toContain("**Status:** ready");
    expect(out).toContain("**Size:** S");
    expect(out).toContain("> review-reject");
    expect(out).toContain("## Acceptance");
  });

  test("a blocked slice is no longer eligible for intake or pursue", () => {
    const out = setSliceStatus(slice, "blocked");
    const parsed = parseSlice("07-x.md", out);
    expect(judgeLocal(parsed)?.eligible).toBe(false);
    expect(judgeLocal(parsed)?.reason).toContain("blocked");
  });

  test("a slice with no Status line gets one rather than silently staying eligible", () => {
    const out = setSliceStatus("# 08 — y\n", "blocked");
    expect(out).toContain("**Status:** blocked");
  });

  test("idempotent: blocking twice does not stack notes", () => {
    const once = setSliceStatus(slice, "blocked", "review-reject — scope creep");
    const twice = setSliceStatus(once, "blocked");
    expect(twice.match(/review-reject/g)?.length ?? 0).toBe(1);
    expect(twice.match(/\*\*Status:\*\*/g)?.length ?? 0).toBe(1);
  });
});
