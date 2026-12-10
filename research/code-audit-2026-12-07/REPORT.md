# Code audit, security review, and keeping code clean — a field guide

Researched 2026-12-07 for harbor. Every claim below is tied to a source fetched into this directory (`*.txt`,
first lines carry the URL and HTTP status). Where a source only gave a landing page, the claim is kept to what that
page actually says. Limitations are at the end.

---

## 0. The one idea worth stealing first

The Cardano vulnerability reference states the framing better than anything else found:
**"the validator trusted something the transaction author chose. Anything it does not explicitly check is an
attacker's free choice."** (`cardano-vulns.txt`)

That generalises to every audit: *enumerate what the attacker controls, then list what the code checks.* The gap is
the vulnerability list. Everything else in this document is a technique for finding that gap faster or proving it is
closed.

---

## Part A — How audits actually run

### A1. Scope, then invariants, then code

Trail of Bits' Testing Handbook is explicit that the tools are the easy part and the failure mode is untuned tools
producing noise (`appsec-guide.txt`). Their workflow is: understand the system, then instrument it — static analysis,
then dynamic analysis, then manual reading against what the instrumentation cannot see.

Practically, an audit that does not start by writing down *properties that must hold* degenerates into style review.
The Cardano reference is the clean example: every entry carries an **identifier**, a **property statement**, a **test
that demonstrates the failure**, and the **impact** (`cardano-vulns.txt`). That four-field shape is the report format
worth copying; it makes each finding falsifiable and reviewable.

### A2. Threat modelling before reading code

Microsoft's Threat Modeling Tool page describes the SDL position: identify and mitigate issues **early**, when they
are cheap, and answer concrete questions about what can go wrong where (`threat-modeling.txt`). The practical output
is a small set of trust boundaries and attacker capabilities — not a document nobody reads.

NIST's SSDF (SP 800-218, v1.1, Feb 2022) is the process frame: a small set of high-level practices that can be
integrated into any SDLC, with the stated goal of reducing vulnerabilities and **addressing root causes so they do not
recur** (`nist-ssdf.txt`). Read as engineering advice: fix classes, not instances; add the check that would have
caught it.

### A3. Verification standards as the requirements side

- **OWASP ASVS** — "a framework of security requirements for designing, developing and testing modern web
  applications and web services", currently 5.0 (`owasp-asvs.txt`). Use it as the checklist of *what must be true*;
  the audit is then verification, not vibes.
- **OWASP Top 10** — the awareness list; useful for prioritisation, not for coverage (`owasp-top10b.txt`).
- **OWASP WSTG** — the testing counterpart, organised by test category, v4.2 stable / 5.0 in development
  (`owasp-wstg.txt`).
- **CWE Top 25** — the most common and impactful weakness *classes* behind CVE records; the 2024 list is built from
  31,770 CVEs and is explicitly meant to drive "eliminate entire classes of defect (e.g. memory safety, injection)"
  (`cwe25.txt`). The ranked table itself is rendered client-side and did not survive text extraction — use the CWE
  site or API for the ordering; the *purpose* is what matters here.
- **OWASP Code Review Guide** — a Lab (not flagship) project, CC-BY-SA; still the canonical free text on reviewing
  code for security (`owasp-review.txt`).

### A4. The static half

- **Semgrep**: pattern-based rules over syntax, with a rules registry and — importantly — a "scan code as your AI
  agent writes it, before it's committed" product line (`semgrep.txt`). For harbor this is the cheapest gate step
  that is not a compiler: rules are diffable, reviewable text.
- **CodeQL**: "query code as though it were data… find all variants of a vulnerability, eradicating it forever"
  (`codeql.txt`). The variant-analysis idea is the security analogue of property tests: once you find one instance,
  you write the query that proves there are no others.
- **Trail of Bits' public rule and query packs** (`p/trailofbits` for Semgrep; `trailofbits/cpp-queries`,
  `trailofbits/go-queries` for CodeQL) — a curated baseline instead of writing rules from scratch
  (`appsec-guide.txt`).

Static analysis is not a substitute for types: strict typing, `noUncheckedIndexedAccess`-style flags and lint rules
catch a large class before any tool runs. (Harbor already relies on this: its gate is typecheck + tests.)

### A5. The dynamic half

- **Fuzzing**: OSS-Fuzz combines libFuzzer, AFL++, Honggfuzz and Centipede with sanitizers under a distributed
  runner; since 2016 it has found "over 10,000 vulnerabilities and 36,000 bugs across 1,000 projects"
  (`oss-fuzz.txt`). The transferable lesson is not "run OSS-Fuzz" — it is *coverage-guided random input is how you
  find the input you did not imagine*.
- **Property-based testing**: Hypothesis generates inputs from a described range, "including edge cases you might not
  have thought about" (`property-based.txt`). This is the cheapest way to turn an invariant into something that runs
  on every commit.
- **Mutation testing**: make small changes to the program, and measure the share of mutants the tests kill; the
  suite is then improved by adding tests that kill survivors (`mutation-testing.txt`). This is the honest measure of
  whether a green suite means anything — directly relevant to harbor's whole thesis.

### A6. The manual half — what to actually do with your eyes

Google's reviewer guidance is the best short list of *review dimensions*, in this order (`google-review.txt`):

1. **Design** — do the pieces fit; does this belong here at all.
2. **Functionality** — does it do what was intended, and is that good for users; edge cases, concurrency, reading
   for bugs.
3. **Complexity** — line, function, class; "too complex" means "cannot be understood quickly" or "easy to misuse";
   over-engineering is called out specifically.
4. **Tests** — present, correct, sensible, and would they fail if the code broke.
5. **Naming**, **Comments**, **Style**, **Consistency**, **Documentation**, and **Every line** — the last one is the
   discipline: if you did not read a line, say which part you skipped.

For a security review, add the Cardano framing on top: for each entry point, write down what the caller controls
(datum, redeemer, inputs, time range, signatures, other tokens) and what the code actually checks. The documented
Cardano failure classes are a ready-made list of "things people forget to check":

- **Double satisfaction** — several UTxOs in one transaction, each validator sees the same outputs.
- **Missing UTxO authentication** — anyone can create UTxOs at a script address.
- **Time handling** — validators see intervals, not timestamps.
- **Token security** — native tokens, validation tokens, dust, execution limits.
- **Resource exhaustion** — unbounded value / datum / inputs, cheap spam, UTxO contention.
- **Unchecked inputs** — arbitrary datum, other redeemer, other token name, missed input, signature domain
  separation.
- **Staking and certificates** — a validator that governs only the payment credential leaves the staking half open;
  unguarded staking-script certificate paths.
- **Evaluation and grinding** — short-circuit evaluation skipping a required check; author-influenced hashes being
  grindable.

(`cardano-vulns.txt`, with stable identifiers and a test per entry; MLabs' guide is the longer companion,
`mlabs-vulns.txt`.)

---

## Part B — Keeping code clean (and why it is a security technique)

Clean code is not aesthetics here. Complexity is where bugs hide, and reviewability is what makes an audit possible
at all.

### B1. Refactor in named, small steps

Fowler's catalog is the vocabulary: named refactorings, grouped by *encapsulation*, *moving features*,
*organizing data*, *simplifying conditional logic*, *refactoring APIs* (`refactoring-catalog.txt`). The value of a
catalog is that "clean this up" becomes a sequence of reversible moves, each with a test run between.

### B2. DRY is a heuristic, not a law — AHA

Kent C. Dodds' AHA ("Avoid Hasty Abstractions") is the corrective to dogmatic DRY: duplication is cheaper than the
wrong abstraction, and the working rule he quotes is *"you can ask yourself 'haven't I written this before?' two
times, but never three"* (`aha-programming.txt`). For an agent writing code this matters more than for a human: a
premature abstraction generalises one example and then hides the second case's difference.

### B3. Complexity has a name and a cost

Cyclomatic complexity counts independent paths through code; it is a proxy for testability and comprehension, not a
target to game (`cyclomatic.txt`). Use it to *find* functions that need splitting and tests that are missing, never
as a score to optimise.

### B4. Style is consistency, not taste

Google's TypeScript style guide is long because consistency at scale is long (`google-ts-style.txt`). The operative
rule for harbor: a formatter and a style guide remove a whole category of review comments, so review time goes to
design and security instead.

### B5. Tests are the contract; mutation testing is the audit of the contract

Google: tests must be correct, sensible, useful, and must fail when the code breaks (`google-review.txt`). Mutation
testing turns that sentence into a number (`mutation-testing.txt`). Property-based tests turn invariants into
executable statements (`property-based.txt`).

---

## Part C — What harbor should adopt

Ordered by value per unit of work.

1. **Review rubric gains a security dimension.** The current rubric judges scope, maintainer-mergeability, edge
   correctness and dishonesty. Add a fifth: *attacker-controlled inputs* — for each entry point, name what the caller
   chooses and whether the code checks it; reject when a check is missing or asserted only in prose.
2. **A code-audit skill** (`skills/security/code-audit`) that encodes the method above: invariants → attacker
   surface → static → dynamic → manual → report in property/test/impact form. Skills are what every profile loads;
   the report is for humans.
3. **Gate steps that are cheap and deterministic**: a Semgrep run with a pinned ruleset, a secret scanner, and (for
   TypeScript) the strict compiler flags. Each is a test that never sleeps.
4. **A mutation-test step for critical modules only** — full-repo mutation testing is slow; a "core/" target with a
   threshold is affordable and is the only honest measure of test strength.
5. **Cardano slices get property tests per validator** — the failure classes are enumerable, and each has a property
   that must hold (no double satisfaction, authenticated UTxOs, bounded resources, explicit time bounds, complete
   token checks, staking credential covered). This is also the answer to issue #4.4's "golden-input tests": a
   property test on a validator is cheaper to write than a boot cycle and catches the same class.

---

## Part D — Sources

Fetched into this directory; each `.txt` starts with `SOURCE:`, `STATUS:`, `CHARS:`.

| file | source | used for |
|---|---|---|
| `appsec-guide.txt` | https://appsec.guide/ | Trail of Bits Testing Handbook: tooling-first audit flow, rule packs, fuzzing |
| `owasp-asvs.txt` | https://owasp.org/www-project-application-security-verification-standard/ | ASVS 5.0 as the requirement side |
| `owasp-top10b.txt` | https://owasp.org/www-project-top-ten/ | awareness/prioritisation |
| `owasp-wstg.txt` | https://owasp.org/www-project-web-security-testing-guide/ | testing categories, v4.2 / v5.0 dev |
| `owasp-review.txt` | https://owasp.org/www-project-code-review-guide/ | OWASP Code Review Guide (Lab project, CC-BY-SA) |
| `cwe25.txt` | https://cwe.mitre.org/top25/archive/2024/2024_cwe_top25.html | weakness classes, 31,770 CVEs, root-cause elimination |
| `nist-ssdf.txt` | https://csrc.nist.gov/pubs/sp/800/218/final | SSDF 1.1 process frame |
| `threat-modeling.txt` | https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-threats | threat modelling in SDL |
| `google-review.txt` | https://google.github.io/eng-practices/review/reviewer/looking-for.html | review dimensions |
| `semgrep.txt` | https://semgrep.dev/docs/ | pattern rules, pre-commit scanning |
| `codeql.txt` | https://codeql.github.com/docs/ | code-as-data, variant analysis |
| `oss-fuzz.txt` | https://google.github.io/oss-fuzz/ | coverage-guided fuzzing at scale, 10k vulns |
| `property-based.txt` | https://hypothesis.readthedocs.io/en/latest/ | property tests generate edge cases |
| `mutation-testing.txt` | https://en.wikipedia.org/wiki/Mutation_testing | mutant/kill definition |
| `cyclomatic.txt` | https://en.wikipedia.org/wiki/Cyclomatic_complexity | complexity as a proxy |
| `refactoring-catalog.txt` | https://refactoring.com/catalog/ | named refactorings and their groups |
| `aha-programming.txt` | https://kentcdodds.com/blog/aha-programming | DRY vs AHA, "never three" |
| `google-ts-style.txt` | https://google.github.io/styleguide/tsguide.html | consistency over taste |
| `cardano-vulns.txt` | developers.cardano.org … /security/vulnerabilities/overview/ | Cardano failure classes with identifiers |
| `mlabs-vulns.txt` | https://www.mlabs.city/blog/common-plutus-security-vulnerabilities | longer Plutus vulnerability companion |
| `ddg-plutus.txt`, `ddg-plutus2.txt`, `ddg-security-review.txt` | DuckDuckGo HTML | discovery only |

Failed and not used: Microsoft SDL practices page (404s at the two URLs tried), SEI CERT wiki (connection reset),
`developers.cardano.org/docs/smart-contracts/` (blocked page).

## Limitations

- The CWE Top 25 *ranking* is not in the fetched text (client-rendered table); only its purpose and dataset size are
  quoted.
- ASVS, Top 10 and the OWASP Code Review Guide were fetched as landing pages. Their *content* is not summarised here
  — only their role and version.
- No EVM/Cardano tooling was run; the Cardano section is a reading of the documented classes, not an experiment.
- Nothing here is original research: it is a map of where the durable ideas already are.
