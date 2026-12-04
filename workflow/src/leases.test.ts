/**
 * Resource leases: exclusive access to what a worktree cannot isolate.
 *
 * Ports are verified against the machine; every other kind is a lockfile that coordinates harbor runs — and the
 * tests say so, because claiming more than that would be the same lie as a gate that never ran.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLeases, leasesFor, parseLease, releaseLeases } from "./leases.ts";

let dir = "";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbor-leases-"));
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("parsing", () => {
  test("splits kind from value", () => {
    expect(parseLease("gpu:0-3")).toEqual({ kind: "gpu", value: "0-3", raw: "gpu:0-3" });
    expect(parseLease("container:dfly.rad").value).toBe("dfly.rad");
  });

  test("a bare string is an 'other' lease rather than an error", () => {
    expect(parseLease("big-lock").kind).toBe("other");
  });

  test("recipe `ports` is sugar for port leases", () => {
    expect(leasesFor({ ports: [5173, 8787] })).toEqual(["port:5173", "port:8787"]);
    expect(leasesFor({ leases: ["gpu:0"], ports: [1] })).toEqual(["gpu:0", "port:1"]);
    expect(leasesFor({})).toEqual([]);
  });
});

describe("acquiring", () => {
  test("takes all of them, then reports a conflict to a second holder", async () => {
    const d = join(dir, "a");
    const first = await acquireLeases(["gpu:0-3"], { dir: d, slice: "01-x" });
    expect(first.conflicts).toEqual([]);
    expect(first.handles).toHaveLength(1);
    expect(existsSync(first.handles[0]!.path)).toBe(true);

    // Same process, second acquire: the lock is held by a live pid, so it must conflict.
    const second = await acquireLeases(["gpu:0-3"], { dir: d, slice: "02-y" });
    expect(second.conflicts).toHaveLength(1);
    expect(second.conflicts[0]!.reason).toContain("held by '01-x'");
    expect(second.handles).toEqual([]);

    releaseLeases(first.handles);
    expect(existsSync(first.handles[0]!.path)).toBe(false);
  });

  test("is all-or-nothing: a partial set is released, never half-held", async () => {
    const d = join(dir, "b");
    const held = await acquireLeases(["gpu:1"], { dir: d, slice: "01-x" });
    const attempt = await acquireLeases(["gpu:1", "gpu:2"], { dir: d, slice: "02-y" });
    expect(attempt.conflicts).toHaveLength(1);
    expect(attempt.handles).toHaveLength(0);
    // gpu:2 must not be left locked by the failed attempt
    releaseLeases(held.handles);
    const later = await acquireLeases(["gpu:2"], { dir: d, slice: "03-z" });
    expect(later.conflicts).toEqual([]);
    releaseLeases(later.handles);
  });

  test("a stale lock from a dead pid is reclaimed", async () => {
    const d = join(dir, "c");
    await mkdir(d, { recursive: true });
    await writeFile(join(d, "gpu-7.lock"), JSON.stringify({ slice: "dead", pid: 999_999, at: "2026-01-01" }));
    const got = await acquireLeases(["gpu:7"], { dir: d, slice: "01-x" });
    expect(got.conflicts).toEqual([]);
    const body = JSON.parse(readFileSync(got.handles[0]!.path, "utf8")) as { slice: string };
    expect(body.slice).toBe("01-x");
    releaseLeases(got.handles);
  });

  test("a port lease is checked against the machine, not just the lockfile", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("held") });
    const d = join(dir, "d");
    const got = await acquireLeases([`port:${server.port}`], { dir: d, slice: "01-x" });
    expect(got.conflicts).toHaveLength(1);
    expect(got.conflicts[0]!.reason).toContain("listening");
    server.stop(true);
  });

  test("no resources means no directory and no work", async () => {
    const d = join(dir, "e");
    const got = await acquireLeases([], { dir: d, slice: "01-x" });
    expect(got.handles).toEqual([]);
    expect(existsSync(d)).toBe(false);
  });
});
