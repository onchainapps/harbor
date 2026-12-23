#!/usr/bin/env bun
/**
 * log.ts — what a step's run said.
 *
 * An exit code tells you whether the program worked. The log tells you what it did and where it stopped — and for an
 * agent that cannot watch a screen, the log is the only view of a running program there is. So a step may declare:
 *
 *   expect: string[]  regexes that must appear in what the step printed (stdout/stderr)
 *   log:    string    the file the program wrote — recorded in the evidence and searched by `expect`
 *
 * The gate records the facts (bytes, lines, digest, last lines) and asserts what the recipe names. It does not judge
 * whether the events are the right events: that list belongs in the recipe a human reviews, like every other policy
 * in harbor.
 */

import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Step } from "./recipe.ts";

/** Non-empty lines of the log carried in the evidence — the same count the gate keeps for a step's output. */
export const LOG_TAIL_LINES = 25;

export interface LogRecord {
  /** As declared in the recipe, relative to the repo. */
  path: string;
  bytes: number;
  /** Non-empty lines. */
  lines: number;
  /** sha256 of the file bytes, first 16 hex — the same digest convention as the verdict. */
  digest: string;
  /** Last `LOG_TAIL_LINES` lines, so a reader does not have to re-run the step to see how it ended. */
  tail: string[];
}

export interface LogFinding {
  ok: boolean;
  /** One line per failure, for the evidence tail and the console. Empty when ok. */
  reasons: string[];
  /** Patterns that did not appear. */
  missing?: string[];
  /** Present when `log` was declared and the file could be read. */
  record?: LogRecord;
}

/**
 * Read the log file a step declared. A missing file is a reason, not a throw: a program that crashed before it wrote
 * anything is exactly the case where the reader needs to hear "log missing", not a stack trace from the gate.
 */
export async function readLog(
  repo: string,
  rel: string,
): Promise<{ record?: LogRecord; text: string; reason?: string }> {
  const abs = resolve(repo, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) return { text: "", reason: `log missing: ${rel}` };
  const buf = new Uint8Array(await Bun.file(abs).arrayBuffer());
  const text = new TextDecoder().decode(buf);
  const lines = text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  const digest = new Bun.CryptoHasher("sha256").update(buf).digest("hex").slice(0, 16);
  return {
    text,
    record: {
      path: rel,
      bytes: buf.byteLength,
      lines: lines.length,
      digest,
      tail: lines.slice(-LOG_TAIL_LINES),
    },
  };
}

/**
 * Check a step's log contract against what it produced.
 *
 * Returns `undefined` when the step declared neither `log` nor `expect` (the common case: no extra work, no record).
 * `expect` searches the step's own stdout/stderr plus the log file, so a recipe can assert "the program said it
 * booted" whether it prints or writes. Declaring `log` alone still asserts "this run left a non-empty log".
 */
export async function checkStepLog(
  repo: string,
  step: Pick<Step, "log" | "expect">,
  output: string,
): Promise<LogFinding | undefined> {
  if (!step.log && !step.expect?.length) return undefined;

  const reasons: string[] = [];
  const missing: string[] = [];
  let record: LogRecord | undefined;
  let searchable = output;

  if (step.log) {
    const got = await readLog(repo, step.log);
    record = got.record;
    if (got.reason) reasons.push(got.reason);
    else {
      searchable = `${output}\n${got.text}`;
      if (record!.bytes === 0) reasons.push(`log empty: ${step.log}`);
    }
  }

  for (const pattern of step.expect ?? []) {
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch {
      reasons.push(`expect is not a valid regex: ${pattern}`);
      continue;
    }
    if (!re.test(searchable)) {
      missing.push(pattern);
      reasons.push(`expected event not in output${step.log && record ? ` or ${step.log}` : ""}: ${pattern}`);
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
    ...(missing.length ? { missing } : {}),
    ...(record ? { record } : {}),
  };
}
