#!/usr/bin/env bun
/**
 * leases.ts — exclusive access to a contested resource, declared per recipe.
 *
 * A worktree isolates files. It does not isolate four GPUs, a serving port, or a 160 GB model container — and that
 * collision does not look like contention, it looks like a slow agent. A lease makes the wait explicit and the
 * failure honest.
 *
 * Two kinds of check, and the difference matters:
 *   · `port:N` is verified against the machine — something outside harbor may hold it, and a lockfile cannot know.
 *   · every other kind (`gpu:`, `container:`, anything) is a lockfile: cooperation *between harbor runs*. It cannot
 *     see a process harbor did not start, and pretending otherwise would be the same lie as a gate that never ran.
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { portInUse } from "./ports.ts";

export interface LeaseSpec {
  kind: string;
  value: string;
  raw: string;
}

export interface LeaseHandle {
  spec: LeaseSpec;
  path: string;
  held: boolean;
}

export interface LeaseConflict {
  raw: string;
  holder: { slice: string; pid: number; at: string } | null;
  reason: string;
}

export function parseLease(raw: string): LeaseSpec {
  const i = raw.indexOf(":");
  if (i < 0) return { kind: "other", value: raw, raw };
  return { kind: raw.slice(0, i).trim().toLowerCase(), value: raw.slice(i + 1).trim(), raw };
}

/** Recipe `ports` is sugar for `port:` leases — the field existed first and keeps working. */
export function leasesFor(recipe: { leases?: string[]; ports?: number[] }): string[] {
  return [...(recipe.leases ?? []), ...(recipe.ports ?? []).map((p) => `port:${p}`)];
}

const lockPath = (dir: string, spec: LeaseSpec): string =>
  join(dir, `${spec.kind}-${spec.value.replace(/[^\w.-]+/g, "_")}.lock`);

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Take every lease or none. Returns the handles, or the conflicts that stopped it.
 *
 * All-or-nothing on purpose: holding three of four GPUs is a worse state than holding none, because the run would
 * look like it had started.
 */
export async function acquireLeases(
  resources: string[],
  opts: { dir: string; slice: string },
): Promise<{ handles: LeaseHandle[]; conflicts: LeaseConflict[] }> {
  if (!resources.length) return { handles: [], conflicts: [] };
  mkdirSync(opts.dir, { recursive: true });

  const handles: LeaseHandle[] = [];
  const conflicts: LeaseConflict[] = [];

  for (const raw of resources) {
    const spec = parseLease(raw);

    // A port is checked against the machine: another program may hold it, and no lockfile knows that.
    if (spec.kind === "port" && (await portInUse(Number(spec.value)))) {
      conflicts.push({ raw, holder: null, reason: `port ${spec.value} is listening (held outside harbor)` });
      continue;
    }

    const path = lockPath(opts.dir, spec);
    if (existsSync(path)) {
      let holder: LeaseConflict["holder"] = null;
      try {
        const j = JSON.parse(readFileSync(path, "utf8")) as { slice: string; pid: number; at: string };
        holder = j;
      } catch {
        /* unreadable lock — treat as stale rather than blocking forever */
      }
      if (holder && pidAlive(holder.pid)) {
        conflicts.push({ raw, holder, reason: `${raw} held by '${holder.slice}' (pid ${holder.pid})` });
        continue;
      }
      // Stale: the holder died without releasing.
      try {
        unlinkSync(path);
      } catch {
        /* raced with another reclaimer; the write below will fail loudly if so */
      }
    }

    try {
      writeFileSync(
        path,
        JSON.stringify({ slice: opts.slice, pid: process.pid, at: new Date().toISOString(), resource: raw }),
      );
      handles.push({ spec, path, held: true });
    } catch (err) {
      conflicts.push({ raw, holder: null, reason: `could not create lock: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  if (conflicts.length) {
    releaseLeases(handles); // all-or-nothing
    return { handles: [], conflicts };
  }
  return { handles, conflicts: [] };
}

export function releaseLeases(handles: LeaseHandle[]): void {
  for (const h of handles) {
    try {
      const j = JSON.parse(readFileSync(h.path, "utf8")) as { pid: number };
      if (j.pid === process.pid) unlinkSync(h.path);
    } catch {
      /* already gone */
    }
  }
}
