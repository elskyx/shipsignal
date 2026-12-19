/**
 * Normalises release-gate inputs for the action layer and the UI resolver.
 *
 * Callers can supply the cross-tool gate signals (see lib/scorecard.js)
 * in either of two shapes:
 *
 *   1. nested:  { gateSignals: { failingCiChecks: 1, ... } }
 *   2. flat:    { failingCiChecks: 1, ... }   (individual payload fields —
 *      this is how the manifest-declared action inputs arrive)
 *
 * A nested `gateSignals` object, when present, is the only source (the two
 * shapes are never merged). Only recognised fields are picked up, and only
 * when actually present, so the scorecard can tell "caller said 0" apart
 * from "caller said nothing".
 *
 * Returns `undefined` when no gate field was supplied at all — the safe
 * default: callers then compute the Jira-only report exactly as before.
 * Value validation (integer counts, boolean flag) stays in
 * lib/scorecard.js, the single source of truth, and its errors propagate.
 */

export const GATE_SIGNAL_FIELDS = Object.freeze([
  "blockerBugs",
  "securityFlags",
  "failingCiChecks",
  "unresolvedReviewThreads",
  "releaseNotesPresent",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function extractGateSignals(payload) {
  if (!isPlainObject(payload)) return undefined;

  let source = payload;
  if (payload.gateSignals !== undefined && payload.gateSignals !== null) {
    if (!isPlainObject(payload.gateSignals)) {
      throw new TypeError(
        "gateSignals must be an object with any of: " +
          `${GATE_SIGNAL_FIELDS.join(", ")}; got ` +
          (Array.isArray(payload.gateSignals)
            ? "an array"
            : typeof payload.gateSignals) +
          ".",
      );
    }
    source = payload.gateSignals;
  }

  const signals = {};
  for (const field of GATE_SIGNAL_FIELDS) {
    if (source[field] !== undefined) signals[field] = source[field];
  }
  return Object.keys(signals).length > 0 ? signals : undefined;
}
