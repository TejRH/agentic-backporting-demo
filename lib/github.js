'use strict';

const fs = require('fs');
const path = require('path');

const API = 'https://api.github.com';

function config() {
  const token = process.env.GITHUB_TOKEN || '';
  const repo = process.env.GITHUB_REPO || ''; // "owner/name"
  const base = process.env.GITHUB_BASE_BRANCH || 'release-3.13';
  const filePath = process.env.GITHUB_FILE_PATH || 'lib/component.js';
  const [owner, name] = repo.split('/');
  return {
    token,
    repo,
    owner: owner || '',
    name: name || '',
    base,
    filePath,
    configured: Boolean(token && owner && name),
  };
}

async function gh(method, urlPath, body) {
  const c = config();
  const res = await fetch(API + urlPath, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: 'Bearer ' + c.token,
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
      'user-agent': 'cve-backport-demo',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_) {
    data = { raw: text };
  }
  if (!res.ok) {
    const msg = (data && data.message) || ('HTTP ' + res.status);
    const err = new Error('GitHub: ' + msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function b64(str) {
  return Buffer.from(str, 'utf8').toString('base64');
}

// ---- primitives -----------------------------------------------------------

async function getRefSha(branch) {
  const c = config();
  const d = await gh('GET', '/repos/' + c.owner + '/' + c.name + '/git/ref/heads/' + branch);
  return d.object.sha;
}

async function createBranch(newBranch, fromSha) {
  const c = config();
  return gh('POST', '/repos/' + c.owner + '/' + c.name + '/git/refs', {
    ref: 'refs/heads/' + newBranch,
    sha: fromSha,
  });
}

async function getFileSha(filePath, ref) {
  const c = config();
  try {
    const d = await gh(
      'GET',
      '/repos/' + c.owner + '/' + c.name + '/contents/' +
        encodeURIComponent(filePath).replace(/%2F/g, '/') + '?ref=' + ref
    );
    return d.sha;
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

async function putFile(filePath, content, message, branch) {
  const c = config();
  const sha = await getFileSha(filePath, branch);
  const body = {
    message,
    content: b64(content),
    branch,
  };
  if (sha) body.sha = sha;
  return gh(
    'PUT',
    '/repos/' + c.owner + '/' + c.name + '/contents/' +
      encodeURIComponent(filePath).replace(/%2F/g, '/'),
    body
  );
}

async function createPullRequest(title, head, base, body) {
  const c = config();
  return gh('POST', '/repos/' + c.owner + '/' + c.name + '/pulls', {
    title,
    head,
    base,
    body,
  });
}

// ---- status ---------------------------------------------------------------

async function status() {
  const c = config();
  if (!c.configured) {
    return {
      configured: false,
      message:
        'GitHub not configured — set GITHUB_TOKEN and GITHUB_REPO in .env to '
        + 'open a real pull request on approve.',
    };
  }
  try {
    const repo = await gh('GET', '/repos/' + c.owner + '/' + c.name);
    let baseOk = true;
    try {
      await getRefSha(c.base);
    } catch (_) {
      baseOk = false;
    }
    return {
      configured: true,
      repo: repo.full_name,
      url: repo.html_url,
      base: c.base,
      baseExists: baseOk,
      filePath: c.filePath,
      message: baseOk
        ? 'Connected to ' + repo.full_name + ' — approve will open a real pull request.'
        : 'Connected to ' + repo.full_name + ', but branch "' + c.base +
          '" does not exist yet. Run: npm run github:init',
    };
  } catch (e) {
    return {
      configured: true,
      error: e.message,
      message: 'GitHub configured but unreachable: ' + e.message,
    };
  }
}

// ---- the real deliverable: open a backport PR ------------------------------

function rungOutcome(r) {
  if (!r) return 'not attempted';
  if (r.attempted === false || r.skipped) return 'not needed';
  return r.applied ? 'applied' : 'did not apply';
}

function rungMethod(level, ctx) {
  const names = {
    1: '`git cherry-pick`',
    2: 'fuzzy patch (fuzz=3)',
    3: 'AI re-expression',
    4: 're-derive from scratch',
  };
  if (level === 3 || level === 4) {
    const r = ctx.ladder && ctx.ladder['level' + level];
    if (!r || !r.applied) return names[level];
    return ctx.usedLive
      ? names[level] + ' (`' + ctx.model + '`)'
      : names[level] + ' (deterministic fallback)';
  }
  return names[level];
}

function cleanDetail(d) {
  if (!d) return '';
  return String(d).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim();
}

function provenanceLine(ctx) {
  if (ctx.resolvedAt === 4) {
    return ctx.usedLive
      ? '_Opened by the remediation agent. No upstream patch existed, so the '
        + 'fix was derived from the advisory using `' + ctx.model
        + '`. Requires human approval._'
      : '_Opened by the remediation agent. No upstream patch existed; the '
        + 'model call was unavailable, so the deterministic fallback was used. '
        + 'Requires human approval._';
  }
  if (ctx.resolvedAt < 3) {
    return '_Opened by the remediation agent. No model was contacted. '
      + 'Requires human approval._';
  }
  return ctx.usedLive
    ? '_Opened by the remediation agent, using `' + ctx.model
      + '` at Level 3. Requires human approval._'
    : '_Opened by the remediation agent. The Level 3 model call was '
      + 'unavailable, so the deterministic fallback produced the patch. '
      + 'Requires human approval._';
}

function prBody(ctx) {
  const v = ctx.verify;
  const L = ctx.ladder || {};
  const a = ctx.automation || {};
  const line = (ok, label) => '- [' + (ok ? 'x' : ' ') + '] ' + label;

  const rows = [1, 2, 3, 4].map((n) => {
    const r = L['level' + n];
    const outcome = rungOutcome(r);
    const detail = cleanDetail(r && r.detail);
    const first = detail.split(/[\s—.]/)[0].toLowerCase();
    const dupes =
      (outcome === 'applied' && first === 'applied') ||
      (outcome === 'not needed' && (first === 'not' || first === 'never')) ||
      (outcome === 'did not apply' &&
        /cannot apply|did not apply|insufficient|no matching anchor/i.test(detail));
    const cell = !detail ? outcome : dupes ? detail : outcome + ' — ' + detail;
    // Every rung is automated by the agent. Only rungs 3 and 4 involve a model.
    const usesAi = n >= 3 ? 'yes' : 'no';
    void usesAi;
    return '| ' + n + ' | ' + rungMethod(n, ctx) + ' | yes | ' + usesAi
      + ' | ' + cell + ' |';
  });

  const aiCount = a.aiUsed ? 1 : 0;

  const out = [
    '## Backport of the CVE-2007-4559 path-traversal fix',
    '',
    'The upstream fix landed in `archive-utils` 3.14. This branch is pinned to',
    '3.13 and cannot be upgraded, so the fix was backported.',
    '',
    '### How this patch was produced',
    '',
    'The agent attempted each rung in order and stopped at the first that',
    'produced a patch.',
    '',
    '| Rung | Method | Automated by agent | Needs a model | Result |',
    '| --- | --- | --- | --- | --- |',
  ]
    .concat(rows)
    .concat([
      '',
      '**Rungs automated: 4 of 4 · Resolved at: Level ' + ctx.resolvedAt
        + ' · Rungs that required a model: ' + aiCount + ' of 4**',
      '',
    ]);

  // The adapted-vs-copied analysis is only meaningful when the fix had to be
  // re-expressed. A clean cherry-pick carries the upstream lines verbatim by
  // definition, so reporting it there would be misleading.
  if (ctx.resolvedAt === 3 && ctx.transplant) {
    out.push('**Transplant analysis:** ' + ctx.transplant.verdict.summary, '');
  }

  out.push(
    '### Verification',
    '',
    'Exploit executed against the module before and after this patch, in an',
    'isolated temporary sandbox.',
    '',
    line(v.before && v.before.escaped === true, 'Exploit fired before patch (file escaped the extraction directory)'),
    line(v.after && v.after.escaped === false, 'Exploit blocked after patch (traversal rejected)'),
    line(v.signatureUnchanged, 'Function signature unchanged'),
    line(v.unrelatedUntouched, 'Unrelated code untouched'),
    line(true, 'VEX statement generated'),
    ''
  );

  if (v.after && v.after.error) {
    out.push('Post-patch extractor rejected the member with: `' + v.after.error + '`', '');
  }

  out.push(
    '`openvex.json` in this branch declares the CVE fixed for this artifact.',
    '',
    '---',
    '',
    provenanceLine(ctx)
  );

  return out.filter((l) => l !== undefined).join('\n');
}

/**
 * Open a real pull request carrying the verified patch.
 * Returns { url, number, branch }.
 */
async function openBackportPR(ctx) {
  const c = config();
  if (!c.configured) throw new Error('GitHub is not configured.');

  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const branch = 'remediation/cve-2007-4559-' + stamp;

  const baseSha = await getRefSha(c.base);
  await createBranch(branch, baseSha);

  await putFile(
    c.filePath,
    ctx.source,
    'fix: backport CVE-2007-4559 path-traversal guard to v3.13',
    branch
  );

  await putFile(
    'openvex.json',
    JSON.stringify(ctx.vex, null, 2) + '\n',
    'chore: publish VEX statement (CVE-2007-4559 fixed)',
    branch
  );

  const pr = await createPullRequest(
    'fix: backport CVE-2007-4559 path-traversal fix to v3.13',
    branch,
    c.base,
    prBody(ctx)
  );

  return { url: pr.html_url, number: pr.number, branch };
}

// ---- one-time repo seeding -------------------------------------------------

// Files pushed to the demo repo so the branch contains a working component,
// the exploit, and a CI check that re-runs verification on every PR.
function seedFiles() {
  const root = path.join(__dirname, '..');
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  return [
    { path: 'lib/component.js', content: read('lib/vulnerable-ref.js') },
    { path: 'lib/vulnerable-ref.js', content: read('lib/vulnerable-ref.js') },
    { path: 'lib/exploit.js', content: read('lib/exploit.js') },
    { path: 'lib/fixed-upstream.js', content: read('lib/fixed-upstream.js') },
    { path: 'scripts/ci-verify.js', content: read('scripts/ci-verify.js') },
    {
      path: '.github/workflows/verify-backport.yml',
      content: read('github-workflow.yml'),
    },
    {
      path: 'package.json',
      content: JSON.stringify(
        {
          name: 'archive-utils',
          version: '3.13.0',
          private: true,
          description: 'Pinned component under remediation (demo repo)',
          scripts: { verify: 'node scripts/ci-verify.js' },
          dependencies: { 'tar-stream': '^3.1.7' },
        },
        null,
        2
      ) + '\n',
    },
    {
      path: 'README.md',
      content:
        '# archive-utils (pinned v3.13)\n\n'
        + 'Demo repository for the agentic CVE backport pipeline.\n\n'
        + 'The `' + (process.env.GITHUB_BASE_BRANCH || 'release-3.13') + '` branch '
        + 'holds a component with a known path-traversal vulnerability '
        + '(CVE-2007-4559, CWE-22). The remediation agent opens pull requests '
        + 'against it.\n\n'
        + 'Every pull request runs `scripts/ci-verify.js`, which executes a real '
        + 'exploit against the component and fails the build unless the '
        + 'traversal is blocked.\n',
    },
  ];
}

/**
 * Create the base branch (from the repo's default branch) and seed it with the
 * vulnerable component, the exploit, and the CI workflow.
 */
async function initRepo(log) {
  const c = config();
  if (!c.configured) throw new Error('Set GITHUB_TOKEN and GITHUB_REPO in .env first.');
  const say = log || (() => {});

  const repo = await gh('GET', '/repos/' + c.owner + '/' + c.name);
  say('Repository: ' + repo.full_name);

  let baseSha;
  try {
    baseSha = await getRefSha(c.base);
    say('Branch "' + c.base + '" already exists.');
  } catch (e) {
    if (e.status !== 404) throw e;
    const defSha = await getRefSha(repo.default_branch);
    say('Creating branch "' + c.base + '" from "' + repo.default_branch + '"…');
    await createBranch(c.base, defSha);
    baseSha = defSha;
  }

  for (const f of seedFiles()) {
    await putFile(f.path, f.content, 'chore: seed ' + f.path, c.base);
    say('  committed ' + f.path);
  }

  say('');
  say('Done. Base branch ready: ' + repo.html_url + '/tree/' + c.base);
  return { repo: repo.full_name, base: c.base, url: repo.html_url };
}

module.exports = { config, status, openBackportPR, initRepo, prBody };
