'use strict';

const pipelineEl = document.getElementById('pipeline');
const outcomeEl = document.getElementById('outcome');
const runBtn = document.getElementById('run-btn');
const resetBtn = document.getElementById('reset-btn');
const llmModeEl = document.getElementById('llm-mode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function currentScenario() {
  const el = document.getElementById('scenario-select');
  return el && el.value ? el.value : 'drifted';
}
function currentInject() {
  const el = document.getElementById('inject-select');
  return el && el.value ? el.value : null;
}
function ms(n) {
  if (typeof n !== 'number') return '';
  return n >= 1000 ? (n / 1000).toFixed(1) + ' s' : n + ' ms';
}

/* ---------- escaping + highlighting ---------- */

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

const KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while',
  'new', 'throw', 'require', 'module', 'exports', 'async', 'await', 'typeof',
  'instanceof', 'of', 'in', 'true', 'false', 'null', 'this', 'try', 'catch',
]);

function highlightLine(line) {
  const re =
    /(\/\/.*$)|('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)|\b(\d+(?:\.\d+)?)\b|([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(line)) !== null) {
    out += escapeHtml(line.slice(last, m.index));
    if (m[1]) out += '<span class="tok-com">' + escapeHtml(m[1]) + '</span>';
    else if (m[2]) out += '<span class="tok-str">' + escapeHtml(m[2]) + '</span>';
    else if (m[3]) out += '<span class="tok-num">' + escapeHtml(m[3]) + '</span>';
    else if (m[4]) {
      const w = m[4];
      if (KEYWORDS.has(w)) out += '<span class="tok-key">' + escapeHtml(w) + '</span>';
      else if (/^\s*\(/.test(line.slice(re.lastIndex))) out += '<span class="tok-fn">' + escapeHtml(w) + '</span>';
      else out += escapeHtml(w);
    }
    last = re.lastIndex;
  }
  return out + escapeHtml(line.slice(last));
}

// Fold runs of unchanged lines. Every added/removed line is always kept.
function compactDiff(rows, context) {
  context = context || 3;
  const keep = new Array(rows.length).fill(false);
  rows.forEach((r, i) => {
    if (r.type !== 'context') {
      for (let j = Math.max(0, i - context); j <= Math.min(rows.length - 1, i + context); j++) keep[j] = true;
    }
  });
  const out = [];
  let skipped = 0;
  for (let i = 0; i < rows.length; i++) {
    if (keep[i]) {
      if (skipped) { out.push({ type: 'gap', count: skipped }); skipped = 0; }
      out.push(rows[i]);
    } else skipped++;
  }
  if (skipped) out.push({ type: 'gap', count: skipped });
  return out;
}

function renderDiff(rows) {
  return compactDiff(rows, 3)
    .map((r) => {
      if (r.type === 'gap') {
        return '<div class="diff-gap">' + r.count + ' unchanged line' + (r.count === 1 ? '' : 's') + '</div>';
      }
      const cls = r.type === 'add' ? 'diff-add' : r.type === 'del' ? 'diff-del' : '';
      const g = r.type === 'add' ? '+' : r.type === 'del' ? '-' : ' ';
      return '<div class="diff-row ' + cls + '"><span class="diff-gutter">' + g +
        '</span><span class="diff-text">' + highlightLine(r.text) + '</span></div>';
    })
    .join('');
}

function highlightJson(json) {
  return json.split('\n').map((line) => {
    let h = escapeHtml(line).replace(/"(?:[^"\\]|\\.)*"/g, (m) => '<span class="tok-str">' + m + '</span>');
    h = h.replace(/\b(true|false|null)\b/g, '<span class="tok-key">$1</span>');
    return '<div class="diff-row"><span class="diff-text">' + h + '</span></div>';
  }).join('');
}

/* ---------- stage shell ---------- */

async function addStage(num, title, buildBody, activeMs) {
  const el = document.createElement('div');
  el.className = 'stage';
  el.innerHTML =
    '<div class="stage-head"><div class="stage-num">' + num + '</div>' +
    '<h3 class="stage-title">' + title + '</h3>' +
    '<div class="stage-status"><span class="spinner"></span></div></div>' +
    '<div class="holder"></div>';
  pipelineEl.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  await sleep(activeMs || 700);
  el.querySelector('.holder').innerHTML = buildBody();
  el.querySelector('.stage-status').innerHTML = '<span class="check-mark">&#10003;</span>';
  return el;
}

/* ---------- stage bodies ---------- */

function detectBody(d) {
  return (
    '<div class="stage-body">' +
    '<div class="kv"><div class="kv-k">Installed</div><div class="kv-v">' + escapeHtml(d.installed) + ' (pinned)</div></div>' +
    '<div class="kv"><div class="kv-k">Fix available in</div><div class="kv-v">' + escapeHtml(d.fixedIn) + '</div></div>' +
    '<div class="kv"><div class="kv-k">Upgrade path</div><div class="kv-v">None — pinned for compatibility</div></div>' +
    '<div class="note-line">No upgrade available. Handing off to the remediation agent.</div>' +
    '</div>'
  );
}

function locateBody(l) {
  if (l && l.available === false) {
    return (
      '<div class="stage-body">' +
      '<div class="kv"><div class="kv-k">Upstream patch</div>' +
      '<div class="kv-v">Not available</div></div>' +
      '<div class="note-line">' + escapeHtml(l.message) + '</div>' +
      '</div>'
    );
  }
  return (
    '<div class="stage-body">' +
    '<div class="code-caption"><span>archive-utils 3.13 &rarr; 3.14</span>' +
    '<span class="stat"><span class="plus">+' + l.stat.added + '</span> ' +
    '<span class="minus">&minus;' + l.stat.removed + '</span></span></div>' +
    '<div class="code">' + renderDiff(l.diff) + '</div>' +
    '</div>'
  );
}

/* ---------- ladder ---------- */

const RUNG_METHOD = {
  1: 'git cherry-pick',
  2: 'fuzzy patch (fuzz=3)',
  3: 'AI re-expression',
  4: 're-derive from scratch',
};

function rungRow(r) {
  const skipped = r.attempted === false || r.skipped;
  let badge;
  if (skipped) badge = '<span class="st st-idle">' + (r.level === 4 ? 'Not reached' : 'Not needed') + '</span>';
  else if (r.applied) badge = '<span class="st st-yes">Applied</span>';
  else badge = '<span class="st st-no">Not applied</span>';

  let model = '&mdash;';
  if ((r.level === 3 || r.level === 4) && r.attempted && r.applied) {
    model = r.usedLive ? escapeHtml(r.model || '') : 'fallback (no call)';
  }

  const why = skipped ? '' : escapeHtml(r.detail || (r.note || ''));
  return (
    '<tr' + (skipped ? ' class="dim"' : '') + '>' +
    '<td class="c-lvl">L' + r.level + '</td>' +
    '<td class="c-method">' + RUNG_METHOD[r.level] + '</td>' +
    '<td class="c-auto">yes</td>' +
    '<td class="c-model">' + model + '</td>' +
    '<td>' + badge + (why ? '<div class="rung-why">' + why + '</div>' : '') + '</td>' +
    '<td class="c-time">' + (skipped ? '' : ms(r.ms)) + '</td>' +
    '</tr>'
  );
}

function mismatchHtml(mm, level1) {
  if (!mm || !mm.anchor || (level1 && level1.applied)) return '';
  const col = (label, lines, keyLine) =>
    '<div class="mm-col"><div class="mm-label">' + label + '</div>' +
    lines.map((l) =>
      '<div class="mm-line' + (keyLine && l.trim() === keyLine.trim() ? ' key' : '') + '">' +
      escapeHtml(l) + '</div>').join('') + '</div>';
  return (
    '<details class="disclose"><summary>Patch context mismatch</summary>' +
    '<div class="mm">' +
    col('3.14 — context required', mm.expected, mm.anchor) +
    col('3.13 — actual', mm.actual, null) +
    '</div></details>'
  );
}

function transplantHtml(t) {
  if (!t) return '';
  const col = (cls, title, lines) =>
    '<div class="tp-col ' + cls + '"><div class="tp-title">' + title + '</div>' +
    (lines.length
      ? lines.map((l) => '<div class="tp-line">' + escapeHtml(l.trim()) + '</div>').join('')
      : '<div class="tp-line">&mdash;</div>') + '</div>';
  return (
    '<details class="disclose">' +
    '<summary>Transplant analysis &middot; ' + t.carried.length + ' carried, ' +
    t.notCarried.length + ' left, ' + t.preserved.length + ' preserved</summary>' +
    '<div class="tp">' +
    col('tp-carried', 'Carried from 3.14', t.carried) +
    col('tp-left', 'Left in 3.14', t.notCarried) +
    col('tp-kept', 'Kept from 3.13', t.preserved) +
    '</div>' +
    '<div class="tp-summary">' + escapeHtml(t.verdict.summary) + '</div>' +
    '</details>'
  );
}

function transparencyHtml(r) {
  let out = '';
  if (r.prompt) out += '<details class="disclose"><summary>Prompt</summary><pre>' + escapeHtml(r.prompt) + '</pre></details>';
  if (r.rawOutput) out += '<details class="disclose"><summary>Model response</summary><pre>' + escapeHtml(r.rawOutput) + '</pre></details>';
  return out;
}

function ladderBody(L, transplant, automation) {
  const rows = [L.level1, L.level2, L.level3, L.level4].map(rungRow).join('');
  return (
    '<div class="stage-body">' +
    '<table class="rungs"><thead><tr>' +
    '<th>Level</th><th>Method</th><th>Automated</th><th>Model</th>' +
    '<th>Result</th><th></th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table>' +
    mismatchHtml(L.level1.mismatch, L.level1) +
    (automation && automation.resolvedAt === 3 && transplant
      ? transplantHtml(transplant) : '') +
    transparencyHtml(L.level3) +
    transparencyHtml(L.level4) +
    '</div>'
  );
}

function vexBody(vex) {
  const st = vex.statements[0];
  const f = (k, v) => '<div><div class="vex-k">' + k + '</div><div class="vex-v">' + escapeHtml(v) + '</div></div>';
  return (
    '<div class="stage-body">' +
    '<div class="vex">' +
    f('Product', st.products[0]['@id']) +
    f('Vulnerability', st.vulnerability.name) +
    f('Status', st.status) +
    f('Author', vex.author) +
    '</div>' +
    '<details class="disclose"><summary>OpenVEX document</summary>' +
    '<div class="code" style="padding:8px 0">' + highlightJson(JSON.stringify(vex, null, 2)) + '</div>' +
    '</details></div>'
  );
}

/* ---------- verify ---------- */

async function verifyStage(num, v) {
  const el = document.createElement('div');
  el.className = 'stage';
  el.innerHTML =
    '<div class="stage-head"><div class="stage-num">' + num + '</div>' +
    '<h3 class="stage-title">Verify</h3>' +
    '<div class="stage-status"><span class="spinner"></span></div></div><div class="holder"></div>';
  pipelineEl.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  await sleep(800);

  const be = v.before.escaped;
  el.querySelector('.holder').innerHTML =
    '<div class="stage-body"><div class="verify">' +
    '<div class="vp ' + (be ? 'is-vuln' : 'is-safe') + '">' +
    '<div class="vp-label">Before patch</div>' +
    '<div class="vp-state"><span class="dot ' + (be ? 'dot-red' : 'dot-green') + '"></span>' +
    (be ? 'VULNERABLE' : 'SAFE') + '</div>' +
    '<div class="vp-desc">' + (be ? 'File escaped the extraction directory.' : 'Nothing escaped.') + '</div>' +
    '<div class="vp-meta">' + escapeHtml(v.before.payload || '../../ESCAPED.txt') + ' &middot; escaped=' + be + '</div>' +
    '</div>' +
    '<div class="vp pending" id="after-panel"><div class="vp-label">After patch</div>' +
    '<div class="vp-state"><span class="dot"></span>&mdash;</div></div>' +
    '</div>' +
    '<div class="foot-note">Exploit executed against the module on disk, in an isolated temporary sandbox.</div>' +
    '</div>';
  el.querySelector('.stage-status').innerHTML = '<span class="check-mark">&#10003;</span>';

  await sleep(1000);

  let bad, state, desc, meta;
  if (!v.compiled) {
    bad = true; state = 'COMPILE FAILED';
    desc = 'Generated code did not load.';
    meta = escapeHtml(String(v.loadError || ''));
  } else if (v.after && v.after.escaped) {
    bad = true; state = 'VULNERABLE';
    desc = 'The patch did not stop the traversal.';
    meta = 'escaped=true';
  } else {
    bad = false; state = 'BLOCKED';
    desc = 'Traversal rejected.';
    meta = (v.after && v.after.error ? escapeHtml(v.after.error) + ' &middot; ' : '') + 'escaped=false';
  }

  const after = el.querySelector('#after-panel');
  after.classList.remove('pending');
  after.classList.add(bad ? 'is-vuln' : 'is-safe', 'flip-in');
  after.innerHTML =
    '<div class="vp-label">After patch</div>' +
    '<div class="vp-state"><span class="dot ' + (bad ? 'dot-red' : 'dot-green') + '"></span>' + state + '</div>' +
    '<div class="vp-desc">' + desc + '</div>' +
    '<div class="vp-meta">' + meta + '</div>';
  await sleep(400);
}

/* ---------- pull request ---------- */

async function prStage(num, pr) {
  const checks = pr.checklist.map((c) =>
    '<li><span class="tick ' + (c.ok ? '' : 'bad') + '">' + (c.ok ? '&#10003;' : '&#10005;') +
    '</span><span>' + escapeHtml(c.label) + '</span></li>').join('');

  const body =
    '<div class="pr">' +
    '<div class="pr-head"><h3 class="pr-title">' + escapeHtml(pr.title) + '</h3>' +
    '<div class="pr-meta">' +
    '<span class="author-badge"><span class="bot"></span>' + escapeHtml(pr.author) + '</span>' +
    '<span>into</span><span class="branch">' + escapeHtml(pr.base) + '</span>' +
    '<span class="stat"><span class="plus">+' + pr.stat.added + '</span> ' +
    '<span class="minus">&minus;' + pr.stat.removed + '</span></span>' +
    '</div></div>' +
    '<ul class="checklist">' + checks + '</ul>' +
    '<div class="code">' + renderDiff(pr.diff) + '</div>' +
    '<div class="pr-gate">' +
    '<span class="gate-note">Requires human approval.</span>' +
    '<button id="reject-btn" class="btn btn-reject">Reject</button>' +
    '<button id="approve-btn" class="btn btn-approve">Approve &amp; merge</button>' +
    '</div></div>';

  const el = await addStage(num, 'Pull request', () => body, 700);
  const items = el.querySelectorAll('.checklist li');
  for (const li of items) { await sleep(180); li.classList.add('show'); }
  el.querySelector('#approve-btn').addEventListener('click', () => decide('approve', el));
  el.querySelector('#reject-btn').addEventListener('click', () => decide('reject', el));
}

async function decide(action, el) {
  el.querySelectorAll('.pr-gate .btn').forEach((b) => (b.disabled = true));
  let d;
  try {
    const res = await fetch(action === 'approve' ? '/api/approve' : '/api/reject', { method: 'POST' });
    d = await res.json();
  } catch (e) {
    d = { message: 'Request failed: ' + e.message };
  }
  outcomeEl.hidden = false;
  outcomeEl.className = 'outcome ' + (action === 'approve' ? 'outcome-ok' : 'outcome-no');
  let html = '<div>' + escapeHtml(d.message || '') + '</div>';
  if (d.pullRequest && d.pullRequest.url) {
    html += '<a class="pr-link" href="' + escapeHtml(d.pullRequest.url) + '" target="_blank" rel="noopener">' +
      'Pull request #' + escapeHtml(String(d.pullRequest.number)) + ' &rarr;</a>' +
      '<div class="outcome-sub"><code>' + escapeHtml(d.pullRequest.branch) + '</code></div>';
  } else if (d.githubError) {
    html += '<div class="outcome-sub">GitHub: ' + escapeHtml(d.githubError) + '</div>';
  }
  outcomeEl.innerHTML = html;
  outcomeEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function showFailure(v) {
  let reason;
  if (!v.compiled) reason = 'Generated code failed to compile.';
  else if (!v.exploitBlocked) reason = 'The patch did not block the exploit.';
  else if (!v.unrelatedUntouched) reason = 'Unrelated code or the function signature was altered.';
  else reason = 'One or more verification checks failed.';
  const el = document.createElement('div');
  el.className = 'stage show';
  el.innerHTML = '<div class="fail-banner"><strong>Verification failed — nothing shipped.</strong>' +
    escapeHtml(reason) + '</div>';
  pipelineEl.appendChild(el);
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/* ---------- run ---------- */

async function runPipeline() {
  runBtn.disabled = true;
  runBtn.textContent = 'Running';
  pipelineEl.hidden = false;
  pipelineEl.innerHTML = '';
  outcomeEl.hidden = true;

  let data;
  try {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ inject: currentInject(), scenario: currentScenario() }),
    });
    data = await res.json();
  } catch (e) {
    pipelineEl.innerHTML = '<div class="fail-banner"><strong>Could not reach the server.</strong>' + escapeHtml(e.message) + '</div>';
    runBtn.disabled = false; runBtn.textContent = 'Run remediation';
    return;
  }
  if (!data.ok) {
    pipelineEl.innerHTML = '<div class="fail-banner"><strong>Pipeline error.</strong>' + escapeHtml(data.error || '') + '</div>';
    runBtn.disabled = false; runBtn.textContent = 'Run remediation';
    return;
  }

  if (data.injected) {
    const labels = { compile: 'syntax error', ineffective: 'guard removed', unrelated: 'unrelated code touched' };
    const b = document.createElement('div');
    b.className = 'inject-note';
    b.textContent = 'Fault injected: ' + (labels[data.injected] || data.injected) + '.';
    pipelineEl.appendChild(b);
  }

  await addStage(1, 'Detect', () => detectBody(data.detect), 700);
  await addStage(2, 'Locate upstream fix', () => locateBody(data.locate), 700);
  await addStage(3, 'Backport ladder', () => ladderBody(data.ladder, data.transplant, data.automation), 900);
  await verifyStage(4, data.verify);

  if (!data.shippable) {
    showFailure(data.verify);
    runBtn.disabled = false;
    runBtn.textContent = 'Run remediation';
    return;
  }

  await addStage(5, 'VEX statement', () => vexBody(data.vex), 600);
  await prStage(6, data.pr);
  runBtn.textContent = 'Run remediation';
}

async function resetDemo() {
  resetBtn.disabled = true;
  try {
    await fetch('/api/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scenario: currentScenario() }),
    });
  } catch (e) { /* ignore */ }
  location.reload();
}

async function init() {
  let s;
  try {
    const res = await fetch('/api/state');
    s = await res.json();
  } catch (e) {
    document.getElementById('cve-summary').textContent = 'Could not load state: ' + e.message;
    return;
  }
  const b = s.brief;
  document.getElementById('cve-id').textContent = b.id;
  document.getElementById('cve-cwe').textContent = 'CWE-22';
  document.getElementById('cve-component').textContent = b.component;
  document.getElementById('cve-pinned').textContent = b.pinnedVersion;
  document.getElementById('cve-fixed').textContent = b.fixedVersion;
  document.getElementById('cve-summary').textContent = b.summary;

  const gh = s.github || { configured: false };
  const ghEl = document.getElementById('gh-status');
  if (gh.configured && gh.repo && gh.baseExists) {
    ghEl.className = 'gh-status on';
    ghEl.innerHTML = '<span class="gh-dot"></span><a href="' + escapeHtml(gh.url || '#') +
      '" target="_blank" rel="noopener">' + escapeHtml(gh.repo) + '</a>';
  } else {
    ghEl.className = 'gh-status';
    ghEl.innerHTML = '<span class="gh-dot"></span>' + escapeHtml(gh.configured ? (gh.message || '') : 'Local only');
  }

  llmModeEl.innerHTML = (s.llm.hasKey
    ? 'Level 3 uses <code>' + escapeHtml(s.llm.model) + '</code>.'
    : 'No API key — Level 3 uses the deterministic fallback.') +
    (s.componentPatched ? ' Component is patched; reset to replay.' : '');

  resetBtn.hidden = false;
  resetBtn.addEventListener('click', resetDemo);
  runBtn.addEventListener('click', runPipeline);

}

init();
