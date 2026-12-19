import assert from "node:assert/strict";
import test from "node:test";
import {
  collectGateSignals,
  countFailingCiChecks,
  countUnresolvedReviewThreads,
  detectReleaseNotesPresent,
  RELEASE_NOTES_MIN_CHARS,
} from "../src/lib/collectors.js";
import { evaluateReleaseGate } from "../src/lib/scorecard.js";
import { extractGateSignals, GATE_SIGNAL_FIELDS } from "../src/lib/gate-input.js";

// ---------------------------------------------------------------------
// Fixtures — shaped like the real Bitbucket Cloud / Confluence REST
// payloads (paginated envelopes, `values` arrays, ISO timestamps).
// ---------------------------------------------------------------------

function comment(overrides = {}) {
  return {
    id: 101,
    created_on: "2026-12-01T09:14:00.000000+00:00",
    updated_on: "2026-12-01T09:14:00.000000+00:00",
    deleted: false,
    content: { raw: "Please address this before we ship.", markup: "markdown" },
    user: { display_name: "Rani Reviewer", account_id: "u-rani" },
    resolution: null,
    ...overrides,
  };
}

function pullRequest(overrides = {}) {
  return {
    id: 42,
    title: "Release 2.4 hardening",
    state: "OPEN",
    created_on: "2026-11-30T08:00:00.000000+00:00",
    destination: {
      branch: { name: "release/2.4" },
      commit: { hash: "a1b2c3d" },
    },
    source: { branch: { name: "feature/hardening" } },
    reviewers: [{ account_id: "u-rani" }],
    ...overrides,
  };
}

const PR_LIST = {
  size: 4,
  page: 1,
  pagelen: 10,
  values: [
    // Open, targets the release branch. Threads: one unresolved root
    // (with an unresolved reply — same thread), one resolved root, one
    // deleted unresolved root. => 1 unresolved thread.
    pullRequest({
      id: 42,
      comments: {
        size: 4,
        values: [
          comment({ id: 101 }),
          comment({ id: 102, parent: { id: 101 } }),
          comment({
            id: 103,
            resolution: {
              user: { display_name: "Rani Reviewer" },
              created_on: "2026-12-02T10:00:00.000000+00:00",
            },
          }),
          comment({ id: 104, deleted: true }),
        ],
      },
    }),
    // Open, targets the release branch, comments as a bare array:
    // two unresolved roots. => 2 unresolved threads.
    pullRequest({
      id: 43,
      title: "Backport fixes",
      comments: [comment({ id: 201 }), comment({ id: 202 })],
    }),
    // Merged PR with an unresolved thread — must not count.
    pullRequest({
      id: 44,
      state: "MERGED",
      comments: [comment({ id: 301 })],
    }),
    // Open but targets main, not the release branch: one unresolved
    // root. Counts only when no branch filter is given.
    pullRequest({
      id: 45,
      destination: { branch: { name: "main" }, commit: { hash: "e5f6a7b" } },
      comments: [comment({ id: 401 })],
    }),
  ],
};

function status(overrides = {}) {
  return {
    key: "ci/tests",
    type: "build",
    state: "SUCCESSFUL",
    name: "CI / tests",
    url: "https://ci.example.com/builds/1",
    created_on: "2026-12-02T08:00:00.000000+00:00",
    updated_on: "2026-12-02T08:05:00.000000+00:00",
    ...overrides,
  };
}

const STATUSES = {
  size: 6,
  page: 1,
  pagelen: 10,
  values: [
    // ci/tests failed, then passed on re-run -> latest wins, not failing.
    status({
      key: "ci/tests",
      state: "FAILED",
      created_on: "2026-12-02T08:00:00.000000+00:00",
      updated_on: "2026-12-02T08:05:00.000000+00:00",
    }),
    status({
      key: "ci/tests",
      state: "SUCCESSFUL",
      created_on: "2026-12-02T09:00:00.000000+00:00",
      updated_on: "2026-12-02T09:05:00.000000+00:00",
    }),
    // ci/lint passed, then failed -> latest wins, failing.
    status({
      key: "ci/lint",
      state: "SUCCESSFUL",
      created_on: "2026-12-02T08:00:00.000000+00:00",
      updated_on: "2026-12-02T08:03:00.000000+00:00",
    }),
    status({
      key: "ci/lint",
      state: "FAILED",
      created_on: "2026-12-02T09:00:00.000000+00:00",
      updated_on: "2026-12-02T09:02:00.000000+00:00",
    }),
    // ci/security in a generic-CI "error" state -> failing.
    status({ key: "ci/security", state: "ERROR", name: "CI / security scan" }),
    // ci/build still running -> not failing.
    status({ key: "ci/build", state: "INPROGRESS", name: "CI / build" }),
  ],
};

const CONFLUENCE_PAGE = {
  id: "88412",
  type: "page",
  status: "current",
  title: "Release notes — 2.4.0",
  body: {
    storage: {
      value:
        "<p>Version 2.4.0 adds bulk export for project reports, " +
        "fixes the timezone drift in scheduled digests, and deprecates " +
        "the legacy webhook payload format.</p>",
      representation: "storage",
    },
  },
  version: { number: 3, when: "2026-12-02T11:00:00.000Z" },
};

// ---------------------------------------------------------------------
// countUnresolvedReviewThreads
// ---------------------------------------------------------------------

test("PRs: unresolved roots on open PRs targeting the branch are counted once per thread", () => {
  assert.equal(countUnresolvedReviewThreads(PR_LIST, { branch: "release/2.4" }), 3);
});

test("PRs: without a branch filter every open PR counts", () => {
  assert.equal(countUnresolvedReviewThreads(PR_LIST), 4);
});

test("PRs: a branch nobody targets yields 0", () => {
  assert.equal(countUnresolvedReviewThreads(PR_LIST, { branch: "release/9.9" }), 0);
});

test("PRs: bare array and single-PR payloads are accepted", () => {
  assert.equal(countUnresolvedReviewThreads(PR_LIST.values, { branch: "release/2.4" }), 3);
  const single = pullRequest({ comments: [comment({ id: 1 }), comment({ id: 2 })] });
  assert.equal(countUnresolvedReviewThreads(single, { branch: "release/2.4" }), 2);
});

test("PRs: PR without loaded comments contributes 0; empty payloads are 0", () => {
  assert.equal(countUnresolvedReviewThreads(pullRequest({})), 0);
  assert.equal(countUnresolvedReviewThreads({ values: [] }), 0);
  assert.equal(countUnresolvedReviewThreads([]), 0);
  assert.equal(countUnresolvedReviewThreads(undefined), 0);
  assert.equal(countUnresolvedReviewThreads(null), 0);
});

test("PRs: malformed entries are skipped, wrong top-level type throws", () => {
  const messy = {
    values: [null, "junk", pullRequest({ comments: [null, 7, comment({ id: 9 })] })],
  };
  assert.equal(countUnresolvedReviewThreads(messy, { branch: "release/2.4" }), 1);
  assert.throws(() => countUnresolvedReviewThreads(42), TypeError);
  assert.throws(() => countUnresolvedReviewThreads({ nope: true }), TypeError);
});

// ---------------------------------------------------------------------
// countFailingCiChecks
// ---------------------------------------------------------------------

test("statuses: dedupe by key with latest state winning", () => {
  // ci/lint FAILED (latest) + ci/security ERROR; ci/tests recovered.
  assert.equal(countFailingCiChecks(STATUSES), 2);
});

test("statuses: timestamp tie is broken by payload order (later wins)", () => {
  const tied = [
    status({ key: "ci/tests", state: "FAILED", updated_on: "2026-12-02T09:05:00.000000+00:00" }),
    status({ key: "ci/tests", state: "SUCCESSFUL", updated_on: "2026-12-02T09:05:00.000000+00:00" }),
  ];
  assert.equal(countFailingCiChecks(tied), 0);
  assert.equal(countFailingCiChecks([...tied].reverse()), 1);
});

test("statuses: created_on is the fallback timestamp", () => {
  const payload = [
    status({
      key: "ci/tests",
      state: "SUCCESSFUL",
      created_on: "2026-12-02T08:00:00.000000+00:00",
      updated_on: undefined,
    }),
    status({
      key: "ci/tests",
      state: "FAILED",
      created_on: "2026-12-02T10:00:00.000000+00:00",
      updated_on: undefined,
    }),
  ];
  assert.equal(countFailingCiChecks(payload), 1);
});

test("statuses: generic CI vocabulary (failure/error, any case) counts as failing", () => {
  const payload = [
    status({ key: "a", state: "failure" }),
    status({ key: "b", state: "Error" }),
    status({ key: "c", state: "success" }),
    status({ key: "d", state: "pending" }),
  ];
  assert.equal(countFailingCiChecks(payload), 2);
});

test("statuses: when any status is flagged required, only flagged checks count", () => {
  const payload = [
    status({ key: "ci/required-tests", state: "FAILED", required: true }),
    status({ key: "ci/optional-docs", state: "FAILED" }),
    status({ key: "ci/required-lint", state: "SUCCESSFUL", required: true }),
  ];
  assert.equal(countFailingCiChecks(payload), 1);
});

test("statuses: keyless entries are skipped; empty payloads are 0", () => {
  const payload = [
    status({ key: undefined, state: "FAILED" }),
    status({ key: "", state: "FAILED" }),
    "junk",
    status({ key: "ci/ok", state: "SUCCESSFUL" }),
  ];
  assert.equal(countFailingCiChecks(payload), 0);
  assert.equal(countFailingCiChecks({ values: [] }), 0);
  assert.equal(countFailingCiChecks([]), 0);
  assert.equal(countFailingCiChecks(undefined), 0);
  assert.throws(() => countFailingCiChecks("nope"), TypeError);
});

// ---------------------------------------------------------------------
// detectReleaseNotesPresent
// ---------------------------------------------------------------------

test("notes: a real Confluence storage page counts as present", () => {
  assert.equal(detectReleaseNotesPresent(CONFLUENCE_PAGE), true);
});

test("notes: body.view is understood when storage is absent", () => {
  const page = {
    id: "1",
    body: {
      view: {
        value: "<p>This release introduces saved filters and fixes two crash reports.</p>",
        representation: "view",
      },
    },
  };
  assert.equal(detectReleaseNotesPresent(page), true);
});

test("notes: placeholders and fragments do not count", () => {
  assert.equal(detectReleaseNotesPresent("<p>TBD</p>"), false);
  assert.equal(detectReleaseNotesPresent("Release notes coming soon."), false);
  assert.equal(detectReleaseNotesPresent("  \n  "), false);
  assert.equal(detectReleaseNotesPresent("Bug fixes."), false); // < MIN_CHARS of text
  assert.equal(
    detectReleaseNotesPresent({ body: { storage: { value: "<p>TODO</p>" } } }),
    false,
  );
  assert.equal(
    detectReleaseNotesPresent(
      "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod.",
    ),
    false,
  );
});

test("notes: a plain version-description string with real content counts", () => {
  assert.equal(
    detectReleaseNotesPresent(
      "Adds CSV export to the reports module and resolves the login redirect loop.",
    ),
    true,
  );
});

test("notes: ADF documents (object and JSON string) are read for text", () => {
  const adf = {
    type: "doc",
    version: 1,
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "This release adds dark mode across the " },
          { type: "text", text: "dashboard and retires the old charts." },
        ],
      },
    ],
  };
  assert.equal(detectReleaseNotesPresent(adf), true);
  assert.equal(detectReleaseNotesPresent(JSON.stringify(adf)), true);
  const adfPage = {
    id: "2",
    body: { atlas_doc_format: { value: JSON.stringify(adf), representation: "atlas_doc_format" } },
  };
  assert.equal(detectReleaseNotesPresent(adfPage), true);
});

test("notes: HTML entities and markup do not inflate the text", () => {
  assert.equal(detectReleaseNotesPresent("<p>&nbsp;</p><p><br/></p>"), false);
  assert.equal(detectReleaseNotesPresent(undefined), false);
  assert.equal(detectReleaseNotesPresent(null), false);
  assert.throws(() => detectReleaseNotesPresent(42), TypeError);
  assert.ok(RELEASE_NOTES_MIN_CHARS > 0);
});

// ---------------------------------------------------------------------
// collectGateSignals
// ---------------------------------------------------------------------

test("collectGateSignals: combines all supplied payloads", () => {
  const signals = collectGateSignals({
    prJson: PR_LIST,
    statusesJson: STATUSES,
    notesJsonOrText: CONFLUENCE_PAGE,
    branch: "release/2.4",
  });
  assert.deepEqual(signals, {
    unresolvedReviewThreads: 3,
    failingCiChecks: 2,
    releaseNotesPresent: true,
  });
});

test("collectGateSignals: fields are omitted for payloads not supplied", () => {
  assert.deepEqual(collectGateSignals({ statusesJson: STATUSES }), { failingCiChecks: 2 });
  assert.deepEqual(collectGateSignals({}), {});
  assert.deepEqual(collectGateSignals(), {});
  assert.deepEqual(
    collectGateSignals({ prJson: null, statusesJson: undefined, notesJsonOrText: null }),
    {},
  );
  // An explicitly supplied but empty payload still counts as "looked".
  assert.deepEqual(collectGateSignals({ prJson: { values: [] } }), {
    unresolvedReviewThreads: 0,
  });
});

test("collectGateSignals: output is valid gate input end to end", () => {
  const signals = collectGateSignals({
    prJson: PR_LIST,
    statusesJson: STATUSES,
    notesJsonOrText: CONFLUENCE_PAGE,
    branch: "release/2.4",
  });
  for (const key of Object.keys(signals)) {
    assert.ok(GATE_SIGNAL_FIELDS.includes(key), `unexpected field ${key}`);
  }
  // gate-input picks the collected object up unchanged...
  assert.deepEqual(extractGateSignals({ gateSignals: signals }), signals);
  // ...and the scorecard can judge it: 2 failing checks (-30) and
  // 3 review threads (-15) on a 100-point candidate, notes present.
  const gate = evaluateReleaseGate(signals);
  assert.equal(gate.score, 55);
  assert.equal(gate.verdict, "CAUTION"); // failing CI also caps below GO
});
