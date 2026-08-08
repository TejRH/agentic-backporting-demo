'use strict';

const fs = require('fs');
const path = require('path');
const { runExploit } = require('./exploit');

const PINNED_DESCRIBE = 'archive-utils v3.13 (pinned)';
const DESCRIBE_BLOCK =
  'function describe() {\n  return \'archive-utils v3.13 (pinned)\';\n}';

// Load a candidate module from source text in an isolated way: write it to a
// scratch file, bust the require cache, and require it inside a try/catch.
// Returns { ok, mod, error }.
function loadCandidate(sourceText) {
  const candidatePath = path.join(__dirname, '.candidate.js');
  try {
    fs.writeFileSync(candidatePath, sourceText);
    delete require.cache[require.resolve(candidatePath)];
    const mod = require(candidatePath);
    return { ok: true, mod, path: candidatePath };
  } catch (err) {
    return { ok: false, error: err.message || String(err), path: candidatePath };
  }
}

/**
 * Verify a candidate patch.
 *
 * Always runs the real exploit against the pristine vulnerable extractor
 * (the "before" state) so the demo always shows a genuine escape. Then loads
 * the candidate; if it fails to load/compile, verification halts with
 * compiled:false and nothing is shipped. Otherwise runs the exact same
 * exploit against the candidate (the "after" state) and checks integrity.
 *
 * Returns a structured result the UI and PR gate consume.
 */
async function verifyCandidate(vulnerableExtractFn, candidateSource) {
  // BEFORE: genuine exploit against the known-vulnerable code.
  const before = await runExploit(vulnerableExtractFn);

  const load = loadCandidate(candidateSource);
  if (!load.ok) {
    return {
      compiled: false,
      loadError: load.error,
      before,
      after: null,
      signatureUnchanged: false,
      unrelatedUntouched: false,
      exploitBlocked: false,
      passed: false,
    };
  }

  const mod = load.mod;

  // Integrity checks.
  const signatureUnchanged =
    typeof mod.extract === 'function' &&
    mod.extract.length === 2 &&
    typeof mod.describe === 'function';

  let describeOk = false;
  try {
    describeOk = mod.describe() === PINNED_DESCRIBE;
  } catch (_) {
    describeOk = false;
  }
  // Integrity: describe() must still be present and unchanged in substance.
  // Compared with whitespace normalised, so that a legitimately re-indented
  // file is not failed for indentation alone — the text must still match.
  const squash = (s) => s.replace(/\s+/g, ' ').trim();
  const unrelatedUntouched =
    describeOk && squash(candidateSource).includes(squash(DESCRIBE_BLOCK));

  // AFTER: the exact same exploit against the candidate.
  let after = { escaped: true, error: 'candidate extract() is not callable' };
  if (signatureUnchanged) {
    after = await runExploit(mod.extract);
  }

  const exploitBlocked = before.escaped === true && after.escaped === false;
  const passed =
    load.ok && signatureUnchanged && unrelatedUntouched && exploitBlocked;

  return {
    compiled: true,
    loadError: null,
    before,
    after,
    signatureUnchanged,
    unrelatedUntouched,
    exploitBlocked,
    passed,
  };
}

module.exports = { verifyCandidate, PINNED_DESCRIBE };
