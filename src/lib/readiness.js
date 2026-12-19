/**
 * ShipSignal readiness engine.
 *
 * Pure functions — no Forge or Jira dependencies — so the scoring logic can
 * be unit-tested anywhere (see test/readiness.test.mjs) and reused by the
 * action handlers and the UI resolver.
 *
 * Input issues are Jira REST API issue objects with (at least) these fields:
 * summary, status { statusCategory { key } }, priority { name },
 * issuetype { name }, assignee { displayName } | null, updated (ISO string),
 * issuelinks[] { type { name, inward, outward }, inwardIssue?, outwardIssue? }.
 */

import { evaluateReleaseGate, moreConservativeVerdict } from "./scorecard.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export const VERDICTS = Object.freeze({
  GO: "GO",
  CAUTION: "CAUTION",
  NO_GO: "NO-GO",
  UNKNOWN: "UNKNOWN",
});

export function isDone(issue) {
  return issue?.fields?.status?.statusCategory?.key === "done";
}

export function priorityName(issue) {
  return issue?.fields?.priority?.name ?? "None";
}

export function assigneeName(issue) {
  return issue?.fields?.assignee?.displayName ?? "Unassigned";
}

/**
 * Keys of issues that block `issue` via an "is blocked by" link and are not
 * themselves done. In the Jira REST payload, a blocking link on the blocked
 * issue appears as a "Blocks" link with an `inwardIssue`.
 */
export function unresolvedBlockingKeys(issue) {
  const links = issue?.fields?.issuelinks ?? [];
  const keys = [];
  for (const link of links) {
    const inward = link?.inwardIssue;
    if (link?.type?.name === "Blocks" && inward) {
      const linkedDone =
        inward.fields?.status?.statusCategory?.key === "done";
      if (!linkedDone) keys.push(inward.key);
    }
  }
  return keys;
}

/**
 * An open issue counts as a release blocker when it cannot be worked around:
 * it is blocked by an unresolved issue, or it carries Highest priority.
 */
export function blockerReasons(issue) {
  if (isDone(issue)) return [];
  const reasons = [];
  const blockedBy = unresolvedBlockingKeys(issue);
  if (blockedBy.length > 0) {
    reasons.push(`Blocked by ${blockedBy.join(", ")}`);
  }
  if (priorityName(issue) === "Highest") {
    reasons.push("Highest priority and still open");
  }
  return reasons;
}

export function isHighPriorityBug(issue) {
  if (isDone(issue)) return false;
  const type = (issue?.fields?.issuetype?.name ?? "").toLowerCase();
  const priority = priorityName(issue);
  return type === "bug" && (priority === "Highest" || priority === "High");
}

export function daysSinceUpdate(issue, now) {
  const updated = Date.parse(issue?.fields?.updated ?? "");
  if (Number.isNaN(updated)) return 0;
  return Math.max(0, Math.floor((now - updated) / DAY_MS));
}

function summarise(issue, extra = {}) {
  return {
    key: issue.key,
    summary: issue?.fields?.summary ?? "",
    priority: priorityName(issue),
    status: issue?.fields?.status?.name ?? "Unknown",
    assignee: assigneeName(issue),
    ...extra,
  };
}

/**
 * Compute the readiness report for one fixVersion.
 *
 * @param {Array} issues  All issues in the version (any status).
 * @param {object} [options]
 * @param {number} [options.staleDays=7]  Open issues untouched this long are stale.
 * @param {number} [options.now]  Epoch ms "now" (injectable for tests).
 * @param {object} [options.gateSignals]  Cross-tool release-gate signals
 *   (see lib/scorecard.js). When supplied, the report gains a `gate`
 *   scorecard and the headline verdict becomes the more conservative of
 *   the Jira verdict and the gate verdict — red CI or an open blocker bug
 *   can hold a release back even when the version's issues look done.
 */
export function computeReadiness(issues, options = {}) {
  const staleDays = options.staleDays ?? 7;
  const now = options.now ?? Date.now();
  const list = Array.isArray(issues) ? issues : [];

  const totalIssues = list.length;
  const doneIssues = list.filter(isDone).length;
  const completionRatio = totalIssues === 0 ? 0 : doneIssues / totalIssues;

  const blockers = [];
  const staleIssues = [];
  const openHighBugs = [];

  for (const issue of list) {
    const reasons = blockerReasons(issue);
    if (reasons.length > 0) {
      blockers.push(
        summarise(issue, {
          reasons,
          blockedBy: unresolvedBlockingKeys(issue),
        }),
      );
    }
    if (!isDone(issue)) {
      const staleFor = daysSinceUpdate(issue, now);
      if (staleFor >= staleDays) {
        staleIssues.push(summarise(issue, { daysStale: staleFor }));
      }
      if (isHighPriorityBug(issue)) {
        openHighBugs.push(summarise(issue));
      }
    }
  }

  staleIssues.sort((a, b) => b.daysStale - a.daysStale);

  if (totalIssues === 0) {
    return {
      score: null,
      verdict: VERDICTS.UNKNOWN,
      totalIssues,
      doneIssues,
      completionRatio,
      blockers,
      staleIssues,
      openHighBugs,
      staleDays,
      generatedAt: new Date(now).toISOString(),
      note: "No issues found in this version. Check the project key and version name.",
    };
  }

  // Scoring: completion is worth up to 60 points, a clean risk profile the
  // remaining 40. Penalties are capped so one bad category cannot dominate.
  let score = Math.round(60 * completionRatio) + 40;
  score -= Math.min(30, 10 * blockers.length);
  score -= Math.min(10, 2 * staleIssues.length);
  score -= Math.min(10, 5 * openHighBugs.length);
  score = Math.max(0, Math.min(100, score));

  // Verdict: any open Highest-priority blocker forces NO-GO — a team should
  // not ship over its most severe open issue, whatever the score says.
  const hasHighestBlocker = blockers.some((b) => b.priority === "Highest");
  let verdict;
  if (score < 50 || hasHighestBlocker) {
    verdict = VERDICTS.NO_GO;
  } else if (score >= 80 && blockers.length === 0) {
    verdict = VERDICTS.GO;
  } else {
    verdict = VERDICTS.CAUTION;
  }

  // Optional cross-tool gate: merge conservatively so an external red
  // signal (failing CI, blocker bug, security flag) can only ever hold
  // the verdict back, never improve it.
  let gate;
  if (options.gateSignals !== undefined) {
    gate = evaluateReleaseGate(options.gateSignals);
    verdict = moreConservativeVerdict(verdict, gate.verdict);
  }

  return {
    score,
    verdict,
    totalIssues,
    doneIssues,
    completionRatio: Math.round(completionRatio * 1000) / 1000,
    blockers,
    staleIssues,
    openHighBugs,
    staleDays,
    ...(gate ? { gate } : {}),
    generatedAt: new Date(now).toISOString(),
  };
}

/**
 * The release-gate section of the brief: the gate's own verdict and score,
 * one line per factor that actually cost points, and any hard-gate holds.
 * An UNKNOWN gate (no signals were supplied to the scorecard) renders as
 * a single explanatory line.
 */
function gateSectionLines(gate) {
  if (gate.score === null || gate.score === undefined) {
    return [`Release gate: ${gate.verdict}${gate.note ? ` — ${gate.note}` : ""}`];
  }
  const lines = [`Release gate: ${gate.verdict} (score ${gate.score}/100)`];
  for (const factor of gate.factors ?? []) {
    if (!factor || !(factor.deduction > 0)) continue;
    if (factor.key === "releaseNotes") {
      lines.push(`- Release notes: missing (-${factor.deduction} pts)`);
    } else {
      lines.push(
        `- ${factor.label}: ${factor.count} (-${factor.deduction} pts` +
          `${factor.capped ? ", capped" : ""})`,
      );
    }
  }
  if (gate.hardGates?.length > 0) {
    lines.push(`Release gate holds: ${gate.hardGates.join("; ")}.`);
  }
  return lines;
}

/** One-paragraph plain-text brief, reused by the agent and the comment action. */
export function formatBrief(report, projectKey, versionName) {
  const lines = [
    `ShipSignal readiness brief — ${projectKey} version ${versionName}`,
    `Verdict: ${report.verdict}${report.score === null ? "" : ` (score ${report.score}/100)`}`,
    `Progress: ${report.doneIssues}/${report.totalIssues} issues done.`,
  ];
  if (report.blockers.length > 0) {
    lines.push(`Open blockers (${report.blockers.length}):`);
    for (const b of report.blockers) {
      lines.push(`- ${b.key} — ${b.summary} [${b.reasons.join("; ")}]`);
    }
  }
  if (report.openHighBugs.length > 0) {
    lines.push(
      `Open high-priority bugs (${report.openHighBugs.length}): ` +
        report.openHighBugs.map((b) => b.key).join(", "),
    );
  }
  if (report.staleIssues.length > 0) {
    lines.push(
      `Stale issues, no update in ${report.staleDays}+ days (${report.staleIssues.length}): ` +
        report.staleIssues.map((s) => `${s.key} (${s.daysStale}d)`).join(", "),
    );
  }
  if (report.gate) {
    lines.push(...gateSectionLines(report.gate));
  }
  if (report.note) lines.push(report.note);
  return lines.join("\n");
}
