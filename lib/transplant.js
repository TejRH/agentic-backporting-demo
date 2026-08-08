'use strict';

const { lineDiff } = require('./diff');

// Normalise a line for comparison: collapse whitespace, drop trailing commas
// that differ only by formatting. We compare on trimmed text so that pure
// indentation differences do not count as a change.
function norm(line) {
  return line.trim().replace(/\s+/g, ' ');
}

function normSet(source) {
  return new Set(source.split('\n').map(norm).filter(Boolean));
}

/**
 * Transplant analysis.
 *
 * The upstream fix (v3.14) contains TWO kinds of change relative to the pinned
 * v3.13: the security change, and incidental drift (renamed variables,
 * reworded comments, a new version string). A correct backport must carry the
 * first and leave the second behind.
 *
 * This function measures which of the two actually happened, by comparing the
 * candidate patch against both source files. Nothing here is hardcoded — every
 * line below is derived from a real text comparison at runtime.
 *
 * Returns:
 *   carried    — upstream-added lines that DO appear in the patch (the fix)
 *   notCarried — upstream-added lines that do NOT appear (the drift, left behind)
 *   preserved  — v3.13 lines upstream replaced, that the patch KEPT (pinned idiom)
 *   verdict    — { adapted, copied, summary }
 */
function analyzeTransplant(vulnSource, fixedSource, patchSource) {
  const rows = lineDiff(vulnSource, fixedSource);
  const patchLines = normSet(patchSource);
  const vulnLines = normSet(vulnSource);

  const upstreamAdded = rows
    .filter((r) => r.type === 'add' && r.text.trim())
    .map((r) => r.text);
  const upstreamRemoved = rows
    .filter((r) => r.type === 'del' && r.text.trim())
    .map((r) => r.text);

  const carried = [];
  const notCarried = [];
  for (const line of upstreamAdded) {
    // A line only counts as "not carried" if it is genuinely absent AND was
    // not already present in the pinned source to begin with.
    if (patchLines.has(norm(line))) carried.push(line);
    else if (!vulnLines.has(norm(line))) notCarried.push(line);
  }

  const preserved = [];
  for (const line of upstreamRemoved) {
    if (patchLines.has(norm(line))) preserved.push(line);
  }

  const adapted = notCarried.length > 0 && preserved.length > 0;
  const copied = notCarried.length === 0 && preserved.length === 0;

  let summary;
  if (adapted) {
    summary =
      'The patch carried ' + carried.length + ' upstream line(s) implementing '
      + 'the security fix, left ' + notCarried.length + ' upstream line(s) of '
      + 'incidental drift behind, and preserved ' + preserved.length
      + ' line(s) of pinned-version idiom. This is re-expression, not a copy — '
      + 'a verbatim copy of the upstream hunk would have brought the drift with it.';
  } else if (copied) {
    summary =
      'The patch matches the upstream text exactly, including incidental '
      + 'drift. That is a copy, not a backport.';
  } else {
    summary =
      'Partial adaptation: ' + carried.length + ' upstream line(s) carried, '
      + notCarried.length + ' left behind, ' + preserved.length
      + ' pinned line(s) preserved.';
  }

  return { carried, notCarried, preserved, verdict: { adapted, copied, summary } };
}

/**
 * Cherry-pick mismatch detail, for showing WHY Level 1 fails rather than just
 * asserting it. Locates the guard in the upstream file, takes the line the
 * hunk must anchor against, and reports what is actually at the corresponding
 * place in the pinned file.
 *
 * Returns { anchor, found, expected: [...], actual: [...] } where `expected`
 * is the upstream context the patch tool requires and `actual` is what the
 * pinned file really contains there.
 */
function cherryPickMismatch(vulnSource, fixedSource) {
  const fixedLines = fixedSource.split('\n');
  const vulnLines = vulnSource.split('\n');

  // Find the new helper name(s) introduced upstream.
  const fnRe = /^function\s+([A-Za-z0-9_]+)\s*\(/gm;
  const fixedFns = new Set();
  const vulnFns = new Set();
  let m;
  while ((m = fnRe.exec(fixedSource)) !== null) fixedFns.add(m[1]);
  fnRe.lastIndex = 0;
  while ((m = fnRe.exec(vulnSource)) !== null) vulnFns.add(m[1]);
  const helpers = [...fixedFns].filter((f) => !vulnFns.has(f));

  // Locate the guard call site upstream.
  let guardStart = -1;
  for (let i = 0; i < fixedLines.length; i++) {
    const t = fixedLines[i].trim();
    if (t.startsWith('if (!') && helpers.some((h) => t.includes(h + '('))) {
      guardStart = i;
      break;
    }
  }
  if (guardStart === -1) {
    return { anchor: null, found: true, expected: [], actual: [] };
  }

  // Walk to the end of the guard block.
  let guardEnd = guardStart;
  for (let i = guardStart + 1; i < fixedLines.length; i++) {
    guardEnd = i;
    if (fixedLines[i].trim() === '}') break;
  }

  // The trailing context the hunk needs: the next few non-empty upstream lines.
  const expected = [];
  for (let i = guardEnd + 1; i < fixedLines.length && expected.length < 3; i++) {
    if (fixedLines[i].trim()) expected.push(fixedLines[i]);
  }
  const anchor = expected[0] || null;

  // Where the pinned file would have to accept it: find the analogous spot,
  // the first line after the entry handler opens.
  let vulnAt = -1;
  for (let i = 0; i < vulnLines.length; i++) {
    if (vulnLines[i].includes(".on('entry'")) {
      vulnAt = i;
      break;
    }
  }
  const actual = [];
  if (vulnAt !== -1) {
    for (let i = vulnAt + 1; i < vulnLines.length && actual.length < 3; i++) {
      if (vulnLines[i].trim()) actual.push(vulnLines[i]);
    }
  }

  const normVuln = normSet(vulnSource);
  const found = anchor !== null && normVuln.has(norm(anchor));

  return { anchor, found, expected, actual, helpers };
}

module.exports = { analyzeTransplant, cherryPickMismatch };
