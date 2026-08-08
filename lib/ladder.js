'use strict';

const { computeHunks, applyHunks } = require('./patch');

// ---------------------------------------------------------------------------
// THE BACKPORT LADDER
//
// Every rung is automated. The agent attempts each in order and stops at the
// first that produces a patch.
//
// Levels 1 and 2 are general patch operations built on lib/patch.js. They know
// nothing about this particular vulnerability — they compute the difference
// between two versions of a file and try to transplant it into a third. Give
// them any pair of files and they will do the same thing.
//
//   Level 1 — context must match exactly. This is what cherry-pick requires.
//   Level 2 — whitespace-insensitive, tolerates fuzz, re-indents. This is
//             what `patch --fuzz` does.
// ---------------------------------------------------------------------------

function summarise(result) {
  const failed = result.results.filter((r) => !r.applied);
  if (!failed.length) return 'All hunks applied.';
  const first = failed[0];
  return result.appliedCount + ' of ' + result.hunkCount
    + ' hunks applied. ' + first.detail;
}

/**
 * LEVEL 1 — cherry-pick.
 * Exact context match, no fuzz, no whitespace tolerance.
 */
function attemptCherryPick(vulnSource, fixedSource, parentSource) {
  // Hunks come from the upstream commit: parent -> fixed. That is what a
  // cherry-pick carries, and its context lines belong to the upstream tree.
  const base = parentSource || vulnSource;
  const hunks = computeHunks(base, fixedSource, 3);
  const out = applyHunks(vulnSource, hunks, {
    fuzz: 0,
    loose: false,
    reindent: false,
  });

  return {
    level: 1,
    name: 'git cherry-pick',
    automated: true,
    requiresAi: false,
    applied: out.applied,
    source: out.source,
    hunks: out.hunkCount,
    detail: out.applied
      ? 'Applied cleanly. All ' + out.hunkCount + ' hunks matched exactly.'
      : summarise(out),
  };
}

/**
 * LEVEL 2 — fuzzy patch.
 * Normalises whitespace, drops up to 2 lines of context per end, and
 * re-indents inserted lines to suit the target.
 */
function attemptFuzzy(vulnSource, fixedSource, parentSource) {
  const base = parentSource || vulnSource;
  const hunks = computeHunks(base, fixedSource, 3);
  const out = applyHunks(vulnSource, hunks, {
    fuzz: 2,
    loose: true,
    reindent: true,
  });

  return {
    level: 2,
    name: 'fuzzy patch (fuzz=2)',
    automated: true,
    requiresAi: false,
    applied: out.applied,
    source: out.source,
    hunks: out.hunkCount,
    detail: out.applied
      ? 'Applied with fuzz. All ' + out.hunkCount
        + ' hunks placed after whitespace normalisation.'
      : summarise(out),
  };
}

module.exports = { attemptCherryPick, attemptFuzzy };
