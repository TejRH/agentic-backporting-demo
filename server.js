'use strict';

require('dotenv').config();

const express = require('express');
const fs = require('fs');
const path = require('path');

const { lineDiff, diffStat } = require('./lib/diff');
const { attemptCherryPick, attemptFuzzy } = require('./lib/ladder');
const { runAgent, runDerivation } = require('./lib/agent');
const { verifyCandidate } = require('./lib/verify');
const { buildVex } = require('./lib/vex');
const { analyzeTransplant, cherryPickMismatch } = require('./lib/transplant');
const github = require('./lib/github');

const LIB = path.join(__dirname, 'lib');
const COMPONENT_PATH = path.join(LIB, 'component.js'); // the live pinned file
const VULN_REF_PATH = path.join(LIB, 'vulnerable-ref.js');
const VULN_CLEAN_PATH = path.join(LIB, 'vulnerable-clean-ref.js');

// Two scenarios, same agent and same pipeline. The point of having both is
// that the agent's behaviour changes with the input, not with the demo:
// when the cheap deterministic rung works, no model is ever contacted.
const SCENARIOS = {
  clean: {
    key: 'clean',
    label: 'No drift — resolves at Level 1',
    vulnPath: path.join(LIB, 'vulnerable-clean-ref.js'),
    module: './lib/vulnerable-clean-ref',
    upstream: true,
  },
  whitespace: {
    key: 'whitespace',
    label: 'Reformatted — resolves at Level 2',
    vulnPath: path.join(LIB, 'vulnerable-ws-ref.js'),
    module: './lib/vulnerable-ws-ref',
    upstream: true,
  },
  drifted: {
    key: 'drifted',
    label: 'Refactored — resolves at Level 3',
    vulnPath: path.join(LIB, 'vulnerable-ref.js'),
    module: './lib/vulnerable-ref',
    upstream: true,
  },
  noupstream: {
    key: 'noupstream',
    label: 'No upstream patch — resolves at Level 4',
    vulnPath: path.join(LIB, 'vulnerable-ref.js'),
    module: './lib/vulnerable-ref',
    upstream: false,
  },
};
function scenarioFor(key) {
  return SCENARIOS[key] || SCENARIOS.drifted;
}
let activeScenario = 'drifted';
const FIXED_PATH = path.join(LIB, 'fixed-upstream.js');
// The upstream tree immediately before the security commit. Hunk context for
// Levels 1 and 2 comes from here, which is how a real cherry-pick works.
const PARENT_PATH = path.join(LIB, 'fixed-upstream-parent.js');

const PORT = process.env.PORT || 4559;
// Bind address. Default is all interfaces for local use; set HOST=127.0.0.1
// when running behind a reverse proxy so the app is not directly reachable.
const HOST = process.env.HOST || '0.0.0.0';

// The CVE brief shown on the landing screen.
const CVE_BRIEF = {
  id: 'CVE-2007-4559',
  cwe: 'CWE-22 — Improper Limitation of a Pathname to a Restricted Directory',
  title: 'Path traversal in archive extraction',
  component: 'archive-utils',
  pinnedVersion: '3.13',
  fixedVersion: '3.14',
  summary:
    'archive-utils extracts every member of a tar archive without checking '
    + 'that each member stays inside the destination directory. A crafted '
    + 'member name (e.g. "../../ESCAPED.txt") writes outside the intended '
    + 'directory. Fixed upstream in 3.14, but production is pinned to 3.13 '
    + 'for compatibility and cannot be upgraded.',
};

// In-memory state: the verified-but-not-yet-approved patch awaits a human.
let pendingPatch = null; // { source, verify, usedLive }

// Ensure the live component file exists; if missing, seed it from the
// pristine vulnerable reference.
function ensureComponent() {
  if (!fs.existsSync(COMPONENT_PATH)) {
    fs.copyFileSync(scenarioFor(activeScenario).vulnPath, COMPONENT_PATH);
  }
}

function componentIsPatched() {
  try {
    const src = fs.readFileSync(COMPONENT_PATH, 'utf8');
    return src.includes('resolvesInside');
  } catch (_) {
    return false;
  }
}

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/state', async (req, res) => {
  ensureComponent();
  let gh = { configured: false };
  try {
    gh = await github.status();
  } catch (e) {
    gh = { configured: false, message: 'GitHub check failed: ' + e.message };
  }
  res.json({
    github: gh,
    scenarios: Object.values(SCENARIOS).map((x) => ({
      key: x.key, label: x.label, note: x.note,
    })),
    activeScenario,
    brief: CVE_BRIEF,
    componentPatched: componentIsPatched(),
    port: PORT,
    llm: {
      hasKey: Boolean(process.env.ANTHROPIC_API_KEY),
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5',
    },
  });
});

// Run the full remediation pipeline. Executes the exploit for real (both
// before and after) and returns every stage's data. Ships nothing — approval
// is a separate, human step.
app.post('/api/run', async (req, res) => {
  try {
    ensureComponent();
    pendingPatch = null;

    // Demo control: deliberately damage the candidate patch so the
    // verification gate can be shown rejecting it on stage. Genuinely runs
    // through the real verifier — nothing about the failure is faked.
    const inject = (req.body && req.body.inject) || null;
    const scen = scenarioFor((req.body && req.body.scenario) || activeScenario);
    activeScenario = scen.key;

    const vulnSource = fs.readFileSync(scen.vulnPath, 'utf8');
    // When no fixed release exists upstream there is nothing to transplant
    // from — Levels 1 to 3 all depend on a reference implementation.
    const fixedSource = scen.upstream ? fs.readFileSync(FIXED_PATH, 'utf8') : null;
    const parentSource = scen.upstream ? fs.readFileSync(PARENT_PATH, 'utf8') : null;

    // STAGE 1 — detect & upgrade-path check. The scenario is pinned: no
    // upgrade is available, which is the whole premise.
    const detect = {
      installed: CVE_BRIEF.pinnedVersion,
      fixedIn: CVE_BRIEF.fixedVersion,
      upgradeAvailable: false,
      message:
        'Fix exists only in 3.14. Component is pinned to 3.13 for '
        + 'compatibility — no upgrade available. Handing off to the '
        + 'remediation agent.',
    };

    // STAGE 2 — locate the fix upstream (the answer key).
    let locate = null;
    if (fixedSource) {
      const answerKeyRows = lineDiff(vulnSource, fixedSource);
      locate = {
        available: true,
        vulnSource,
        fixedSource,
        diff: answerKeyRows,
        stat: diffStat(answerKeyRows),
      };
    } else {
      locate = {
        available: false,
        message:
          'No fixed release upstream. The advisory is published but no patch '
          + 'has shipped, so there is nothing to transplant.',
      };
    }

    // STAGE 3 — the backport ladder.
    // STAGE 3 — the agent climbs the ladder. All four rungs are implemented
    // and attempted in order; it stops at the first that produces a patch.
    const timed = async (fn) => {
      const t0 = Date.now();
      const out = await fn();
      return { out, ms: Date.now() - t0 };
    };

    const ADVISORY =
      CVE_BRIEF.id + ' (' + CVE_BRIEF.cwe + '). ' + CVE_BRIEF.summary;

    const unavailable = (level, name, requiresAi) => ({
      level,
      name,
      automated: true,
      requiresAi,
      attempted: true,
      applied: false,
      source: null,
      ms: 0,
      detail: 'No upstream patch exists — nothing to transplant from.',
    });

    let level1;
    let level2;
    let level3;
    let level4;
    let agent = null;
    let chosenSource = null;
    let resolvedAt = null;

    if (!fixedSource) {
      // Levels 1-3 all require a reference implementation.
      level1 = unavailable(1, 'git cherry-pick', false);
      level1.mismatch = null;
      level2 = unavailable(2, 'fuzzy patch (fuzz=3)', false);
      level3 = unavailable(3, 'AI re-expression of intent', true);
    } else {
      const r1 = await timed(async () => attemptCherryPick(vulnSource, fixedSource, parentSource));
      level1 = r1.out;
      level1.ms = r1.ms;
      level1.attempted = true;
      level1.mismatch = cherryPickMismatch(vulnSource, parentSource || fixedSource);
      if (level1.applied) {
        chosenSource = level1.source;
        resolvedAt = 1;
      }

      if (resolvedAt === null) {
        const r2 = await timed(async () => attemptFuzzy(vulnSource, fixedSource, parentSource));
        level2 = r2.out;
        level2.ms = r2.ms;
        level2.attempted = true;
        if (level2.applied) {
          chosenSource = level2.source;
          resolvedAt = 2;
        }
      } else {
        level2 = {
          level: 2, name: 'fuzzy patch (fuzz=3)', automated: true,
          requiresAi: false, attempted: false, skipped: true, applied: false,
          ms: 0, detail: 'Not attempted — Level 1 produced a patch.',
        };
      }

      if (resolvedAt === null) {
        const r3 = await timed(async () => runAgent(vulnSource, fixedSource));
        agent = r3.out;
        chosenSource = agent.source;
        resolvedAt = 3;
        level3 = {
          level: 3, name: 'AI re-expression of intent', automated: true,
          requiresAi: true, attempted: true, applied: true, ms: r3.ms,
          usedLive: agent.usedLive, model: agent.model, note: agent.note,
          apiError: agent.apiError || null, prompt: agent.prompt || null,
          rawOutput: agent.rawOutput || null,
        };
      } else {
        level3 = {
          level: 3, name: 'AI re-expression of intent', automated: true,
          requiresAi: true, attempted: false, skipped: true, applied: false,
          ms: 0, usedLive: false, model: null,
          detail: 'Not attempted — an earlier rung produced a patch, so no '
            + 'model was contacted.',
        };
      }
    }

    if (resolvedAt === null) {
      // Level 4 — derive the fix from the advisory alone.
      const r4 = await timed(async () => runDerivation(vulnSource, ADVISORY));
      agent = r4.out;
      chosenSource = agent.source;
      resolvedAt = 4;
      level4 = {
        level: 4, name: 're-derive from scratch', automated: true,
        requiresAi: true, attempted: true, applied: true, ms: r4.ms,
        usedLive: agent.usedLive, model: agent.model, note: agent.note,
        apiError: agent.apiError || null, prompt: agent.prompt || null,
        rawOutput: agent.rawOutput || null,
      };
    } else {
      level4 = {
        level: 4, name: 're-derive from scratch', automated: true,
        requiresAi: true, attempted: false, skipped: true, applied: false,
        ms: 0, detail: 'Not reached — Level ' + resolvedAt + ' produced a patch.',
      };
    }

    const rungs = [level1, level2, level3, level4];
    const automation = {
      rungsAutomated: rungs.filter((r) => r.automated !== false).length,
      rungsAttempted: rungs.filter((r) => r.attempted).length,
      resolvedAt,
      aiUsed: resolvedAt >= 3,
      deterministicMs: (level1.ms || 0) + (level2.ms || 0),
      aiMs: (level3.ms || 0) + (level4.ms || 0),
    };

    // STAGE 4 — verify. Runs the real exploit before and after.
    let candidateSource = chosenSource;
    let injected = null;
    if (inject === 'compile') {
      candidateSource = candidateSource + '\n\nthis is not valid javascript )(\n';
      injected = 'compile';
    } else if (inject === 'ineffective') {
      // Strip the guard back out: compiles fine, but does not stop the exploit.
      candidateSource = candidateSource.replace(
        /\n\s*if \(!resolvesInside\(destDir, header\.name\)\) \{[\s\S]*?\n\s*\}\n/,
        '\n'
      );
      injected = 'ineffective';
    } else if (inject === 'unrelated') {
      // Touch code the backport was supposed to leave alone.
      candidateSource = candidateSource.replace(
        "return 'archive-utils v3.13 (pinned)';",
        "return 'archive-utils v3.13 (patched by agent)';"
      );
      injected = 'unrelated';
    }

    const vulnerableModule = require(scen.module);

    const verify = await verifyCandidate(
      vulnerableModule.extract,
      candidateSource
    );

    // Transplant analysis: did the patch adapt the fix, or copy it?
    const transplant = fixedSource
      ? analyzeTransplant(vulnSource, fixedSource, candidateSource)
      : null;

    // STAGE 5 — evidence (VEX). Only meaningful if verification passed.
    const vex = buildVex();

    // STAGE 6 — pull request card.
    const shippable = verify.passed;

    let pr = null;
    if (shippable) {
      const prRows = lineDiff(vulnSource, candidateSource);
      pr = {
        title: 'fix: backport CVE-2007-4559 path-traversal fix to v3.13',
        author: 'remediation-agent',
        base: 'release-3.13',
        head: 'remediation/cve-2007-4559',
        diff: prRows,
        stat: diffStat(prRows),
        checklist: [
          { label: 'Exploit fired before patch', ok: verify.before.escaped === true },
          { label: 'Exploit blocked after patch', ok: verify.after && verify.after.escaped === false },
          { label: 'Function signature unchanged', ok: verify.signatureUnchanged },
          { label: 'Unrelated code untouched', ok: verify.unrelatedUntouched },
          { label: 'VEX generated', ok: true },
        ],
      };
      pendingPatch = {
        source: candidateSource,
        usedLive: agent ? agent.usedLive : false,
        model: agent ? agent.model : null,
        resolvedAt,
        ladder: { level1, level2, level3, level4 },
        automation,
        scenarioLabel: scen.label,
        verify,
        vex,
        transplant,
      };
    }

    res.json({
      ok: true,
      detect,
      locate,
      ladder: { level1, level2, level3, level4 },
      agent: agent
        ? {
            usedLive: agent.usedLive,
            model: agent.model,
            note: agent.note,
            apiError: agent.apiError || null,
            source: agent.source,
            prompt: agent.prompt || null,
            rawOutput: agent.rawOutput || null,
          }
        : null,
      verify,
      transplant,
      automation,
      scenario: { key: scen.key, label: scen.label, note: scen.note },
      injected,
      vex,
      pr,
      shippable,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

// Human approves: write the verified patch to the live component file, and —
// if GitHub is configured — open a real pull request carrying it.
app.post('/api/approve', async (req, res) => {
  if (!pendingPatch) {
    return res
      .status(400)
      .json({ ok: false, error: 'No verified patch pending approval.' });
  }
  try {
    fs.writeFileSync(COMPONENT_PATH, pendingPatch.source);
    const usedLive = pendingPatch.usedLive;

    let pullRequest = null;
    let githubError = null;
    const gh = github.config();
    if (gh.configured) {
      try {
        pullRequest = await github.openBackportPR({
          source: pendingPatch.source,
          vex: pendingPatch.vex,
          verify: pendingPatch.verify,
          transplant: pendingPatch.transplant,
          usedLive: pendingPatch.usedLive,
          model: pendingPatch.model,
          ladder: pendingPatch.ladder,
          automation: pendingPatch.automation,
          resolvedAt: pendingPatch.resolvedAt,
        });
      } catch (e) {
        githubError = e.message;
      }
    }

    pendingPatch = null;

    let message = 'Backport applied to lib/component.js. VEX published. Loop closed.';
    if (pullRequest) {
      message =
        'Backport applied. Pull request #' + pullRequest.number +
        ' opened on GitHub. VEX published. Loop closed.';
    } else if (githubError) {
      message =
        'Backport applied to lib/component.js. VEX published. '
        + '(GitHub pull request failed: ' + githubError + ')';
    }

    res.json({
      ok: true,
      applied: true,
      usedLive,
      pullRequest,
      githubError,
      message,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

// Human rejects: ship nothing.
app.post('/api/reject', (req, res) => {
  pendingPatch = null;
  res.json({
    ok: true,
    applied: false,
    message: 'Rejected. Nothing was written. The component remains as-is.',
  });
});

// Reset the demo: restore the pristine vulnerable component.
app.post('/api/reset', (req, res) => {
  try {
    if (req.body && req.body.scenario) activeScenario = scenarioFor(req.body.scenario).key;
    fs.copyFileSync(scenarioFor(activeScenario).vulnPath, COMPONENT_PATH);
    pendingPatch = null;
    res.json({
      ok: true,
      message: 'Demo reset — lib/component.js restored to vulnerable v3.13.',
      componentPatched: false,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

ensureComponent();
app.listen(PORT, HOST, () => {
  console.log('');
  console.log('  Agentic CVE Backport Pipeline — demo');
  console.log('  CVE-2007-4559 path traversal in archive-utils');
  console.log('');
  console.log('  Local: http://localhost:' + PORT + '  (bound to ' + HOST + ')');
  if (process.env.PUBLIC_URL) {
    console.log('  Live:  ' + process.env.PUBLIC_URL);
  }
  console.log('');
  const ghRepo = process.env.GITHUB_REPO;
  const ghToken = process.env.GITHUB_TOKEN;
  console.log(
    '  PRs:   ' +
      (ghToken && ghRepo
        ? 'approve opens a pull request on ' + ghRepo
        : 'not configured — approve writes locally only')
  );
  console.log('');
  const key = process.env.ANTHROPIC_API_KEY;
  console.log(
    '  LLM:   ' +
      (key
        ? 'ANTHROPIC_API_KEY detected — Level 3 will attempt a live call'
        : 'no ANTHROPIC_API_KEY — Level 3 will use the deterministic fallback')
  );
  console.log('');
});
