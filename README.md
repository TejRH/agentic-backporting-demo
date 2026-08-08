# Agentic CVE Backport Pipeline

An agent backports a security fix into a pinned dependency, proves it works by
running a real exploit before and after the patch, and opens a pull request for
a human to approve.

**Node.js only.** `3.13` and `3.14` are versions of a small JavaScript module in
`lib/`, not Python versions. No virtualenvs, no PyPI.

## Run it

```bash
git clone https://github.com/TejRH/agentic-backporting-demo.git
cd agentic-backporting-demo
npm install
cp .env.example .env
npm start
```

Open http://localhost:4559 and click **Run remediation**.

Works with an empty `.env` — the agent uses a deterministic patch and labels it
as such. Add credentials for more:

```
ANTHROPIC_API_KEY=sk-ant-...        # live model calls at levels 3 and 4
ANTHROPIC_MODEL=claude-opus-4-8
GITHUB_TOKEN=github_pat_...         # real pull requests
GITHUB_REPO=your-username/your-repo
```

**Setting up your own PR target:** create an empty GitHub repo, put it in
`GITHUB_REPO`, and run `npm run github:init`. That creates a `release-3.13`
branch holding the vulnerable component and the CI workflow — that branch is
what the agent opens pull requests against.

Token needs Contents, Pull requests, and Workflows read/write.

## The scenario

| File | Role |
|---|---|
| `lib/vulnerable-ref.js` | "3.13" — the pinned component, has a path-traversal bug |
| `lib/fixed-upstream.js` | "3.14" — the upstream reference, has the fix |

Both are written for this demo, not fetched from anywhere. The bug is the
CVE-2007-4559 class: archive extraction that doesn't check where files land.

## The six stages

**1. Detect** — an upgrade would fix it, but the component is pinned. This is
where Dependabot-style tooling stops.

**2. Locate** — diff 3.13 against 3.14.

**3. Backport ladder** — the agent automates all four levels and stops at the
first that produces a patch:

| Level | Method | Model |
|---|---|---|
| 1 | `git cherry-pick` | no |
| 2 | fuzzy patch, tolerant of reformatting | no |
| 3 | AI re-expression — code was refactored | yes |
| 4 | AI derivation — no upstream fix exists | yes |

None of these are automated in practice today. Levels 1 and 2 take about a
millisecond and cost nothing. Use the **Scenario** dropdown to force a run that
resolves at any level.

**4. Verify** — builds a real malicious tar containing `../../ESCAPED.txt`,
extracts it in a temp sandbox, checks whether the file escaped. Runs before the
patch (escapes) and after (blocked). Fresh every run.

**5. VEX** — the OpenVEX document that stops downstream scanners flagging the
component.

**6. Pull request** — the agent proposes, a human approves. Approving opens a
real PR. GitHub Actions re-runs the same exploit on a clean runner.

> The CI check takes 30–60 seconds to appear. "Checks 0" immediately after the
> PR opens is normal — wait and refresh.

## Showing the gate reject a patch

The **Inject fault** dropdown damages the patch before verification:

| Injection | Result |
|---|---|
| Syntax error | Doesn't compile, halts |
| Guard removed | Compiles, exploit still escapes, rejected |
| Unrelated code touched | Fix works, blast radius wrong, rejected |

All three run through the same real exploit. None opens a PR.

**Reset** (top right) restores the vulnerable component so you can run again.

## Files that matter

```
lib/exploit.js     the sandboxed path-traversal proof of concept
lib/ladder.js      levels 1 and 2, deterministic patch operations
lib/agent.js       levels 3 and 4, model calls
lib/verify.js      loads the candidate, runs the exploit, integrity checks
```

Everything else is orchestration (`server.js`), rendering (`public/`), or
deployment (`deploy/`).

## Real vs authored

**Real:** the exploit on every run, all four ladder rungs, the verification gate
including all three failure modes, the pull request, the CI check.

**Authored:** the two source files, the "no upgrade available" check in stage 1,
and the exploit itself.

That last one is the limitation that matters. One CVE, one hand-written test.
At scale, tests would come from the upstream fix commit, published PoCs, or
sibling distro patches — and each would need validating against known-vulnerable
and known-fixed references before being trusted.

Also: the gate proves *this* payload is blocked, not that no bypass exists. And
no functional tests run alongside the exploit, so a patch that closes the vuln
by breaking the feature would still pass.
