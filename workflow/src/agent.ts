#!/usr/bin/env bun
/**
 * agent.ts — how harbor invokes Hermes, in one place.
 *
 * `--profile` is identity: skills, hooks, guardrails, memory. A profile is a persistent
 * `~/.hermes/profiles/<name>/` directory pinned to one default model/provider. Creating a second
 * profile just to hit a different endpoint (issue #32) also spawned an extra gateway and duplicated
 * state. The per-run route (`--agent-model`, `--agent-provider`) is the overlay: same profile,
 * different Hermes `-m` / `--provider` for this invocation only.
 *
 * Hermes `-z` accepts those two flags at the top level. `--base-url` lives on `hermes chat`, not
 * `-z`; a custom endpoint is a named `providers:` entry in the profile, selected with
 * `--agent-provider`.
 */

export interface AgentRoute {
  /** Hermes `-m` / `--model`. Empty means the profile default. */
  model?: string;
  /** Hermes `--provider`. Empty means the profile default. */
  provider?: string;
}

export function argOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export function parseAgentRoute(argv: string[]): AgentRoute {
  const model = (argOf(argv, "--agent-model") ?? "").trim();
  const provider = (argOf(argv, "--agent-provider") ?? "").trim();
  return {
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
  };
}

export function hasRoute(route?: AgentRoute): boolean {
  return Boolean(route?.model || route?.provider);
}

/** Append harbor CLI flags so `watch` / `pursue` can forward a route to `run`. */
export function pushAgentRoute(args: string[], route?: AgentRoute): string[] {
  if (route?.model) args.push("--agent-model", route.model);
  if (route?.provider) args.push("--agent-provider", route.provider);
  return args;
}

/**
 * One-shot Hermes argv. Profile first (identity), then the per-run route. A stub `--agent`
 * command bypasses this entirely — tests of the loop do not go through Hermes.
 */
export function hermesOneshot(
  prompt: string,
  opts: {
    profile?: string;
    skills?: string[];
    route?: AgentRoute;
    inDir?: string;
  } = {},
): string[] {
  const cmd = ["hermes", "-z", prompt];
  if (opts.inDir) cmd.push("--in", opts.inDir);
  if (opts.profile) cmd.push("-p", opts.profile);
  if (opts.route?.model) cmd.push("-m", opts.route.model);
  if (opts.route?.provider) cmd.push("--provider", opts.route.provider);
  if (opts.skills?.length) cmd.push("--skills", opts.skills.join(","));
  return cmd;
}

export function describeRoute(profile: string | undefined, route?: AgentRoute): string {
  const bits: string[] = [];
  if (profile) bits.push(`profile ${profile}`);
  if (route?.model) bits.push(`model ${route.model}`);
  if (route?.provider) bits.push(`provider ${route.provider}`);
  return bits.length ? ` (${bits.join(", ")})` : "";
}
