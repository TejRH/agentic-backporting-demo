'use strict';

const { lineDiff } = require('./diff');

// ---------------------------------------------------------------------------
// PATCH APPLICATION
//
// This is a general implementation of what `git apply` and `patch` do. It
// derives hunks from the difference between two versions of a file, then tries
// to apply those hunks to a third file — the pinned one.
//
// Nothing here knows anything about path traversal, guard clauses, or helper
// functions. Give it any two versions of any text file and it will compute the
// change and attempt to transplant it.
//
// Two modes:
//   Level 1 — context must match byte for byte. This is cherry-pick.
//   Level 2 — whitespace-insensitive matching, tolerated context mismatch
//             (fuzz), and re-indentation of inserted lines. This is
//             `patch --fuzz`.
// ---------------------------------------------------------------------------

/**
 * Split the diff between two files into hunks: contiguous runs of change,
 * each padded with up to `context` unchanged lines on either side.
 *
 * Each hunk carries the lines it expects to find (context + removed) and the
 * lines it will write in their place (context + added).
 */
function computeHunks(oldText, newText, context) {
  const ctx = typeof context === 'number' ? context : 3;
  const rows = lineDiff(oldText, newText);

  // Mark rows to keep: every change, plus `ctx` unchanged rows around it.
  const keep = new Array(rows.length).fill(false);
  rows.forEach((r, i) => {
    if (r.type !== 'context') {
      for (let j = Math.max(0, i - ctx); j <= Math.min(rows.length - 1, i + ctx); j++) {
        keep[j] = true;
      }
    }
  });

  // Group consecutive kept rows into hunks.
  const hunks = [];
  let current = null;
  for (let i = 0; i < rows.length; i++) {
    if (keep[i]) {
      if (!current) current = { rows: [] };
      current.rows.push(rows[i]);
    } else if (current) {
      hunks.push(current);
      current = null;
    }
  }
  if (current) hunks.push(current);

  return hunks.map((h, idx) => ({
    index: idx,
    rows: h.rows,
    // What the hunk expects to find in the target.
    expect: h.rows.filter((r) => r.type !== 'add').map((r) => r.text),
    // What it writes in place of that.
    replace: h.rows.filter((r) => r.type !== 'del').map((r) => r.text),
    added: h.rows.filter((r) => r.type === 'add').length,
    removed: h.rows.filter((r) => r.type === 'del').length,
  })).filter((h) => h.added > 0 || h.removed > 0);
}

function norm(line) {
  return line.trim().replace(/\s+/g, ' ');
}

function indentOf(line) {
  const m = line.match(/^[ \t]*/);
  return m ? m[0] : '';
}

/**
 * Find where a sequence of lines occurs in the target.
 * Returns the index, or -1. With `loose`, compares whitespace-normalised.
 */
function findSequence(targetLines, seq, loose) {
  if (!seq.length) return -1;
  const cmp = loose
    ? (a, b) => norm(a) === norm(b)
    : (a, b) => a === b;

  const matches = [];
  for (let i = 0; i + seq.length <= targetLines.length; i++) {
    let ok = true;
    for (let j = 0; j < seq.length; j++) {
      if (!cmp(targetLines[i + j], seq[j])) { ok = false; break; }
    }
    if (ok) matches.push(i);
  }
  // Ambiguous placement is a failure, same as a real patch tool.
  if (matches.length !== 1) return matches.length === 0 ? -1 : -2;
  return matches[0];
}

/**
 * Re-indent a block from its own base indentation to a new base.
 * Used when the target file is formatted differently from upstream.
 */
function reindent(lines, fromBase, toBase) {
  if (fromBase === toBase) return lines.slice();
  return lines.map((l) => {
    if (!l.trim()) return '';
    const stripped = l.startsWith(fromBase) ? l.slice(fromBase.length) : l.replace(/^[ \t]*/, '');
    return toBase + stripped;
  });
}

/**
 * Apply hunks to a target file.
 *
 * options:
 *   fuzz       — how many context lines may be dropped from each end to find
 *                a match. 0 means exact, as cherry-pick requires.
 *   loose      — compare with whitespace normalised.
 *   reindent   — rewrite inserted lines to the target's indentation.
 *
 * Returns { applied, source, results[] } where results explains each hunk.
 */
function applyHunks(targetText, hunks, options) {
  const opts = options || {};
  const fuzz = opts.fuzz || 0;
  const loose = Boolean(opts.loose);
  const doReindent = Boolean(opts.reindent);

  let lines = targetText.split('\n');
  const results = [];
  let allApplied = true;

  // Apply from the bottom up so earlier indices stay valid.
  const ordered = hunks.slice().reverse();

  for (const h of ordered) {
    let placed = false;
    let detail = '';

    // Try progressively smaller context, as `patch --fuzz` does.
    for (let drop = 0; drop <= fuzz && !placed; drop++) {
      // Trim `drop` context lines from each end of the expectation.
      let expect = h.expect.slice();
      let replace = h.replace.slice();
      let trimmedFront = 0;

      for (let d = 0; d < drop; d++) {
        if (expect.length > 1 && replace.length > 1
            && expect[0] === replace[0]) {
          expect = expect.slice(1);
          replace = replace.slice(1);
          trimmedFront++;
        }
        if (expect.length > 1 && replace.length > 1
            && expect[expect.length - 1] === replace[replace.length - 1]) {
          expect = expect.slice(0, -1);
          replace = replace.slice(0, -1);
        }
      }

      const at = findSequence(lines, expect, loose);
      if (at === -2) {
        detail = 'context appears more than once — placement is ambiguous';
        break;
      }
      if (at === -1) continue;

      let toInsert = replace;
      if (doReindent && expect.length && lines[at] !== undefined) {
        const from = indentOf(expect[0]);
        const to = indentOf(lines[at]);
        toInsert = reindent(replace, from, to);
      }

      lines = lines.slice(0, at).concat(toInsert, lines.slice(at + expect.length));
      placed = true;
      detail = drop === 0
        ? 'applied with exact context'
        : 'applied with fuzz ' + drop;
    }

    if (!placed) {
      allApplied = false;
      if (!detail) {
        const anchor = (h.expect.find((l) => l.trim()) || '').trim();
        detail = 'no location matched. Hunk expects context '
          + JSON.stringify(anchor.slice(0, 60))
          + ', which is not present in the target.';
      }
    }

    results.push({
      index: h.index,
      applied: placed,
      detail,
      added: h.added,
      removed: h.removed,
    });
  }

  results.reverse();

  return {
    applied: allApplied,
    source: allApplied ? lines.join('\n') : null,
    results,
    hunkCount: hunks.length,
    appliedCount: results.filter((r) => r.applied).length,
  };
}

module.exports = { computeHunks, applyHunks, findSequence, reindent, norm };
