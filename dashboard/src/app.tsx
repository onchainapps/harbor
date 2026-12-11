import { createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { ago, kind, Metric, ms, Pill, Row, Rows, Spark, Table, type Project, type State, type Verdict } from "./components";

const TABS = ["Overview", "Runs", "Queue", "Goal", "Reviews", "Salvage", "Skills", "Memory"] as const;
type Tab = (typeof TABS)[number];

export function App() {
  const initial = () => {
    const h = location.hash.slice(1);
    return (TABS as readonly string[]).includes(h) ? (h as Tab) : "Overview";
  };
  const [tab, setTab] = createSignal<Tab>(initial());
  const [tick, setTick] = createSignal(0);
  const [detail, setDetail] = createSignal<Verdict | null>(null);
  const [filter, setFilter] = createSignal<"all" | "pass" | "fail">("all");

  // The tab lives in the URL hash so a view can be linked, reloaded and screenshotted.
  const go = (t: Tab) => {
    setTab(t);
    if (window.location.hash.slice(1) !== t) window.history.replaceState(null, "", `#${t}`);
  };
  const onHash = () => setTab(initial());
  window.addEventListener("hashchange", onHash);
  onCleanup(() => window.removeEventListener("hashchange", onHash));

  // Project list is discovered by the server from recipes + the ledger; the selector picks one.
  const [projects] = createResource(async () => {
    const r = await fetch("/api/projects", { cache: "no-store" });
    return (await r.json()) as { harbor: string; projects: Project[] };
  });
  const [project, setProject] = createSignal<string>(new URLSearchParams(window.location.search).get("p") ?? "");

  const [state] = createResource(
    () => `${tick()}|${project()}`,
    async (): Promise<State> => {
      const p = project();
      const r = await fetch(`/api/state${p ? `?p=${encodeURIComponent(p)}` : ""}`, { cache: "no-store" });
      if (!r.ok) throw new Error(`api ${r.status}`);
      return (await r.json()) as State;
    },
  );

  // First load: default to the first discovered project (harbor itself).
  const current = () => project() || projects()?.projects[0]?.id || "";
  const pick = (id: string) => {
    setProject(id);
    window.history.replaceState(null, "", `?p=${encodeURIComponent(id)}#${tab()}`);
    setTick((n) => n + 1);
  };

  const timer = setInterval(() => setTick((n) => n + 1), 5000);
  onCleanup(() => clearInterval(timer));

  const runs = () => state()?.runs ?? [];
  const history = () => state()?.history ?? [];
  const passRate = () => {
    const h = history();
    if (!h.length) return "—";
    return `${Math.round((h.filter((v) => v.verdict === "pass").length / h.length) * 100)}%`;
  };
  const runs24h = () =>
    runs().filter((r) => Date.now() - Date.parse(r.ts) < 86_400_000).length;
  const reviewRate = () => {
    const rv = state()?.reviews;
    if (!rv || !rv.total) return "—";
    const judged = rv.merge + rv.reject;
    return judged ? `${Math.round((rv.merge / judged) * 100)}%` : "—";
  };
  const visibleRuns = () =>
    runs().filter((r) => filter() === "all" || (filter() === "pass" ? r.verdict === "pass" : r.verdict !== "pass"));

  async function openEvidence(digest: string) {
    const r = await fetch(`/api/evidence/${digest}`);
    if (r.ok) setDetail((await r.json()) as Verdict);
  }

  return (
    <div class="shell">
      <aside class="side">
        <div class="brand">
          <div class="brand-mark">h</div>
          <div>
            <div class="brand-name">harbor</div>
            <div class="brand-sub">gate · runs · queue</div>
          </div>
        </div>

        <div>
          <div class="metric-label" style={{ "margin-bottom": "6px", "padding-left": "2px" }}>Project</div>
          <select
            class="project-select"
            value={current()}
            onChange={(e) => pick(e.currentTarget.value)}
          >
            <For each={projects()?.projects ?? []}>
              {(p) => (
                <option value={p.id} selected={p.id === current()}>
                  {p.name}
                  {p.exists ? "" : " (missing)"}
                </option>
              )}
            </For>
          </select>
        </div>

        <nav class="nav">
          <For each={TABS}>
            {(t) => (
              <button aria-current={tab() === t ? "page" : undefined} onClick={() => go(t)}>
                <span>{t}</span>
                <Show when={t === "Queue" && (state()?.queue.length ?? 0) > 0}>
                  <span class="count">{state()!.queue.length}</span>
                </Show>
                <Show when={t === "Runs" && runs().length > 0}>
                  <span class="count">{runs().length}</span>
                </Show>
              </button>
            )}
          </For>
        </nav>

        <div class="side-foot">
          <div>
            <b>v{state()?.meta.harborVersion ?? "?"}</b> · {state()?.project.name ?? ""}
          </div>
          <div>{state()?.meta.head ?? "?"} · {state()?.meta.branch ?? ""}</div>
          <div title={state()?.project.path ?? ""}>
            {state()?.project.path ? state()!.project.path.split("/").slice(-2).join("/") : ""}
          </div>
          <div>{state()?.meta.dirty ? "working tree dirty" : state()?.meta.hasGit ? "clean" : "no git"}</div>
        </div>
      </aside>

      <main class="main">
        <div class="topbar">
          <h1>{tab()}</h1>
          <Show when={state()?.project}>
            <span class="pill info mono" title={state()!.project.path}>
              {state()!.project.name}
            </span>
          </Show>
          <Show when={state()?.gate}>
            <Pill status={state()!.gate!.verdict} mono>
              {state()!.gate!.verdict.toUpperCase()} · {state()!.gate!.digest}
            </Pill>
          </Show>
          <span class="sub">{state() ? `updated ${ago(state()!.meta.now)}` : "connecting…"}</span>
          <div class="spacer" />
          <button class="btn" onClick={() => setTick((n) => n + 1)}>
            Refresh
          </button>
        </div>

        <Show when={state() && !state()!.project.exists}>
          <div
            class="card"
            style={{ "border-color": "rgba(245, 158, 11, 0.35)", "margin-bottom": "14px", padding: "12px 16px" }}
          >
            <span class="pill warn" style={{ "margin-right": "8px" }}>
              repo missing
            </span>
            <span class="metric-sub">{state()!.project.path} is not on disk — showing ledger history only.</span>
          </div>
        </Show>

        <Show when={state()} fallback={<div class="loading">reading .harbor/…</div>}>
          <Switch>
            <Match when={tab() === "Overview"}>{overview()}</Match>
            <Match when={tab() === "Runs"}>{runsView()}</Match>
            <Match when={tab() === "Queue"}>{queueView()}</Match>
            <Match when={tab() === "Goal"}>{goalView()}</Match>
            <Match when={tab() === "Reviews"}>{reviewsView()}</Match>
            <Match when={tab() === "Salvage"}>{salvageView()}</Match>
            <Match when={tab() === "Skills"}>{skillsView()}</Match>
            <Match when={tab() === "Memory"}>{memoryView()}</Match>
          </Switch>
        </Show>
      </main>

      <Show when={detail()}>
        {(v) => (
          <div class="drawer-backdrop" onClick={() => setDetail(null)}>
            <div class="drawer" onClick={(e) => e.stopPropagation()}>
              <button class="btn close" onClick={() => setDetail(null)}>
                close
              </button>
              <h3>{v().recipe}</h3>
              <div class="sub mono" style={{ color: "var(--dim)" }}>
                {v().verdict.toUpperCase()} · {v().status} · {ms(v().ms)} · {v().digest} · {ago(v().startedAt)}
              </div>
              <div style={{ "margin-top": "14px" }} class="checks">
                <For each={v().steps}>
                  {(s) => (
                    <div class="check">
                      <Pill status={s.status} mono>
                        {s.status}
                      </Pill>
                      <span class="cmd">{s.cmd}</span>
                      <span style={{ color: "var(--dim)" }}>{ms(s.ms)}</span>
                    </div>
                  )}
                </For>
              </div>
              <Show when={v().failedOn}>
                <h2 style={{ "margin-top": "18px" }}>Failing output — {v().failedOn}</h2>
                <pre class="tail">
                  {(v().steps.find((s) => s.id === v().failedOn)?.tail ?? []).join("\n") || "(no output)"}
                </pre>
              </Show>
              <Show when={(v().openQuestions?.length ?? 0) > 0}>
                <h2 style={{ "margin-top": "18px" }}>Open questions</h2>
                <ul class="qa">
                  <For each={v().openQuestions}>{(q) => <li>{q}</li>}</For>
                </ul>
              </Show>
            </div>
          </div>
        )}
      </Show>
    </div>
  );

  /* ------------------------------------------------------------- views */

  function overview() {
    const gate = () => state()!.gate;
    const hist = () => history().slice().reverse();
    return (
      <>
        <div class="grid metrics">
          <Metric
            label="Gate"
            value={gate() ? gate()!.verdict.toUpperCase() : "none"}
            sub={gate() ? `${gate()!.status} · ${ms(gate()!.ms)} · ${gate()!.digest}` : "no evidence yet"}
            tone={gate() ? (gate()!.verdict === "pass" ? "green" : "red") : "dim"}
            values={hist().map((v) => (v.verdict === "pass" ? 1 : 0))}
          />
          <Metric
            label="Pass rate"
            value={passRate()}
            sub={`last ${history().length} verdicts`}
            values={hist().map((v) => v.ms)}
          />
          <Metric label="Runs (24h)" value={String(runs24h())} sub={`${runs().length} in ledger`} values={runs().slice(0, 12).map((r) => r.ms)} />
          <Metric
            label="Review merge rate"
            value={reviewRate()}
            sub={`${state()!.reviews.merge} merge · ${state()!.reviews.reject} reject`}
            values={state()!.reviews.latest.slice().reverse().map((r) => (r.verdict === "merge" ? 1 : 0))}
          />
        </div>

        <Show when={state()!.metrics.length}>
          <div class="card" style={{ "margin-top": "14px" }}>
            <h2>
              Measured <span class="meta">capture · last {history().length} verdicts</span>
            </h2>
            <Rows>
              <For each={state()!.metrics}>
                {(m) => {
                  const last = m.points[m.points.length - 1];
                  const first = m.points[0];
                  const delta =
                    last && first && first.value !== 0 ? ((last.value - first.value) / Math.abs(first.value)) * 100 : 0;
                  return (
                    <Row
                      name={m.key}
                      path={`${m.points.length} point${m.points.length === 1 ? "" : "s"}`}
                      right={
                        <>
                          <span class="mono" style={{ color: "var(--fg)" }}>
                            {last?.value ?? "—"}
                          </span>
                          <span class="mono" style={{ color: delta >= 0 ? "var(--green)" : "var(--red)" }}>
                            {delta >= 0 ? "+" : ""}
                            {delta.toFixed(1)}%
                          </span>
                          <span style={{ color: "var(--blue)" }}>
                            <Spark values={m.points.map((x) => x.value)} />
                          </span>
                        </>
                      }
                    />
                  );
                }}
              </For>
            </Rows>
          </div>
        </Show>

        <div class="grid two" style={{ "margin-top": "14px" }}>
          <div class="card">
            <h2>
              Gate steps <span class="meta">{gate()?.recipe ?? ""}</span>
            </h2>
            <Show when={gate()} fallback={<div class="empty">No verdict yet — run `harbor gate`.</div>}>
              <div class="checks">
                <For each={gate()!.steps}>
                  {(s) => (
                    <div class="check clickable" onClick={() => openEvidence(gate()!.digest)}>
                      <Pill status={s.status} mono>
                        {s.status}
                      </Pill>
                      <span class="cmd">{s.cmd}</span>
                      <span style={{ color: "var(--dim)" }}>{ms(s.ms)}</span>
                    </div>
                  )}
                </For>
              </div>
            </Show>
            <Show when={(gate()?.openQuestions?.length ?? 0) > 0}>
              <h2 style={{ "margin-top": "16px" }}>Open questions</h2>
              <ul class="qa">
                <For each={gate()!.openQuestions}>{(q) => <li>{q}</li>}</For>
              </ul>
            </Show>
          </div>

          <div class="card">
            <h2>Recent activity</h2>
            <div class="feed">
              <For each={runs().slice(0, 7)}>
                {(r) => (
                  <div class="feed-item">
                    <div class={`feed-dot ${kind(r.verdict) === "ok" ? "" : kind(r.verdict) === "bad" ? "bad" : "info"}`} />
                    <div>
                      <div class="feed-text">
                        <b>{r.slice}</b> · {r.verdict} <span style={{ color: "var(--dim)" }}>({r.status})</span>
                      </div>
                      <div class="feed-time">
                        {r.recipe} · {ms(r.ms)} · {ago(r.ts)}
                      </div>
                    </div>
                  </div>
                )}
              </For>
              <Show when={runs().length === 0}>
                <div class="empty">runs.jsonl is empty.</div>
              </Show>
            </div>
          </div>
        </div>

        <div class="grid two" style={{ "margin-top": "14px" }}>
          <div class="card">
            <h2>
              Queue <span class="meta">{state()!.queue.length} slice(s)</span>
            </h2>
            {queueTable(state()!.queue.slice(0, 6))}
          </div>
          <div class="card">
            <h2>Standing goal</h2>
            <Show when={state()!.goal} fallback={<div class="empty">No GOAL.md — set one with `harbor goal set FILE`.</div>}>
              <div style={{ "font-weight": 600, "margin-bottom": "6px" }}>{state()!.goal!.title}</div>
              <div class="metric-sub" style={{ "margin-bottom": "10px" }}>
                {state()!.goal!.status} · {state()!.goal!.checks.length} check(s) · {state()!.goal!.runs} run(s)
                {state()!.goal!.hermesTask ? ` · kanban ${state()!.goal!.hermesTask}` : ""}
              </div>
              <For each={state()!.goal!.checks.slice(0, 3)}>
                {(c) => (
                  <div class="check" style={{ "margin-bottom": "6px" }}>
                    <span class="cmd">{c}</span>
                  </div>
                )}
              </For>
            </Show>
          </div>
        </div>
      </>
    );
  }

  function runsView() {
    return (
      <div class="card">
        <h2>
          Ledger <span class="meta">runs.jsonl</span>
        </h2>
        <div class="tabs">
          <For each={["all", "pass", "fail"] as const}>
            {(f) => (
              <button aria-pressed={filter() === f} onClick={() => setFilter(f)}>
                {f}
              </button>
            )}
          </For>
        </div>
        <Table head={["When", "Slice", "Recipe", "Verdict", "Status", "Duration", "Digest"]}>
          <For each={visibleRuns()}>
            {(r) => (
              <tr class="clickable" onClick={() => r.verdict === "pass" && openEvidence(r.digest)}>
                <td class="mono" style={{ color: "var(--dim)" }}>
                  {ago(r.ts)}
                </td>
                <td>{r.slice}</td>
                <td class="mono" style={{ color: "var(--muted)" }}>
                  {r.recipe}
                </td>
                <td>
                  <Pill status={r.verdict} mono>
                    {r.verdict}
                  </Pill>
                </td>
                <td class="mono" style={{ color: "var(--muted)" }}>
                  {r.status}
                </td>
                <td class="mono">{ms(r.ms)}</td>
                <td class="mono" style={{ color: "var(--dim)" }}>
                  {r.digest}
                </td>
              </tr>
            )}
          </For>
        </Table>
        <Show when={visibleRuns().length === 0}>
          <div class="empty">No runs match.</div>
        </Show>
      </div>
    );
  }

  function queueView() {
    return (
      <div class="card">
        <h2>
          Queue <span class="meta">tasks/</span>
        </h2>
        {queueTable(state()!.queue)}
        <Show when={state()!.queue.length === 0}>
          <div class="empty">Empty queue — the loop has nothing to eat.</div>
        </Show>
      </div>
    );
  }

  function queueTable(rows: State["queue"]) {
    return (
      <Table head={["Slice", "Status", "Size"]}>
        <For each={rows}>
          {(q) => (
            <tr>
              <td>
                <div>{q.title}</div>
                <div class="sub mono">{q.file}</div>
              </td>
              <td>
                <Pill status={q.status} mono>
                  {q.status}
                </Pill>
              </td>
              <td class="mono">{q.size}</td>
            </tr>
          )}
        </For>
      </Table>
    );
  }

  function goalView() {
    const g = () => state()!.goal;
    return (
      <Show when={g()} fallback={<div class="card"><div class="empty">No GOAL.md in this repo.</div></div>}>
        <div class="grid two">
          <div class="card">
            <h2>
              Goal <span class="meta">{g()!.status}</span>
            </h2>
            <h3 style={{ margin: "0 0 8px", "font-size": "17px" }}>{g()!.title}</h3>
            <Show when={g()!.doneWhen}>
              <div class="metric-sub" style={{ "margin-bottom": "12px" }}>
                done when: {g()!.doneWhen}
              </div>
            </Show>
            <div class="checks">
              <For each={g()!.checks}>
                {(c) => (
                  <div class="check">
                    <span class="cmd">{c}</span>
                  </div>
                )}
              </For>
            </div>
            <Show when={g()!.checks.length === 0}>
              <div class="empty">No `CHECK:` lines — `harbor pursue` will refuse this goal.</div>
            </Show>
          </div>
          <div class="card">
            <h2>State</h2>
            <Rows>
              <Row name="Status" right={<Pill status={g()!.status} mono>{g()!.status}</Pill>} />
              <Row name="Runs carried" right={<span>{g()!.runs}</span>} />
              <Row name="Checks" right={<span>{g()!.checks.length}</span>} />
              <Show when={g()!.hermesTask}>
                <Row name="Hermes kanban" path={g()!.hermesBoard} right={<span>{g()!.hermesTask}</span>} />
              </Show>
              <Show when={g()!.evidence}>
                <Row name="Evidence" right={<span>{g()!.evidence}</span>} />
              </Show>
            </Rows>
          </div>
        </div>
      </Show>
    );
  }

  function reviewsView() {
    const rv = () => state()!.reviews;
    return (
      <div class="grid two">
        <div class="card">
          <h2>
            Reviews <span class="meta">{rv().total} record(s)</span>
          </h2>
          <Table head={["Verdict", "Branch", "Diff", "Duration", "Why"]}>
            <For each={rv().latest}>
              {(r) => (
                <tr>
                  <td>
                    <Pill status={r.verdict} mono>
                      {r.verdict}
                    </Pill>
                  </td>
                  <td class="mono">{r.head}</td>
                  <td class="mono">{r.diffBytes}b{r.truncated ? " (cut)" : ""}</td>
                  <td class="mono">{ms(r.ms)}</td>
                  <td class="sub">{r.reasons[0] ?? ""}</td>
                </tr>
              )}
            </For>
          </Table>
          <Show when={rv().latest.length === 0}>
            <div class="empty">No reviews yet — they run by default on code diffs.</div>
          </Show>
        </div>
        <div class="card">
          <h2>Split</h2>
          <Rows>
            <Row name="Merge" right={<span style={{ color: "var(--green)" }}>{rv().merge}</span>} />
            <Row name="Reject" right={<span style={{ color: "var(--red)" }}>{rv().reject}</span>} />
            <Row name="Unparseable" right={<span style={{ color: "var(--amber)" }}>{rv().unparseable}</span>} />
          </Rows>
        </div>
      </div>
    );
  }

  function salvageView() {
    const s = () => state()!.salvage;
    const total = () => s().dirty.length + s().wip.length + s().patches.length;
    return (
      <Show
        when={total() > 0}
        fallback={
          <div class="card">
            <h2>Salvage</h2>
            <div class="empty">
              Nothing at risk: no dirty worktree, no <span class="mono">wip/*</span> branch, no exported patch for this
              project. <span class="mono">harbor salvage --repo &lt;tree&gt;</span> is what puts things here.
            </div>
          </div>
        }
      >
        <div class="grid two">
          <div class="card">
            <h2>
              Dirty worktrees <span class="meta">{s().dirty.length}</span>
            </h2>
            <Show when={s().dirty.length} fallback={<div class="empty">No dirty tree in this checkout.</div>}>
              <Table head={["Worktree", "Files"]}>
                <For each={s().dirty}>
                  {(d) => (
                    <tr>
                      <td class="mono" title={d.path}>
                        {d.path.split("/").slice(-2).join("/")}
                      </td>
                      <td>
                        <Pill status="warn" mono>
                          {d.files} dirty
                        </Pill>
                      </td>
                    </tr>
                  )}
                </For>
              </Table>
            </Show>
          </div>
          <div class="card">
            <h2>
              Rescue branches <span class="meta">{s().wip.length}</span>
            </h2>
            <Show when={s().wip.length} fallback={<div class="empty">No wip/* branches.</div>}>
              <Table head={["Branch", "Committed"]}>
                <For each={s().wip}>
                  {(w) => (
                    <tr>
                      <td class="mono">{w.branch}</td>
                      <td class="mono" style={{ color: "var(--dim)" }}>
                        {w.when ? new Date(w.when).toISOString().slice(0, 16).replace("T", " ") : ""}
                      </td>
                    </tr>
                  )}
                </For>
              </Table>
            </Show>
          </div>
        </div>
        <div class="card" style={{ "margin-top": "14px" }}>
          <h2>
            Exported patches <span class="meta">{s().patches.length} · .harbor/salvage/</span>
          </h2>
          <Show when={s().patches.length} fallback={<div class="empty">No patches exported yet.</div>}>
            <Table head={["Patch", "Size"]}>
              <For each={s().patches}>
                {(p) => (
                  <tr>
                    <td class="mono">{p.file}</td>
                    <td class="mono">{p.bytes} B</td>
                  </tr>
                )}
              </For>
            </Table>
          </Show>
        </div>
      </Show>
    );
  }


  function skillsView() {
    const s = () => state()!.skills;
    return (
      <>
        <div class="grid two">
          <div class="card">
            <h2>
              Shipped by harbor <span class="meta">{s().local.length} skill(s)</span>
            </h2>
            <Rows>
              <For each={s().local}>
                {(k) => (
                  <Row
                    name={k.name}
                    path={k.description}
                    right={<Pill status="info" mono>{k.category}</Pill>}
                  />
                )}
              </For>
            </Rows>
            <Show when={s().local.length === 0}>
              <div class="empty">No skills under `skills/`.</div>
            </Show>
          </div>

          <div class="card">
            <h2>
              Installed <span class="meta">{s().installed.profiles} profile(s) with a skills dir</span>
            </h2>
            <Rows>
              <Row name="harbor · devops" right={<span class="mono">{s().installed.harbor}/{s().installed.profiles}</span>} />
              <Row name="code-audit · security" right={<span class="mono">{s().installed.codeAudit}/{s().installed.profiles}</span>} />
            </Rows>
            <div class="metric-sub" style={{ "margin-top": "10px" }}>
              `harbor skill install --profile &lt;name&gt; --all` copies every shipped skill.
            </div>
          </div>
        </div>

        <div class="card" style={{ "margin-top": "14px" }}>
          <h2>
            Vendored libraries <span class="meta">{state()!.project.name} · .harbor/skills.json</span>
          </h2>
          <Show
            when={s().libraries.length}
            fallback={
              <div class="empty">
                No library declared for this project. `harbor skills add &lt;git-url&gt;` vendors a skills repo
                (e.g. a private team library), pins the commit in <span class="mono">.harbor/skills.lock.json</span>, and
                <span class="mono"> sync --check</span> fails the gate when a vendored copy is edited.
              </div>
            }
          >
            <Table head={["Library", "Ref", "Pinned", "Skills", ""]}>
              <For each={s().libraries}>
                {(l) => (
                  <tr>
                    <td>
                      <div>{l.name}</div>
                      <div class="sub mono">{l.url}</div>
                    </td>
                    <td class="mono">{l.ref}</td>
                    <td class="mono">{l.commit ? l.commit.slice(0, 8) : "not synced"}</td>
                    <td class="mono">{l.skills.length ? l.skills.map((x) => x.name).join(", ") : "—"}</td>
                    <td>
                      <Pill status={l.commit ? "ok" : "warn"} mono>
                        {l.commit ? "pinned" : "sync"}
                      </Pill>
                    </td>
                  </tr>
                )}
              </For>
            </Table>
          </Show>
        </div>
      </>
    );
  }

  function memoryView() {
    const m = () => state()!.memory;
    return (
      <div class="grid two">
        <div class="card">
          <h2>
            MEMORY.md <span class="meta">append-only</span>
          </h2>
          <Rows>
            <Row name="Decisions" right={<span>{m().decisions}</span>} />
            <Row name="Dead ends" right={<span>{m().deadEnds}</span>} />
            <Row name="Gotchas" right={<span>{m().gotchas}</span>} />
          </Rows>
        </div>
        <div class="card">
          <h2>Open questions</h2>
          <ul class="qa">
            <For each={m().openQuestions}>{(q) => <li>{q}</li>}</For>
          </ul>
          <Show when={m().openQuestions.length === 0}>
            <div class="empty">Nothing open.</div>
          </Show>
        </div>
      </div>
    );
  }
}

/* keep the table generic rows typed via State["runs"] */
