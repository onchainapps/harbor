/**
 * paths.ts — where per-run scratch files live.
 *
 * Keyed by repo AND slice. Two projects both having `01-readme.md` is normal, not an error — but with a slug-only
 * key they would overwrite each other's usage file and each other's merged gate recipe. In a fleet that is silent
 * cross-talk: repo A's cost lands on repo B's run.
 */

import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";

/** Stable, filesystem-safe key for one (repo, slice) pair. */
export function runKey(repo: string, slug: string): string {
  const abs = resolve(repo);
  const hash = createHash("sha256").update(abs).digest("hex").slice(0, 8);
  const name = basename(abs).replace(/[^\w.-]/g, "-").slice(0, 24);
  const safeSlug = slug.replace(/[^\w.-]/g, "-").slice(0, 40);
  return `${name}-${hash}-${safeSlug}`;
}
