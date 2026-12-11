# harbor dashboard

Operator view of what the gate said, what the loop did, and what is queued. **Solid + Vite** for the UI, **Bun** for
the API and static host. One read-only API (`/api/state`), no mutations: a dashboard button that merges is how a
verification workflow stops being one.

## Run it

```bash
cd dashboard
bun install

# dev: Vite on 5173, API proxied to 8788
bun server.ts &        # terminal 1
bun run dev            # terminal 2

# prod: build once, Bun serves dist/ + /api
bun run build
bun server.ts          # http://localhost:8788
```

## What it reads

Everything comes from files harbor already writes — no database, no new state:

| panel | source |
|---|---|
| Gate + steps | newest `.harbor/evidence/*.json` for this repo (digest is the link) |
| Pass rate, history | the last 12 verdicts |
| Runs (24h), ledger | `runs.jsonl` |
| Queue | `tasks/*.md` (status/size parsed the same way `harbor intake` does) |
| Goal | `GOAL.md` + `.harbor/goal.state.json` (checks, status, kanban card) |
| Reviews | `.harbor/reviews/*.json` |
| Open questions | `MEMORY.md` `## Open questions` |
| **Measured** | `capture` numbers from `.harbor/evidence/*.json`, one series per key (`bench.toks`) |
| **Salvage** | dirty worktrees (`git worktree list`), `wip/*` branches, `.harbor/salvage/*.patch` |

## API

```bash
curl -s localhost:8788/api/state | jq '.gate.verdict, .runs[0].slice'
curl -s localhost:8788/api/evidence/<digest>   # one verdict, full step tails
curl -s localhost:8788/api/health
```

## Design

Layout follows the ReactBits dashboard patterns (service-health board with a detail view, metric cards with
sparklines, ops board with an activity feed), reimplemented in Solid with ~300 lines of CSS and no component library.
The palettes are the app's CSS variables, so a theme change is one file.
