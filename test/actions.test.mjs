import assert from "node:assert/strict";
import test from "node:test";
import { createActions } from "../src/actions.js";

/**
 * Action-layer tests. The Jira data layer is stubbed through
 * createActions' dependency injection — no live Jira/Bitbucket calls,
 * no @forge/api runtime needed.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (d) => new Date(Date.now() - d * DAY_MS).toISOString();

function issue(key, overrides = {}) {
  const {
    statusKey = "done",
    statusName = "Done",
    priority = "Medium",
    type = "Story",
    updatedDaysAgo = 0,
  } = overrides;
  return {
    key,
    fields: {
      summary: `Issue ${key}`,
      status: { name: statusName, statusCategory: { key: statusKey } },
      priority: { name: priority },
      issuetype: { name: type },
      assignee: { displayName: "Ada" },
      updated: daysAgo(updatedDaysAgo),
      issuelinks: [],
      fixVersions: [{ name: "2.4.0" }],
    },
  };
}

const ALL_DONE = [issue("SHIP-1"), issue("SHIP-2")];

function stubActions(issues, extra = {}) {
  const calls = { fetch: [], comments: [] };
  const actions = createActions({
    fetchVersionIssues: async (projectKey, versionName) => {
      calls.fetch.push([projectKey, versionName]);
      return issues;
    },
    addComment: async (issueKey, body) => {
      calls.comments.push([issueKey, body]);
      return { id: "10001" };
    },
    ...extra,
  });
  return { actions, calls };
}

function adfToText(adf) {
  return adf.content
    .map((p) => (p.content ?? []).map((c) => c.text ?? "").join(""))
    .join("\n");
}

const BASE = { projectKey: "SHIP", versionName: "2.4.0" };

test("getVersionReadiness without gate signals: Jira-only report, no gate", async () => {
  const { actions, calls } = stubActions(ALL_DONE);
  const r = await actions.getVersionReadiness({ ...BASE });
  assert.deepEqual(calls.fetch, [["SHIP", "2.4.0"]]);
  assert.equal(r.score, 100);
  assert.equal(r.verdict, "GO");
  assert.equal(r.gate, undefined);
  assert.doesNotMatch(r.brief, /Release gate:/);
});

test("nested gateSignals: failing CI caps the verdict and the brief shows the gate section", async () => {
  const { actions } = stubActions(ALL_DONE);
  const r = await actions.getVersionReadiness({
    ...BASE,
    gateSignals: { failingCiChecks: 1, releaseNotesPresent: true },
  });
  assert.equal(r.gate.score, 85);
  assert.equal(r.gate.verdict, "CAUTION");
  // Headline verdict is the conservative merge; the Jira score is untouched.
  assert.equal(r.verdict, "CAUTION");
  assert.equal(r.score, 100);
  assert.match(r.brief, /Release gate: CAUTION \(score 85\/100\)/);
  assert.match(r.brief, /Failing required CI checks: 1 \(-15 pts\)/);
});

test("flat top-level gate fields: a blocker bug hard-gates the merged verdict to NO-GO", async () => {
  const { actions } = stubActions(ALL_DONE);
  const r = await actions.getVersionReadiness({
    ...BASE,
    blockerBugs: 1,
    releaseNotesPresent: true,
  });
  assert.equal(r.gate.score, 75);
  assert.equal(r.gate.verdict, "NO-GO");
  assert.deepEqual(r.gate.hardGates, ["1 open blocker/critical bug(s)"]);
  assert.equal(r.verdict, "NO-GO");
  assert.match(r.brief, /Release gate holds: 1 open blocker\/critical bug\(s\)\./);
});

test("an empty gateSignals object is treated as absent (safe default)", async () => {
  const { actions } = stubActions(ALL_DONE);
  const r = await actions.getVersionReadiness({ ...BASE, gateSignals: {} });
  assert.equal(r.gate, undefined);
  assert.equal(r.verdict, "GO");
});

test("a non-object gateSignals value is rejected", async () => {
  const { actions } = stubActions(ALL_DONE);
  await assert.rejects(
    () => actions.getVersionReadiness({ ...BASE, gateSignals: "red" }),
    (err) => err instanceof TypeError && /gateSignals must be an object/.test(err.message),
  );
});

test("invalid gate signal values are rejected, not silently scored", async () => {
  const { actions } = stubActions(ALL_DONE);
  await assert.rejects(
    () =>
      actions.getVersionReadiness({
        ...BASE,
        gateSignals: { failingCiChecks: 1.5 },
      }),
    TypeError,
  );
  await assert.rejects(
    () => actions.getVersionReadiness({ ...BASE, blockerBugs: -1 }),
    RangeError,
  );
});

test("missing required inputs are rejected before any Jira call", async () => {
  const { actions, calls } = stubActions(ALL_DONE);
  await assert.rejects(
    () => actions.getVersionReadiness({ versionName: "2.4.0" }),
    /Missing required input\(s\): projectKey/,
  );
  assert.deepEqual(calls.fetch, []);
});

test("listReleaseBlockers returns the blockers from stubbed issues", async () => {
  const issues = [
    issue("SHIP-1"),
    issue("SHIP-2", {
      statusKey: "indeterminate",
      statusName: "In Progress",
      priority: "Highest",
    }),
  ];
  const { actions } = stubActions(issues);
  const r = await actions.listReleaseBlockers({ ...BASE });
  assert.equal(r.blockerCount, 1);
  assert.equal(r.blockers[0].key, "SHIP-2");
});

test("findStaleIssues honours daysWithoutUpdate and defaults to 7", async () => {
  const issues = [
    issue("SHIP-1"),
    issue("SHIP-2", {
      statusKey: "new",
      statusName: "To Do",
      updatedDaysAgo: 30,
    }),
  ];
  const { actions } = stubActions(issues);
  const def = await actions.findStaleIssues({ ...BASE });
  assert.equal(def.daysWithoutUpdate, 7);
  assert.equal(def.staleCount, 1);
  const wide = await actions.findStaleIssues({ ...BASE, daysWithoutUpdate: 45 });
  assert.equal(wide.daysWithoutUpdate, 45);
  assert.equal(wide.staleCount, 0);
});

test("postReleaseBrief posts a brief containing the gate section and returns the merged verdict", async () => {
  const { actions, calls } = stubActions(ALL_DONE);
  const r = await actions.postReleaseBrief({
    ...BASE,
    issueKey: "SHIP-9",
    gateSignals: { failingCiChecks: 1, releaseNotesPresent: true },
  });
  assert.equal(r.posted, true);
  assert.equal(r.commentId, "10001");
  assert.equal(r.verdict, "CAUTION");
  assert.equal(calls.comments.length, 1);
  assert.equal(calls.comments[0][0], "SHIP-9");
  const postedText = adfToText(calls.comments[0][1]);
  assert.match(postedText, /Verdict: CAUTION/);
  assert.match(postedText, /Release gate: CAUTION \(score 85\/100\)/);
});

test("postReleaseBrief without gate signals posts the Jira-only brief", async () => {
  const { actions, calls } = stubActions(ALL_DONE);
  const r = await actions.postReleaseBrief({ ...BASE, issueKey: "SHIP-9" });
  assert.equal(r.verdict, "GO");
  const postedText = adfToText(calls.comments[0][1]);
  assert.doesNotMatch(postedText, /Release gate:/);
});

// ---------------------------------------------------------------------
// Automatic gate signals via the injected provider
// ---------------------------------------------------------------------

function stubProvider(signals) {
  const calls = [];
  const provider = async (payload) => {
    calls.push(payload);
    return signals;
  };
  return { provider, calls };
}

test("provider signals are used when the caller supplied none", async () => {
  const { provider, calls } = stubProvider({
    failingCiChecks: 1,
    releaseNotesPresent: true,
  });
  const wired = createActions(
    {
      fetchVersionIssues: async () => ALL_DONE,
      addComment: async () => ({ id: "10001" }),
    },
    provider,
  );
  const payload = { ...BASE, gateSource: { workspace: "acme", repoSlug: "widgets" } };
  const r = await wired.getVersionReadiness(payload);
  assert.deepEqual(calls, [payload]);
  assert.equal(r.gate.score, 85);
  assert.equal(r.verdict, "CAUTION");
  assert.match(r.brief, /Release gate: CAUTION \(score 85\/100\)/);
});

test("caller-supplied signals win outright: the provider is never called", async () => {
  const { provider, calls } = stubProvider({ blockerBugs: 5 });
  const wired = createActions(
    {
      fetchVersionIssues: async () => ALL_DONE,
      addComment: async () => ({ id: "10001" }),
    },
    provider,
  );
  const flat = await wired.getVersionReadiness({ ...BASE, failingCiChecks: 0, releaseNotesPresent: true });
  assert.equal(flat.gate.score, 100);
  const nested = await wired.getVersionReadiness({
    ...BASE,
    gateSignals: { releaseNotesPresent: true },
  });
  assert.equal(nested.gate.score, 100);
  assert.deepEqual(calls, []);
});

test("a provider returning undefined leaves the report Jira-only", async () => {
  const { provider } = stubProvider(undefined);
  const wired = createActions(
    {
      fetchVersionIssues: async () => ALL_DONE,
      addComment: async () => ({ id: "10001" }),
    },
    provider,
  );
  const r = await wired.getVersionReadiness({
    ...BASE,
    gateSource: { workspace: "acme", repoSlug: "widgets" },
  });
  assert.equal(r.gate, undefined);
  assert.equal(r.verdict, "GO");
});

test("the provider is not called when required inputs are missing", async () => {
  const { provider, calls } = stubProvider({ failingCiChecks: 1 });
  const wired = createActions(
    {
      fetchVersionIssues: async () => ALL_DONE,
      addComment: async () => ({ id: "10001" }),
    },
    provider,
  );
  await assert.rejects(
    () => wired.getVersionReadiness({ versionName: "2.4.0", gateSource: {} }),
    /Missing required input\(s\): projectKey/,
  );
  assert.deepEqual(calls, []);
});

test("postReleaseBrief posts the provider-fed gate section", async () => {
  const comments = [];
  const { provider } = stubProvider({
    failingCiChecks: 1,
    releaseNotesPresent: true,
  });
  const wired = createActions(
    {
      fetchVersionIssues: async () => ALL_DONE,
      addComment: async (issueKey, body) => {
        comments.push([issueKey, body]);
        return { id: "10001" };
      },
    },
    provider,
  );
  const r = await wired.postReleaseBrief({
    ...BASE,
    issueKey: "SHIP-9",
    gateSource: { workspace: "acme", repoSlug: "widgets" },
  });
  assert.equal(r.verdict, "CAUTION");
  assert.match(adfToText(comments[0][1]), /Release gate: CAUTION \(score 85\/100\)/);
});
