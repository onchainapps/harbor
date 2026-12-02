# Agent brief — paste this to the agent working on the project

Not a handover. The agent does not own harbor, does not edit harbor, and does not need to read its research.
It invokes one CLI and obeys one rule.

---

```
You have a verification gate available. Use it on every change.

  harbor gate <recipe>            # run it. exit 0 = pass, 1 = fail, 2 = usage
  harbor gate <recipe> --pr       # the same verdict, formatted for a PR body
  harbor doctor --repo <path>     # is this repo armed? exit 1 = do not proceed

Rules:
1. Run the gate BEFORE you change anything, and paste the verdict. That is the baseline.
2. Make the change. Run the gate again.
3. If the gate fails, fix the code. Never the test, never the recipe, never the gate.
4. Open a PR. Never merge, never push to main, never deploy.
5. If the gate takes more than 60 seconds, say so — the recipe needs splitting, and that is a
   human decision, not yours.
```

---

## If the project has no recipe yet

A human writes the recipe, not the agent — a recipe defines what "done" means, and the agent must not define
its own acceptance.

```bash
harbor init --repo /path/to/project --name project-slug    # detects stack, writes the recipe
harbor gate project-slug                                    # measure the baseline
```

## What the agent may and may not touch

| May | May not |
|---|---|
| run `harbor gate`, `harbor doctor` | edit `workflow/recipes/*.json` |
| read `AGENTS.md` if it wants the full contract | edit `AGENTS.md`, `POINTERS.md` |
| open a PR with the verdict in the body | merge, force-push, publish, deploy |
| report "the gate is too slow" | split the recipe itself |

## The two failure modes this prevents

1. **Claims without evidence.** "Tests pass" is not a verdict; `harbor gate x --pr` is, because it carries the
   command, the timing, and a content-addressed digest.
2. **Weakening the test.** If the recipe declares `protect` paths, touching them fails the gate before a single
   command runs — so an agent cannot make a red gate go green by editing the thing that grades it.
