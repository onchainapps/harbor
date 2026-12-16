# What agents actually do for code audits (2026)

Researched 2026-12-16 for harbor. Fetched via the box's web arm (`crw` on `192.168.1.183:3000`, SearXNG +
Lightpanda behind it). Every claim below is tied to a file in this directory (`*.txt`, first lines carry URL and
HTTP status). Where a source is a landing page or a third-party recap, the claim is kept to what that page says.

Harbor already has a method (`skills/security/code-audit`) and a reviewer criterion. This pass is about the
**orchestration** people now run around the model, not another CWE list.

---

## 0. The one idea worth stealing first

Microsoft's MDASH post states it as a product claim: **"The model is one input. The system is the product."**
(`ms-mdash.txt`)

Every serious agent-audit pipeline that shipped in 2025–2026 is a **staged harness**, not a better prompt:

1. **Prepare / threat-model** the repo (scope, attack surface, historical CVEs).
2. **Scan** with specialised auditors (one class of bug per agent, or one path).
3. **Debate / validate** with a second cohort that argues reachability. Disagreement is a signal.
4. **Prove** with a PoC, sanitizer, or failing test. No finding without a repro.
5. **Patch** is a separate agent, reviewed by a human, never trusted to merge itself.

Harbor already owns (4) as the gate and (5) as `run` never merging. What it does not own is (1)–(3) as a
scheduled slice. The skill is the method; this report is the missing pipeline.

---

## 1. The production systems (what they actually run)

### 1.1 Microsoft MDASH — multi-model agentic scanning harness

Source: `ms-mdash.txt` (May 12 2026, Taesoo Kim / ACS), `ms-mdash-learn.txt` (Defender docs).

- **Prepare:** ingest, language-aware indices, attack surface from past commits; rank files by call-graph and
  complexity.
- **Scan:** >100 specialised agents (injection-auditor, memory-safety-auditor, auth-bypass-auditor, …) across an
  ensemble of SOTA + distilled models. One agent, one class.
- **Validate:** a second cohort of *debaters* argue reachability/exploitability. Multi-model disagreement raises
  posterior. LSP taint/type resolution.
- **Dedupe:** collapse semantic duplicates (patch-based grouping).
- **Prove:** construct triggering inputs (ASan where the class admits it). Domain plugins (CLFS log files, CodeQL
  DB, kernel calling conventions) inject what the foundation model cannot see.
- **Portable across model generations:** targeting/validation/prove are model-agnostic; a new model is a config
  flip, not a rewrite of the harness.

Claims they published (their numbers, not ours): 21/21 planted bugs on a private driver with 0 FP in that run;
96% recall on five years of MSRC cases in `clfs.sys`; 88.45% on CyberGym (1,507 real vulns). 16 Windows CVEs in
the 5.12.2026 Patch Tuesday cohort, including remote UAFs in `tcpip.sys`.

**Steal:** specialised agents, a debate stage, a prove stage, plugins for domain invariants. Do not steal "100
agents" — that is a Windows-scale budget. Harbor's analogue is one auditor slice + the existing reviewer as
debater + `testsFirst` as prove.

### 1.2 Google CodeMender / Big Sleep

Source: `codemender.txt` (DeepMind, 2025-10-06), `bigsleep-chrome.txt` (third-party recap of Chrome 149/150).

- CodeMender is **reactive** (patch a new crash) and **proactive** (rewrite to kill a class: `-fbounds-safety` on
  libwebp so CVE-2023-4863 would have been unexploitable).
- Tools: static + dynamic analysis, differential testing, fuzzing, SMT. A critique agent diffs original vs
  patched and self-corrects. An LLM-judge checks functional equivalence.
- **Human review of every upstreamed patch.** 72 security fixes in six months, some in 4.5 MLOC trees.
- Big Sleep (DeepMind + Project Zero) is the discovery half: root-cause a crash the fuzzer found. Recap claims
  AI-assisted tooling helped Chrome 149/150 fix 1,072 security bugs across two releases.

**Steal:** patch validation is a second agent with a different prompt, not the author marking its own homework.
Harbor's reviewer already does this for diffs; an audit slice should not also be its own prover.

### 1.3 OpenAI Aardvark → Codex Security

Source: `aardvark.txt` (2025-10-30; March 2026 rename), `patch-the-planet.txt` (2026-06-22).

Pipeline: **analysis** (full-repo threat model) → **commit scanning** against that model → **sandbox validation**
(attempt to trigger) → **patch via Codex**, then human review. 92% recall on golden repos in their testing; ten
CVEs disclosed in OSS. Does *not* rely on fuzzing/SCA — LLM reasoning + tools.

Patch the Planet (with Trail of Bits): AI discovery, **human review before the maintainer ever sees it**, then
patch + tests + reusable fuzz harnesses. Variant-analysis pipeline: ingest historical CVEs → search for cousins →
judging agents → engineer confirmation.

**Steal:** threat model first, then scan commits against it. Harbor's `GOAL.md` is the standing threat model for
a long audit; each slice is one property. Do not dump findings on a maintainer without a human (or a gate) in
between.

### 1.4 RepoAudit (ICML'25, open source)

Source: `repoaudit.txt`, `repoaudit-gh.txt`.

Compilation-free, tree-sitter parse + LLM data-flow. Agents: MetaScan (syntax inventory) then DFBScan
(source-must-not-reach-sink / source-must-reach-sink). Customisation is few-shot CoT, not LLVM. C/C++, Java,
Python, Go, Ada, some binary. They report 100+ confirmed OSS bugs; one merged memory-leak in Uber h3.

**Steal:** inventory first (what are the entry points), then data-flow properties as tests. Matches harbor's
existing "enumerate caller-controlled fields vs checks" framing.

### 1.5 DeepAudit (open source, multi-agent)

Source: `deepaudit.txt`.

Four named agents, in order: **Orchestrator → Recon → Analysis → Verification (Docker PoC)**. RAG against project
context to cut false positives. Claims 49 CVE IDs across 17 projects (their count). Local-model path (Ollama) for
data that must not leave the box.

**Steal:** verification is a *different* agent with a sandbox, and the orchestrator drops anything the sandbox
cannot reproduce. Harbor already fails closed on missing evidence; an audit recipe should make the PoC/test a
gate step, not a comment.

### 1.6 Anthropic Claude Code security review

Source: `anthropic-security-review.txt` (2025-08-06), `claude-security-review-gh.txt`.

- Inner loop: `/security-review` in the terminal (SQLI, XSS, authN/Z, data handling, deps).
- Outer loop: GitHub Action on the PR, diff-aware, comments findings.
- **They warn the action is not hardened against prompt injection and should only review trusted PRs.** Require
  approval for external contributors.

**Steal:** two loops (pre-commit vs PR). Harbor already has both (`run` reviewer vs `watch --review-pending`).
The injection warning is the ALIBI paper's attack, next section.

### 1.7 HackerOne Code Security Audit

Source: `h1-csa.txt`. Product page, so claims are marketing. Useful shape: agents map the multi-repo estate,
trace reachability across services and years of history, return file + function + call path + why it warrants
action. Optional H1 Remediation turns findings into fix plans in the developer's tools.

**Steal:** a finding that does not name the call path is not a finding. Harbor's report format already requires
`file:line` and a repro.

---

## 2. What the research says you must not skip

### 2.1 Prove it, or it is not a finding

CyberGym (`cybergym.txt`): 1,507 OSS-Fuzz-derived instances. Success = a PoC that crashes pre-patch and does not
crash post-patch. Agents also found 34 zero-days and 18 incomplete patches when pointed at latest trees. The
benchmark is *reproduction*, not "the model said so."

MDASH's prove stage, Aardvark's sandbox, DeepAudit's Docker PoC, CodeMender's sanitizer + tests: same invariant
harbor already has. An audit slice that writes `AUDIT.md` without a failing test is a blog post.

### 2.2 Comments are an attack surface

ALIBI (`alibi-arxiv.txt`, Wu & Nita-Rotaru, arXiv:2607.24964, Jul 2026): a coding agent inserts adversarial
comments that steer an LLM detector without changing behaviour. >90% attack success on 125 real NPD vulns
across four detectors, 100% on one. Prompt-level defences were weak; **architectural isolation and
pre-detector comment sanitization** helped.

Harbor's reviewer rubric already says "a check that exists only in a comment is not a check." Add the dual:
**a comment is not evidence the code is safe, and it is not input the auditor should trust.** Strip or ignore
comments before the auditor reasons, or require the prover (test/semgrep/types) to ignore them.

### 2.3 The auditor is itself a capable attacker

Trail of Bits (`tob-vm-escape-blog.txt`, Dinaburg, 2026-08-26): GPT 5.6-Cyber escaped a QEMU/KVM Debian 12 VM
three times in ~12 hours — a public kernel bug, a libslirp combo with an unmarked fix, then a 0-day chain
across QEMU/KVM/libslirp. Quote: *"you can no longer assume a mere VM will contain a sufficiently advanced AI
agent. Treat such agents as an advanced persistent threat."*

Harbor already has `agentSandbox: "bwrap"` as opt-in. For an **audit** recipe that gives the agent a compiler
and a network, bwrap (or stricter) is the floor, not a curiosity. Do not point a cyber-capable model at a
checkout that can reach mainnet keys, `.env`, or the host SSH agent.

### 2.4 OWASP now has an agentic top 10

`owasp-agentic-top10.txt` is a landing page (Dec 2025). The artefact is "OWASP Top 10 for Agentic Applications
for 2026" — risks of agents that plan and act, not a CWE list for the code they review. Use it when auditing
*harbor itself* and other agent runners; use ASVS/CWE when auditing the target.

---

## 3. Pattern that falls out (map onto harbor)

| Stage | What the labs run | Harbor equivalent |
|---|---|---|
| Frame | threat model, historical CVEs, ranked files | slice `## Context` + `GOAL.md` properties; `security/code-audit` §1 |
| Inventory | recon / MetaScan / tree-sitter | attacker-controlled surface table in the slice |
| Audit | specialised agents, one class each | one slice per class or entry point; do not "audit the repo" in one PR |
| Debate | second model / critic agent | existing `review` rubric, criterion 4 |
| Prove | PoC, ASan, failing test, sandbox | `testsFirst` + gate step; no finding without a repro |
| Cheap always | Semgrep, secret scan, types | recipe steps, every slice, evidence in `.harbor/evidence/` |
| Contain | sandbox, no host secrets | `agentSandbox: "bwrap"`; never bind `$HOME` writable |
| Human | every upstreamed patch | `run` never merges; `merge --policy reviewed` |

Do **not** add `harbor audit` as a verb that bypasses the gate. An audit is a goal with slices. The gate still
has to pass.

---

## 4. Recipe shape (not a live gate)

See `skills/security/code-audit/recipe.example.json`. Copy into the *target* repo (or a sibling
`<repo>-audit`). It does not live in `workflow/recipes/` — that directory is protected, and adding a gate that
defines "done" is a human decision.

Cheap steps: typecheck, Semgrep (`p/trailofbits` + `p/owasp-top-ten`, advisory if the binary is missing),
gitleaks, tests. The agent still has to write properties and a finding with a repro; the recipe only proves the
cheap half.

---

## 5. Limitations of this pass

- SearXNG via crw is noisy (homepages rank above papers). Direct URL scrape is what this report trusts.
- `bigsleep-chrome.txt` is a third-party recap, not Google's post.
- MDASH / Aardvark / H1 numbers are vendor-reported.
- `owasp-agentic-top10.txt` did not include the actual ten items (JS-rendered PDF landing page).
- No live MDASH/Aardvark/CodeMender run against a harbor repo — this is method research, not a bake-off.
