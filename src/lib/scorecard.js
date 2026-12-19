/**
 * ShipSignal release-gate scorecard.
 *
 * Pure functions — no Forge, Jira, or Bitbucket dependencies — so the gate
 * logic can be unit-tested anywhere (see test/scorecard.test.mjs).
 *
 * Where lib/readiness.js scores the issues *inside* one Jira fixVersion,
 * this module scores the release candidate as a whole from normalised
 * signals that can come from several tools (Jira, Bitbucket pull requests,
 * CI, a security scanner, the release checklist). Callers count things;
 * this module turns the counts into one deterministic 0–100 score and a
 * GO / CAUTION / NO-GO verdict, with a per-factor audit trail.
 *
 * Input signals (all optional individually, counts are non-negative
 * integers):
 *   blockerBugs             open bugs at blocker/critical severity
 *   unresolvedReviewThreads PR review threads still requesting changes
 *   failingCiChecks         required CI checks failing on the candidate
 *   securityFlags           unresolved security flags (SAST / dependency
 *                           alerts at high severity or above)
 *   releaseNotesPresent     boolean — are release notes written?
 *
 * If no recognised signal is supplied at all, there is nothing to judge:
 * the report is UNKNOWN with a null score (mirrors computeReadiness on an
 * empty version).
 */

export const GATE_VERDICTS = Object.freeze({
  GO: "GO",
  CAUTION: "CAUTION",
  NO_GO: "NO-GO",
  UNKNOWN: "UNKNOWN",
});

/**
 * Scoring weights. The candidate starts at 100 and each factor deducts
 * points, capped per factor so no single category can dominate the score:
 *
 *   blockerBugs              25 pts each, cap 50 — a known blocker bug is
 *                            the strongest "do not ship" signal there is.
 *   securityFlags            20 pts each, cap 40 — shipping a known,
 *                            unresolved security issue puts users at risk.
 *   failingCiChecks          15 pts each, cap 30 — the candidate build
 *                            itself is not green.
 *   unresolvedReviewThreads   5 pts each, cap 15 — reviewers asked for
 *                            changes that nobody has addressed yet.
 *   releaseNotes missing     flat 10 pts — a communication/compliance
 *                            gap, not a code risk, so it is the cheapest
 *                            factor and never a hard gate on its own.
 *
 * Hard gates override the score (a release can look fine on points and
 * still be unshippable):
 *   - any open blocker/critical bug        -> NO-GO
 *   - any unresolved security flag         -> NO-GO
 *   - any failing required CI check        -> verdict capped at CAUTION
 *
 * Verdict thresholds (aligned with lib/readiness.js):
 *   score >= 80 -> GO, 50–79 -> CAUTION, < 50 -> NO-GO.
 */
export const GATE_WEIGHTS = Object.freeze({
  blockerBugs: Object.freeze({ pointsEach: 25, cap: 50 }),
  securityFlags: Object.freeze({ pointsEach: 20, cap: 40 }),
  failingCiChecks: Object.freeze({ pointsEach: 15, cap: 30 }),
  unresolvedReviewThreads: Object.freeze({ pointsEach: 5, cap: 15 }),
  releaseNotesMissing: Object.freeze({ flat: 10 }),
});

export const GO_THRESHOLD = 80;
export const CAUTION_THRESHOLD = 50;

const COUNT_FIELDS = [
  "blockerBugs",
  "securityFlags",
  "failingCiChecks",
  "unresolvedReviewThreads",
];

const FACTOR_LABELS = {
  blockerBugs: "Open blocker/critical bugs",
  securityFlags: "Unresolved security flags",
  failingCiChecks: "Failing required CI checks",
  unresolvedReviewThreads: "Unresolved review threads",
};

function readCount(signals, field) {
  const value = signals[field];
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new TypeError(`signals.${field} must be an integer count, got ${value}`);
  }
  if (value < 0) {
    throw new RangeError(`signals.${field} must not be negative, got ${value}`);
  }
  return value;
}

function hasAnySignal(signals) {
  if (signals === null || typeof signals !== "object") return false;
  return (
    COUNT_FIELDS.some((f) => signals[f] !== undefined) ||
    signals.releaseNotesPresent !== undefined
  );
}

/**
 * Evaluate the release gate for one candidate.
 *
 * @param {object} signals  Normalised signal counts (see module header).
 * @returns {{score: number|null, verdict: string, factors: Array,
 *   hardGates: string[], signals: object, note?: string}}
 */
export function evaluateReleaseGate(signals) {
  if (!hasAnySignal(signals)) {
    return {
      score: null,
      verdict: GATE_VERDICTS.UNKNOWN,
      factors: [],
      hardGates: [],
      signals: {},
      note: "No gate signals supplied. Provide at least one of: blockerBugs, securityFlags, failingCiChecks, unresolvedReviewThreads, releaseNotesPresent.",
    };
  }

  if (
    signals.releaseNotesPresent !== undefined &&
    typeof signals.releaseNotesPresent !== "boolean"
  ) {
    throw new TypeError(
      `signals.releaseNotesPresent must be a boolean, got ${signals.releaseNotesPresent}`,
    );
  }
  // Notes count as missing until a caller confirms they exist: an omitted
  // flag must not silently award the points.
  const releaseNotesPresent = signals.releaseNotesPresent ?? false;

  const factors = [];
  let totalDeduction = 0;
  for (const field of COUNT_FIELDS) {
    const count = readCount(signals, field);
    const { pointsEach, cap } = GATE_WEIGHTS[field];
    const raw = pointsEach * count;
    const deduction = Math.min(cap, raw);
    totalDeduction += deduction;
    factors.push({
      key: field,
      label: FACTOR_LABELS[field],
      count,
      pointsEach,
      cap,
      deduction,
      capped: raw > cap,
    });
  }
  const notesDeduction = releaseNotesPresent ? 0 : GATE_WEIGHTS.releaseNotesMissing.flat;
  totalDeduction += notesDeduction;
  factors.push({
    key: "releaseNotes",
    label: "Release notes",
    present: releaseNotesPresent,
    deduction: notesDeduction,
  });

  const score = Math.max(0, Math.min(100, 100 - totalDeduction));

  const counts = Object.fromEntries(factors.slice(0, COUNT_FIELDS.length).map((f) => [f.key, f.count]));
  const hardGates = [];
  if (counts.blockerBugs > 0) {
    hardGates.push(`${counts.blockerBugs} open blocker/critical bug(s)`);
  }
  if (counts.securityFlags > 0) {
    hardGates.push(`${counts.securityFlags} unresolved security flag(s)`);
  }

  let verdict;
  if (hardGates.length > 0 || score < CAUTION_THRESHOLD) {
    verdict = GATE_VERDICTS.NO_GO;
  } else if (score >= GO_THRESHOLD && counts.failingCiChecks === 0) {
    verdict = GATE_VERDICTS.GO;
  } else {
    verdict = GATE_VERDICTS.CAUTION;
  }

  return {
    score,
    verdict,
    factors,
    hardGates,
    signals: { ...counts, releaseNotesPresent },
  };
}

const VERDICT_SEVERITY = Object.freeze({
  [GATE_VERDICTS.UNKNOWN]: 0,
  [GATE_VERDICTS.GO]: 1,
  [GATE_VERDICTS.CAUTION]: 2,
  [GATE_VERDICTS.NO_GO]: 3,
});

/**
 * The more conservative of two verdicts (UNKNOWN never overrides a real
 * verdict). Used to merge the Jira readiness verdict with the gate verdict.
 */
export function moreConservativeVerdict(a, b) {
  const sa = VERDICT_SEVERITY[a] ?? 0;
  const sb = VERDICT_SEVERITY[b] ?? 0;
  return sa >= sb ? a : b;
}
