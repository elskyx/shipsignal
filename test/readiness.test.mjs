import assert from "node:assert/strict";
import test from "node:test";
import {
  computeReadiness,
  formatBrief,
  unresolvedBlockingKeys,
} from "../src/lib/readiness.js";

const NOW = Date.parse("2026-12-03T00:00:00.000Z");
const daysAgo = (d) => new Date(NOW - d * 24 * 60 * 60 * 1000).toISOString();

function issue(key, overrides = {}) {
  const {
    statusKey = "done",
    statusName = "Done",
    priority = "Medium",
    type = "Story",
    updatedDaysAgo = 1,
    issuelinks = [],
    assignee = "Ada",
  } = overrides;
  return {
    key,
    fields: {
      summary: `Issue ${key}`,
      status: { name: statusName, statusCategory: { key: statusKey } },
      priority: { name: priority },
      issuetype: { name: type },
      assignee: assignee ? { displayName: assignee } : null,
      updated: daysAgo(updatedDaysAgo),
      issuelinks,
      fixVersions: [{ name: "2.4.0" }],
    },
  };
}

function blockedByLink(blockerKey, blockerDone = false) {
  return {
    type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
    inwardIssue: {
      key: blockerKey,
      fields: {
        summary: `Blocker ${blockerKey}`,
        status: {
          name: blockerDone ? "Done" : "In Progress",
          statusCategory: { key: blockerDone ? "done" : "indeterminate" },
        },
        priority: { name: "High" },
      },
    },
  };
}

test("empty version -> UNKNOWN, null score", () => {
  const r = computeReadiness([], { now: NOW });
  assert.equal(r.verdict, "UNKNOWN");
  assert.equal(r.score, null);
  assert.equal(r.totalIssues, 0);
});

test("all done, no risks -> 100 and GO", () => {
  const issues = [issue("SHIP-1"), issue("SHIP-2"), issue("SHIP-3")];
  const r = computeReadiness(issues, { now: NOW });
  assert.equal(r.score, 100);
  assert.equal(r.verdict, "GO");
  assert.equal(r.blockers.length, 0);
});

test("half done, no risks -> 70 and CAUTION", () => {
  const issues = [
    issue("SHIP-1"),
    issue("SHIP-2"),
    issue("SHIP-3", { statusKey: "indeterminate", statusName: "In Progress" }),
    issue("SHIP-4", { statusKey: "new", statusName: "To Do" }),
  ];
  const r = computeReadiness(issues, { now: NOW });
  assert.equal(r.score, 70);
  assert.equal(r.verdict, "CAUTION");
});

test("open Highest-priority issue forces NO-GO even at a high score", () => {
  const issues = [
    issue("SHIP-1"),
    issue("SHIP-2"),
    issue("SHIP-3", {
      statusKey: "indeterminate",
      statusName: "In Progress",
      priority: "Highest",
      type: "Bug",
    }),
  ];
  const r = computeReadiness(issues, { now: NOW });
  assert.equal(r.blockers.length, 1);
  assert.equal(r.openHighBugs.length, 1);
  assert.equal(r.verdict, "NO-GO");
});

test("unresolved blocked-by link makes an issue a blocker; resolved does not", () => {
  const blocked = issue("SHIP-5", {
    statusKey: "indeterminate",
    statusName: "In Progress",
    issuelinks: [blockedByLink("SHIP-9")],
  });
  assert.deepEqual(unresolvedBlockingKeys(blocked), ["SHIP-9"]);

  const unblocked = issue("SHIP-6", {
    statusKey: "indeterminate",
    statusName: "In Progress",
    issuelinks: [blockedByLink("SHIP-9", true)],
  });
  assert.deepEqual(unresolvedBlockingKeys(unblocked), []);

  const r = computeReadiness([issue("SHIP-1"), blocked, unblocked], { now: NOW });
  assert.deepEqual(
    r.blockers.map((b) => b.key),
    ["SHIP-5"],
  );
});

test("stale open issues are listed with days stale; done issues are not stale", () => {
  const stale = issue("SHIP-7", {
    statusKey: "new",
    statusName: "To Do",
    updatedDaysAgo: 12,
  });
  const doneOld = issue("SHIP-8", { updatedDaysAgo: 30 });
  const r = computeReadiness([stale, doneOld], { now: NOW, staleDays: 7 });
  assert.deepEqual(
    r.staleIssues.map((s) => [s.key, s.daysStale]),
    [["SHIP-7", 12]],
  );
});

test("brief mentions verdict, progress, and blocker keys", () => {
  const issues = [
    issue("SHIP-1"),
    issue("SHIP-3", {
      statusKey: "indeterminate",
      statusName: "In Progress",
      priority: "Highest",
    }),
  ];
  const r = computeReadiness(issues, { now: NOW });
  const brief = formatBrief(r, "SHIP", "2.4.0");
  assert.match(brief, /NO-GO/);
  assert.match(brief, /1\/2 issues done/);
  assert.match(brief, /SHIP-3/);
});

test("brief renders the gate section: score line, costing factors, hard-gate holds", () => {
  const issues = [issue("SHIP-1")];

  const gated = computeReadiness(issues, {
    now: NOW,
    gateSignals: { failingCiChecks: 1, releaseNotesPresent: true },
  });
  const brief = formatBrief(gated, "SHIP", "2.4.0");
  assert.match(brief, /Release gate: CAUTION \(score 85\/100\)/);
  assert.match(brief, /- Failing required CI checks: 1 \(-15 pts\)/);
  // Factors that cost nothing are not listed.
  assert.doesNotMatch(brief, /Unresolved review threads/);

  const held = computeReadiness(issues, {
    now: NOW,
    gateSignals: { blockerBugs: 1, releaseNotesPresent: false },
  });
  const heldBrief = formatBrief(held, "SHIP", "2.4.0");
  assert.match(heldBrief, /Release gate: NO-GO \(score 65\/100\)/);
  assert.match(heldBrief, /- Release notes: missing \(-10 pts\)/);
  assert.match(heldBrief, /Release gate holds: 1 open blocker\/critical bug\(s\)\./);
});

test("brief renders an UNKNOWN gate as one explanatory line", () => {
  const r = computeReadiness([issue("SHIP-1")], { now: NOW, gateSignals: {} });
  assert.equal(r.gate.verdict, "UNKNOWN");
  // UNKNOWN never overrides the Jira verdict.
  assert.equal(r.verdict, "GO");
  const brief = formatBrief(r, "SHIP", "2.4.0");
  assert.match(brief, /Release gate: UNKNOWN — No gate signals supplied/);
});
