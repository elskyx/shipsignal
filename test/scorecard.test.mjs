import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateReleaseGate,
  moreConservativeVerdict,
  GATE_WEIGHTS,
} from "../src/lib/scorecard.js";
import { computeReadiness } from "../src/lib/readiness.js";

const ALL_CLEAR = {
  blockerBugs: 0,
  securityFlags: 0,
  failingCiChecks: 0,
  unresolvedReviewThreads: 0,
  releaseNotesPresent: true,
};

test("no signals at all -> UNKNOWN, null score", () => {
  for (const input of [undefined, null, {}, { unrelated: 3 }]) {
    const r = evaluateReleaseGate(input);
    assert.equal(r.verdict, "UNKNOWN");
    assert.equal(r.score, null);
    assert.match(r.note, /No gate signals/);
  }
});

test("all clear -> 100 and GO, zero deductions", () => {
  const r = evaluateReleaseGate(ALL_CLEAR);
  assert.equal(r.score, 100);
  assert.equal(r.verdict, "GO");
  assert.deepEqual(r.hardGates, []);
  assert.ok(r.factors.every((f) => f.deduction === 0));
});

test("all-blocked -> score floors at 0, NO-GO, every count factor capped", () => {
  const r = evaluateReleaseGate({
    blockerBugs: 10,
    securityFlags: 10,
    failingCiChecks: 10,
    unresolvedReviewThreads: 10,
    releaseNotesPresent: false,
  });
  assert.equal(r.score, 0);
  assert.equal(r.verdict, "NO-GO");
  const byKey = Object.fromEntries(r.factors.map((f) => [f.key, f]));
  assert.equal(byKey.blockerBugs.deduction, GATE_WEIGHTS.blockerBugs.cap);
  assert.equal(byKey.securityFlags.deduction, GATE_WEIGHTS.securityFlags.cap);
  assert.equal(byKey.failingCiChecks.deduction, GATE_WEIGHTS.failingCiChecks.cap);
  assert.equal(
    byKey.unresolvedReviewThreads.deduction,
    GATE_WEIGHTS.unresolvedReviewThreads.cap,
  );
  assert.ok(r.factors.filter((f) => f.count !== undefined).every((f) => f.capped));
  assert.equal(r.hardGates.length, 2);
});

test("boundary: score exactly 80 with green CI -> GO", () => {
  // 2 review threads (10) + missing notes (10) = 20 deducted.
  const r = evaluateReleaseGate({ unresolvedReviewThreads: 2, releaseNotesPresent: false });
  assert.equal(r.score, 80);
  assert.equal(r.verdict, "GO");
});

test("boundary: score 75 -> CAUTION", () => {
  // 3 review threads (15) + missing notes (10) = 25 deducted.
  const r = evaluateReleaseGate({ unresolvedReviewThreads: 3, releaseNotesPresent: false });
  assert.equal(r.score, 75);
  assert.equal(r.verdict, "CAUTION");
});

test("boundary: score exactly 50 -> CAUTION, not NO-GO", () => {
  // 2 failing CI checks (30) + 2 review threads (10) + missing notes (10).
  const r = evaluateReleaseGate({
    failingCiChecks: 2,
    unresolvedReviewThreads: 2,
    releaseNotesPresent: false,
  });
  assert.equal(r.score, 50);
  assert.equal(r.verdict, "CAUTION");
  assert.deepEqual(r.hardGates, []);
});

test("score below 50 -> NO-GO on points alone, no hard gates", () => {
  // 2 failing CI checks (30) + threads capped (15) + missing notes (10) = 55.
  const r = evaluateReleaseGate({
    failingCiChecks: 2,
    unresolvedReviewThreads: 4,
    releaseNotesPresent: false,
  });
  assert.equal(r.score, 45);
  assert.equal(r.verdict, "NO-GO");
  assert.deepEqual(r.hardGates, []);
});

test("hard gate: one blocker bug forces NO-GO despite a passing score", () => {
  const r = evaluateReleaseGate({ blockerBugs: 1, releaseNotesPresent: true });
  assert.equal(r.score, 75);
  assert.equal(r.verdict, "NO-GO");
  assert.deepEqual(r.hardGates, ["1 open blocker/critical bug(s)"]);
});

test("hard gate: one security flag forces NO-GO at score 80", () => {
  const r = evaluateReleaseGate({ securityFlags: 1, releaseNotesPresent: true });
  assert.equal(r.score, 80);
  assert.equal(r.verdict, "NO-GO");
  assert.deepEqual(r.hardGates, ["1 unresolved security flag(s)"]);
});

test("failing CI caps the verdict at CAUTION even above the GO threshold", () => {
  const r = evaluateReleaseGate({ failingCiChecks: 1, releaseNotesPresent: true });
  assert.equal(r.score, 85);
  assert.equal(r.verdict, "CAUTION");
});

test("per-factor cap: 5 blocker bugs deduct the cap, not 5x the weight", () => {
  const r = evaluateReleaseGate({ blockerBugs: 5, releaseNotesPresent: true });
  const factor = r.factors.find((f) => f.key === "blockerBugs");
  assert.equal(factor.deduction, GATE_WEIGHTS.blockerBugs.cap);
  assert.equal(factor.capped, true);
  assert.equal(r.score, 100 - GATE_WEIGHTS.blockerBugs.cap);
});

test("omitted releaseNotesPresent counts as missing (no free points)", () => {
  const r = evaluateReleaseGate({ blockerBugs: 0 });
  assert.equal(r.signals.releaseNotesPresent, false);
  assert.equal(r.score, 90);
  assert.equal(r.verdict, "GO");
});

test("invalid signals are rejected, not silently scored", () => {
  assert.throws(() => evaluateReleaseGate({ blockerBugs: -1 }), RangeError);
  assert.throws(() => evaluateReleaseGate({ failingCiChecks: 1.5 }), TypeError);
  assert.throws(() => evaluateReleaseGate({ securityFlags: "2" }), TypeError);
  assert.throws(() => evaluateReleaseGate({ releaseNotesPresent: "yes" }), TypeError);
});

test("moreConservativeVerdict picks the stricter verdict; UNKNOWN never wins", () => {
  assert.equal(moreConservativeVerdict("GO", "CAUTION"), "CAUTION");
  assert.equal(moreConservativeVerdict("CAUTION", "NO-GO"), "NO-GO");
  assert.equal(moreConservativeVerdict("UNKNOWN", "GO"), "GO");
  assert.equal(moreConservativeVerdict("GO", "UNKNOWN"), "GO");
});

test("integration: gate signals merge into computeReadiness conservatively", () => {
  const NOW = Date.parse("2026-12-03T00:00:00.000Z");
  const doneIssue = {
    key: "SHIP-1",
    fields: {
      summary: "Done work",
      status: { name: "Done", statusCategory: { key: "done" } },
      priority: { name: "Medium" },
      issuetype: { name: "Story" },
      assignee: { displayName: "Ada" },
      updated: new Date(NOW - 24 * 60 * 60 * 1000).toISOString(),
      issuelinks: [],
    },
  };

  const withoutGate = computeReadiness([doneIssue], { now: NOW });
  assert.equal(withoutGate.verdict, "GO");
  assert.equal(withoutGate.gate, undefined);

  const withGate = computeReadiness([doneIssue], {
    now: NOW,
    gateSignals: { failingCiChecks: 1, releaseNotesPresent: true },
  });
  assert.equal(withGate.gate.score, 85);
  assert.equal(withGate.gate.verdict, "CAUTION");
  // Jira side says GO, the red CI check pulls the merged verdict to CAUTION.
  assert.equal(withGate.verdict, "CAUTION");
  assert.equal(withGate.score, 100);
});
