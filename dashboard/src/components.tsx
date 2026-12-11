import type { JSX } from "solid-js";
import { For, Show } from "solid-js";

/* ------------------------------------------------------------------ types */

export interface Step {
  id: string;
  cmd: string;
  status: string;
  exit: number | null;
  ms: number;
  tail?: string[];
}

export interface Verdict {
  verdict: "pass" | "fail";
  status: string;
  recipe: string;
  repo: string;
  startedAt: string;
  ms: number;
  digest: string;
  steps: Step[];
  failedOn?: string;
  openQuestions?: string[];
}

export interface Run {
  slice: string;
  recipe: string;
  repo: string;
  verdict: string;
  status: string;
  digest: string;
  ms: number;
  review?: string;
  ts: string;
  tokens?: number;
  costUsd?: number;
}

export interface ReviewRecord {
  verdict: "merge" | "reject" | "unparseable";
  head: string;
  base: string;
  diffBytes: number;
  truncated: boolean;
  ms: number;
  reasons: string[];
}

export interface Project {
  id: string;
  name: string;
  path: string;
  exists: boolean;
  recipes: string[];
  seenIn: ("recipe" | "ledger" | "self")[];
}

export interface State {
  project: Project;
  meta: { harborVersion: string; head: string; branch: string; dirty: boolean; now: string; hasGit: boolean };
  gate: Verdict | null;
  history: Verdict[];
  runs: Run[];
  queue: { file: string; title: string; status: string; size: string }[];
  goal: null | {
    title: string;
    doneWhen?: string;
    checks: string[];
    status: string;
    runs: number;
    evidence?: string;
    hermesTask?: string;
    hermesBoard?: string;
  };
  reviews: { total: number; merge: number; reject: number; unparseable: number; latest: ReviewRecord[] };
  memory: { openQuestions: string[]; decisions: number; deadEnds: number; gotchas: number };
  salvage: {
    dirty: { path: string; files: number }[];
    wip: { branch: string; when: string }[];
    patches: { file: string; bytes: number }[];
  };
  metrics: { key: string; points: { digest: string; at: string; value: number }[] }[];
  skills: {
    local: { category: string; name: string; description: string }[];
    libraries: { name: string; url: string; ref: string; commit?: string; skills: { name: string; digest?: string }[] }[];
    installed: { profiles: number; harbor: number; codeAudit: number };
  };
}

/* ---------------------------------------------------------------- helpers */

export function kind(status: string): string {
  const s = status.toLowerCase();
  if (["pass", "passed", "ok", "merge", "healthy", "achieved", "done", "operational"].includes(s)) return "ok";
  if (["fail", "failed", "reject", "down", "failing", "error", "tool-error", "no-work", "wrong-tree"].includes(s)) return "bad";
  if (["timeout", "blocked", "degraded", "warn", "paused", "unparseable", "memory-rewritten"].includes(s)) return "warn";
  return "info";
}

export function ago(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function ms(v: number): string {
  return v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`;
}

/* ------------------------------------------------------------- components */

export function Pill(props: { status: string; mono?: boolean; children?: JSX.Element }) {
  return (
    <span class={`pill ${kind(props.status)} ${props.mono ? "mono" : ""}`}>
      <span class="dot" />
      {props.children ?? props.status}
    </span>
  );
}

export function Spark(props: { values: number[]; class?: string }) {
  const w = 92;
  const h = 34;
  const pts = () => {
    const v = props.values.length ? props.values : [0, 0];
    const max = Math.max(...v, 1);
    const min = Math.min(...v, 0);
    const span = max - min || 1;
    return v
      .map((n, i) => {
        const x = (i / Math.max(1, v.length - 1)) * (w - 2) + 1;
        const y = h - 2 - ((n - min) / span) * (h - 4);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  };
  return (
    <svg class={`spark ${props.class ?? ""}`} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <polyline
        points={pts()}
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linejoin="round"
        stroke-linecap="round"
        opacity="0.85"
      />
    </svg>
  );
}

export function Metric(props: { label: string; value: string; sub?: string; values?: number[]; tone?: string }) {
  return (
    <div class="card">
      <div class="metric-head">
        <div>
          <div class="metric-label">{props.label}</div>
          <div class="metric-value" style={props.tone ? { color: `var(--${props.tone})` } : undefined}>
            {props.value}
          </div>
          <Show when={props.sub}>
            <div class="metric-sub">{props.sub}</div>
          </Show>
        </div>
        <Show when={props.values?.length}>
          <div style={{ color: props.tone ? `var(--${props.tone})` : "var(--blue)" }}>
            <Spark values={props.values!} />
          </div>
        </Show>
      </div>
    </div>
  );
}

export function Rows(props: { children: JSX.Element }) {
  return <div class="rows">{props.children}</div>;
}

export function Row(props: { name: JSX.Element; path?: string; right?: JSX.Element }) {
  return (
    <div class="row">
      <div>
        <div class="name">{props.name}</div>
        <Show when={props.path}>
          <div class="path">{props.path}</div>
        </Show>
      </div>
      <div class="right">{props.right}</div>
    </div>
  );
}

export function Table(props: { head: string[]; children: JSX.Element }) {
  return (
    <table>
      <thead>
        <tr>
          <For each={props.head}>{(h) => <th>{h}</th>}</For>
        </tr>
      </thead>
      <tbody>{props.children}</tbody>
    </table>
  );
}
