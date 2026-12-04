#!/usr/bin/env bun
/**
 * watch-install.ts — make the loop start itself.
 *
 * `harbor watch` can run a project overnight, but something has to start it: a terminal you leave open is not a
 * scheduler. This writes a systemd **user** unit, enables it, and refuses to install when the conditions would make
 * it fail at 02:00 — which is the part that matters, because a loop that dies at 02:00 looks exactly like a loop
 * with nothing to do.
 *
 * Preflight, all three learned the hard way:
 *   · the repo must be ARMED (gate exists, guardrail wired for the profile)
 *   · the working tree must be clean (merge refuses a dirty tree)
 *   · the trunk must be checked out (merge merges into the checked-out branch)
 *
 * Usage:
 *   bun workflow/src/watch-install.ts install --repo DIR --profile NAME [--interval 900]
 *                                             [--policy reviewed|gated] [--review-pending]
 *                                             [--max-cost-usd N] [--name SLUG] [--dry-run]
 *   bun workflow/src/watch-install.ts status  [--name SLUG]
 *   bun workflow/src/watch-install.ts uninstall [--name SLUG]
 */

import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const UNITS = join(process.env.HOME ?? "", ".config/systemd/user");

function arg(argv: string[], n: string, d?: string): string | undefined {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : d;
}

async function sh(cmd: string[]): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: `${o}${e}`.trim() };
}

const unitName = (slug: string) => `harbor-watch-${slug}`;

function unitFile(opts: {
  slug: string;
  repo: string;
  profile: string;
  interval: number;
  policy: string;
  reviewPending: boolean;
  maxCost?: string;
}): string {
  const exec = [
    "%h/.bun/bin/bun",
    join(ROOT, "workflow/src/watch.ts"),
    "--repo", opts.repo,
    "--profile", opts.profile,
    "--interval", String(opts.interval),
    "--policy", opts.policy,
    ...(opts.reviewPending ? ["--review-pending"] : []),
    ...(opts.maxCost ? ["--max-cost-usd", opts.maxCost] : []),
  ];
  return `[Unit]
Description=harbor watch — ${opts.repo}
Documentation=file://${join(ROOT, "AGENTS.md")}
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${ROOT}
Environment=PATH=%h/.bun/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=${exec.join(" ")}
# The loop holds its own per-repo lock, so a duplicate start exits non-zero harmlessly.
Restart=on-failure
RestartSec=60
# A watch that gives up should stay down; the ledger and .harbor/watch.log say why.
StartLimitBurst=3
StartLimitIntervalSec=3600

[Install]
WantedBy=default.target
`;
}

async function preflight(repo: string, profile: string): Promise<string[]> {
  const problems: string[] = [];

  const doctor = Bun.spawnSync(["bun", join(HERE, "doctor.ts"), "--repo", repo, "--profile", profile, "--json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const d = JSON.parse(new TextDecoder().decode(doctor.stdout)) as { armed: boolean; gateOk?: boolean; guardrailOk?: boolean };
    if (!d.gateOk) problems.push(`no usable gate for ${repo} — run \`harbor init --repo ${repo}\``);
    if (!d.guardrailOk) problems.push(`no guardrail wired for profile '${profile}' — an unattended loop needs a deny hook`);
  } catch {
    problems.push("doctor could not be read — refusing to install blind");
  }

  const dirty = await sh(["git", "-C", repo, "status", "--porcelain", "--", ".", ":(exclude).worktrees", ":(exclude).harbor", ":(exclude)tasks"]);
  if (dirty.out.trim()) problems.push(`working tree is dirty — merge would refuse: ${dirty.out.split("\n")[0]}`);

  const head = (await sh(["git", "-C", repo, "rev-parse", "--abbrev-ref", "HEAD"])).out;
  if (!["main", "master", "trunk"].includes(head)) {
    problems.push(`HEAD is '${head}' — merge merges into the checked-out branch, so the trunk must be checked out`);
  }

  return problems;
}

async function main(): Promise<number> {
  const argv = Bun.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || argv.includes("--help") || argv.includes("-h")) {
    console.error("usage: watch-install.ts install|status|uninstall --repo DIR --profile NAME [--interval 900] [--name SLUG]");
    return 2;
  }

  if (cmd === "install") {
    const repoArg = arg(argv, "--repo");
    const profile = (arg(argv, "--profile") ?? "").trim();
    if (!repoArg || !profile) {
      console.error("install: --repo and --profile are required (an unattended loop needs to know which agent runs it)");
      return 2;
    }
    const repo = resolve(repoArg);
    const slug = arg(argv, "--name") ?? basename(repo).replace(/[^\w.-]/g, "-");
    const dry = argv.includes("--dry-run");

    const problems = await preflight(repo, profile);
    const unit = unitFile({
      slug,
      repo,
      profile,
      interval: Number(arg(argv, "--interval") ?? "900"),
      policy: arg(argv, "--policy") ?? "reviewed",
      reviewPending: argv.includes("--review-pending"),
      maxCost: arg(argv, "--max-cost-usd"),
    });

    if (dry) {
      console.log(unit);
      console.log(problems.length ? `\nWOULD REFUSE:\n${problems.map((p) => `  ✗ ${p}`).join("\n")}` : "\npreflight: ok");
      return problems.length ? 1 : 0;
    }
    if (problems.length) {
      console.error(`install: refusing — this loop would fail at 02:00 and look like it had nothing to do:`);
      for (const p of problems) console.error(`  ✗ ${p}`);
      return 1;
    }

    mkdirSync(UNITS, { recursive: true });
    await Bun.write(join(UNITS, `${unitName(slug)}.service`), unit);
    await sh(["systemctl", "--user", "daemon-reload"]);
    const enabled = await sh(["systemctl", "--user", "enable", "--now", unitName(slug)]);
    if (enabled.code !== 0) {
      console.error(`install: unit written but could not start: ${enabled.out.split("\n")[0]}`);
      return 1;
    }

    console.log(`installed ${unitName(slug)}.service — the loop runs until you stop it`);
    console.log(`  watch:  journalctl --user -u ${unitName(slug)} -f`);
    console.log(`  ledger: harbor ledger report --repo ${repo}`);
    console.log(`  stop:   harbor watch uninstall --name ${slug}`);
    return 0;
  }

  if (cmd === "status") {
    const slug = arg(argv, "--name") ?? "";
    const names = slug ? [slug] : readdirSync(UNITS).filter((f) => f.startsWith("harbor-watch-") && f.endsWith(".service")).map((f) => f.replace(/\.service$/, ""));
    if (!names.length) {
      console.log("no harbor watch units installed");
      return 0;
    }
    for (const n of names) {
      const s = await sh(["systemctl", "--user", "is-active", n]);
      const since = await sh(["systemctl", "--user", "show", n, "-p", "ActiveEnterTimestamp", "--value"]);
      console.log(`${n.padEnd(34)} ${s.out.padEnd(10)} since ${since.out || "-"}`);
    }
    return 0;
  }

  if (cmd === "uninstall") {
    const slug = arg(argv, "--name");
    if (!slug) {
      console.error("uninstall: --name is required (which unit?)");
      return 2;
    }
    const path = join(UNITS, `${unitName(slug)}.service`);
    await sh(["systemctl", "--user", "disable", "--now", unitName(slug)]);
    if (existsSync(path)) rmSync(path);
    await sh(["systemctl", "--user", "daemon-reload"]);
    console.log(`removed ${unitName(slug)}`);
    return 0;
  }

  console.error(`watch-install: unknown command '${cmd}'`);
  return 2;
}

process.exit(await main());
