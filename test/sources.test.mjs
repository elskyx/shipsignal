import assert from "node:assert/strict";
import test from "node:test";
import {
  BITBUCKET_API_BASE,
  createSources,
  extractIssues,
  findVersion,
  firstContentResult,
  flagRequiredChecks,
  mergePrComments,
  notesFromVersion,
} from "../src/lib/sources.js";
import {
  collectGateSignals,
  countFailingCiChecks,
  countUnresolvedReviewThreads,
} from "../src/lib/collectors.js";
import { evaluateReleaseGate } from "../src/lib/scorecard.js";

// ---------------------------------------------------------------------
// Fixtures — shaped like the documented Jira REST API 3, Bitbucket
// Cloud REST 2.0, and Confluence REST payloads.
// ---------------------------------------------------------------------

const VERSIONS = [
  {
    id: "10001",
    name: "2.3.0",
    description: "Adds saved filters and fixes the digest timezone drift.",
    released: true,
    archived: false,
    releaseDate: "2026-11-18",
    projectId: 10000,
  },
  {
    id: "10002",
    name: "2.4.0",
    description: "Bulk export for project reports and faster board loading.",
    released: false,
    archived: false,
    projectId: 10000,
  },
  { id: "10003", released: false, archived: false, projectId: 10000 }, // no name
];

const SEARCH_RESULT = {
  issues: [
    { id: "100101", key: "PROJ-1", fields: { summary: "Ship it" } },
    { id: "100102", key: "PROJ-2", fields: { summary: "Fix it" } },
  ],
  nextPageToken: "token-2",
  isLast: false,
};

function bbComment(overrides = {}) {
  return {
    id: 501,
    created_on: "2026-12-01T09:14:00.000000+00:00",
    updated_on: "2026-12-01T09:14:00.000000+00:00",
    deleted: false,
    content: { raw: "Please address this before we ship.", markup: "markdown" },
    user: { display_name: "Rani Reviewer", account_id: "u-rani" },
    resolution: null,
    ...overrides,
  };
}

function bbPullRequest(overrides = {}) {
  return {
    id: 7,
    title: "Release 2.4 hardening",
    state: "OPEN",
    destination: { branch: { name: "release/2.4" }, commit: { hash: "a1b2c3d" } },
    source: { branch: { name: "feature/hardening" } },
    ...overrides,
  };
}

function bbStatus(overrides = {}) {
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

const NOTES_PAGE = {
  id: "88412",
  type: "page",
  status: "current",
  title: "Release notes 2.4.0",
  body: {
    storage: {
      value:
        "<p>Version 2.4.0 adds bulk export for project reports and " +
        "fixes the timezone drift in scheduled digests.</p>",
      representation: "storage",
    },
  },
};

// ---------------------------------------------------------------------
// extractIssues
// ---------------------------------------------------------------------

test("extractIssues: unwraps the search envelope into the bare issue array", () => {
  const issues = extractIssues(SEARCH_RESULT);
  assert.equal(issues.length, 2);
  assert.equal(issues[0].key, "PROJ-1");
  assert.deepEqual(extractIssues(SEARCH_RESULT.issues), SEARCH_RESULT.issues);
});

test("extractIssues: absent or issue-less payloads yield an empty array", () => {
  assert.deepEqual(extractIssues(undefined), []);
  assert.deepEqual(extractIssues(null), []);
  assert.deepEqual(extractIssues({}), []);
  assert.deepEqual(extractIssues({ issues: "not-an-array" }), []);
  assert.throws(() => extractIssues(42), TypeError);
});

// ---------------------------------------------------------------------
// findVersion / notesFromVersion
// ---------------------------------------------------------------------

test("findVersion: finds by exact name in a bare array or a paginated envelope", () => {
  assert.equal(findVersion(VERSIONS, "2.4.0").id, "10002");
  assert.equal(findVersion({ values: VERSIONS, total: 3 }, "2.3.0").id, "10001");
});

test("findVersion: missing names, nameless entries, and absent payloads yield null", () => {
  assert.equal(findVersion(VERSIONS, "9.9.9"), null);
  assert.equal(findVersion(VERSIONS, undefined), null);
  assert.equal(findVersion(undefined, "2.4.0"), null);
  assert.equal(findVersion(null, "2.4.0"), null);
  assert.throws(() => findVersion(42, "2.4.0"), TypeError);
  assert.throws(() => findVersion({ nope: true }, "2.4.0"), TypeError);
});

test("notesFromVersion: the description is the notes payload, when there is one", () => {
  assert.equal(notesFromVersion(VERSIONS[1]), VERSIONS[1].description);
  assert.equal(notesFromVersion({ name: "2.4.0" }), undefined);
  assert.equal(notesFromVersion({ description: "   " }), undefined);
  assert.equal(notesFromVersion({ description: 42 }), undefined);
  assert.equal(notesFromVersion(null), undefined);
  assert.equal(notesFromVersion(undefined), undefined);
});

// ---------------------------------------------------------------------
// mergePrComments
// ---------------------------------------------------------------------

test("mergePrComments: attaches each PR's comments payload under `comments`", () => {
  const prList = {
    size: 2,
    page: 1,
    pagelen: 10,
    values: [bbPullRequest({ id: 7 }), bbPullRequest({ id: 8, title: "Docs" })],
  };
  const comments = { size: 1, values: [bbComment({ id: 501 })] };
  const merged = mergePrComments(prList, { 7: comments });
  assert.equal(merged.size, 2); // envelope fields preserved
  assert.deepEqual(merged.values[0].comments, comments);
  assert.equal(merged.values[1].comments, undefined); // no entry -> untouched
  // The merged payload is exactly what the collector reads.
  assert.equal(countUnresolvedReviewThreads(merged, { branch: "release/2.4" }), 1);
});

test("mergePrComments: bare arrays stay bare; malformed entries pass through", () => {
  const merged = mergePrComments([bbPullRequest({ id: 7 }), null, "junk"], {
    7: [bbComment({})],
  });
  assert.ok(Array.isArray(merged));
  assert.equal(merged[0].comments.length, 1);
  assert.equal(merged[1], null);
  assert.equal(merged[2], "junk");
  assert.throws(() => mergePrComments(42, {}), TypeError);
  assert.throws(() => mergePrComments({ nope: true }, {}), TypeError);
});

test("mergePrComments: inputs are not mutated", () => {
  const pr = bbPullRequest({ id: 7 });
  const prList = { values: [pr] };
  mergePrComments(prList, { 7: [bbComment({})] });
  assert.equal("comments" in pr, false);
  assert.equal(prList.values[0], pr);
});

// ---------------------------------------------------------------------
// flagRequiredChecks
// ---------------------------------------------------------------------

const STATUS_ENVELOPE = {
  size: 3,
  page: 1,
  pagelen: 10,
  values: [
    bbStatus({ key: "ci/tests", state: "FAILED" }),
    bbStatus({ key: "ci/lint", state: "SUCCESSFUL" }),
    bbStatus({ key: "ci/docs", state: "FAILED" }),
  ],
};

test("flagRequiredChecks: flags only the listed keys, envelope preserved", () => {
  const flagged = flagRequiredChecks(STATUS_ENVELOPE, ["ci/tests", "ci/lint"]);
  assert.equal(flagged.size, 3);
  assert.equal(flagged.values[0].required, true);
  assert.equal(flagged.values[1].required, true);
  assert.equal(flagged.values[2].required, undefined);
  // With the flags in place the collector counts required checks only.
  assert.equal(countFailingCiChecks(flagged), 1);
});

test("flagRequiredChecks: no usable keys leaves the payload content unchanged", () => {
  assert.deepEqual(flagRequiredChecks(STATUS_ENVELOPE, []), STATUS_ENVELOPE);
  assert.deepEqual(flagRequiredChecks(STATUS_ENVELOPE, undefined), STATUS_ENVELOPE);
  assert.deepEqual(flagRequiredChecks(STATUS_ENVELOPE, ["", 42]), STATUS_ENVELOPE);
  // ...and without flags the collector counts every failing check.
  assert.equal(countFailingCiChecks(flagRequiredChecks(STATUS_ENVELOPE, [])), 2);
});

test("flagRequiredChecks: bare arrays work and inputs are not mutated", () => {
  const statuses = [bbStatus({ key: "ci/tests", state: "FAILED" })];
  const flagged = flagRequiredChecks(statuses, ["ci/tests"]);
  assert.ok(Array.isArray(flagged));
  assert.equal(flagged[0].required, true);
  assert.equal("required" in statuses[0], false);
  assert.throws(() => flagRequiredChecks("nope", ["ci/tests"]), TypeError);
});

// ---------------------------------------------------------------------
// firstContentResult
// ---------------------------------------------------------------------

test("firstContentResult: picks the first hit from a content search envelope", () => {
  const search = { results: [NOTES_PAGE, { id: "99999" }], start: 0, limit: 25, size: 2 };
  assert.equal(firstContentResult(search), NOTES_PAGE);
  assert.deepEqual(firstContentResult({ results: [], size: 0 }), null);
});

test("firstContentResult: a single content object is returned as-is", () => {
  assert.equal(firstContentResult(NOTES_PAGE), NOTES_PAGE);
  assert.equal(firstContentResult([NOTES_PAGE]), NOTES_PAGE);
  assert.equal(firstContentResult([]), null);
  assert.equal(firstContentResult(undefined), null);
  assert.equal(firstContentResult(null), null);
  assert.throws(() => firstContentResult(42), TypeError);
});

// ---------------------------------------------------------------------
// createSources — the fetch half, driven by a stub fetchJson
// ---------------------------------------------------------------------

const BB = BITBUCKET_API_BASE;
const PR_PAGE_1 = `${BB}/repositories/acme/widgets/pullrequests?state=OPEN`;
const PR_PAGE_2 = `${BB}/repositories/acme/widgets/pullrequests?state=OPEN&page=2`;
const COMMENTS_7 = `${BB}/repositories/acme/widgets/pullrequests/7/comments`;
const COMMENTS_8 = `${BB}/repositories/acme/widgets/pullrequests/8/comments`;
const STATUSES_URL = `${BB}/repositories/acme/widgets/commit/a1b2c3d/statuses`;
const VERSIONS_URL = "/rest/api/3/project/PROJ/versions";
const CONTENT_BY_ID_URL = "/wiki/rest/api/content/88412?expand=body.storage,body.view";

function stubFetchJson(routes) {
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    if (Object.hasOwn(routes, url)) return routes[url];
    if (url.startsWith("/wiki/rest/api/content?")) return routes.__contentSearch;
    throw new Error(`unexpected URL: ${url}`);
  };
  return { fetchJson, calls };
}

function fullRoutes() {
  return {
    [PR_PAGE_1]: {
      size: 2,
      page: 1,
      pagelen: 1,
      next: PR_PAGE_2,
      values: [bbPullRequest({ id: 7 }), null], // malformed entry rides along
    },
    [PR_PAGE_2]: {
      size: 2,
      page: 2,
      pagelen: 1,
      values: [bbPullRequest({ id: 8, title: "Docs refresh" })],
    },
    [COMMENTS_7]: { size: 1, values: [bbComment({ id: 501 })] },
    [COMMENTS_8]: { size: 0, values: [] },
    [STATUSES_URL]: STATUS_ENVELOPE,
    [VERSIONS_URL]: VERSIONS,
    [CONTENT_BY_ID_URL]: NOTES_PAGE,
    __contentSearch: { results: [NOTES_PAGE], start: 0, limit: 25, size: 1 },
  };
}

test("createSources: a non-function fetchJson is rejected", () => {
  assert.throws(() => createSources(null), TypeError);
  assert.throws(() => createSources({}), TypeError);
});

test("listPullRequests: follows pagination and merges every PR's comments", async () => {
  const { fetchJson, calls } = stubFetchJson(fullRoutes());
  const sources = createSources(fetchJson);
  const prJson = await sources.listPullRequests("acme", "widgets");
  assert.equal(prJson.values.length, 3); // 2 pages, malformed entry kept
  assert.equal(countUnresolvedReviewThreads(prJson, { branch: "release/2.4" }), 1);
  assert.ok(calls.includes(COMMENTS_7) && calls.includes(COMMENTS_8));
});

test("getCommitStatuses: required keys are flagged before the collector sees them", async () => {
  const { fetchJson } = stubFetchJson(fullRoutes());
  const sources = createSources(fetchJson);
  const flagged = await sources.getCommitStatuses("acme", "widgets", "a1b2c3d", {
    requiredKeys: ["ci/tests", "ci/lint"],
  });
  assert.equal(countFailingCiChecks(flagged), 1);
  const unflagged = await sources.getCommitStatuses("acme", "widgets", "a1b2c3d");
  assert.equal(countFailingCiChecks(unflagged), 2);
});

test("getProjectVersion / getContentById / getContentByTitle resolve through fetchJson", async () => {
  const { fetchJson } = stubFetchJson(fullRoutes());
  const sources = createSources(fetchJson);
  assert.equal((await sources.getProjectVersion("PROJ", "2.4.0")).id, "10002");
  assert.equal(await sources.getProjectVersion("PROJ", "9.9.9"), null);
  assert.equal((await sources.getContentById("88412")).id, "88412");
  assert.equal((await sources.getContentByTitle("REL", "Release notes 2.4.0")).id, "88412");
});

test("getContentByTitle: an empty search result is null, not an error", async () => {
  const { fetchJson } = stubFetchJson({ __contentSearch: { results: [], size: 0 } });
  const sources = createSources(fetchJson);
  assert.equal(await sources.getContentByTitle("REL", "Nope"), null);
});

test("fetchGatePayloads: fetched payloads feed the gate end to end", async () => {
  const { fetchJson } = stubFetchJson(fullRoutes());
  const sources = createSources(fetchJson);
  const payloads = await sources.fetchGatePayloads({
    workspace: "acme",
    repoSlug: "widgets",
    commit: "a1b2c3d",
    branch: "release/2.4",
    requiredKeys: ["ci/tests", "ci/lint"],
    notesPageId: "88412",
  });
  const signals = collectGateSignals(payloads);
  assert.deepEqual(signals, {
    unresolvedReviewThreads: 1,
    failingCiChecks: 1,
    releaseNotesPresent: true,
  });
  const gate = evaluateReleaseGate(signals);
  assert.equal(gate.score, 80); // -5 threads, -15 CI, notes present
  assert.equal(gate.verdict, "CAUTION"); // failing CI caps the verdict
});

test("fetchGatePayloads: version description is the notes fallback", async () => {
  const { fetchJson } = stubFetchJson(fullRoutes());
  const sources = createSources(fetchJson);
  const payloads = await sources.fetchGatePayloads({
    projectKey: "PROJ",
    versionName: "2.4.0",
  });
  assert.deepEqual(payloads, { notesJsonOrText: VERSIONS[1].description });
  assert.deepEqual(collectGateSignals(payloads), { releaseNotesPresent: true });
});

test("fetchGatePayloads: nothing configured fetches nothing", async () => {
  const { fetchJson, calls } = stubFetchJson({});
  const sources = createSources(fetchJson);
  assert.deepEqual(await sources.fetchGatePayloads({}), {});
  assert.deepEqual(await sources.fetchGatePayloads(), {});
  assert.equal(calls.length, 0);
  assert.deepEqual(collectGateSignals(await sources.fetchGatePayloads({})), {});
});

test("fetchGatePayloads: a failing source propagates instead of reading as green", async () => {
  const sources = createSources(async () => {
    throw new Error("HTTP 503");
  });
  await assert.rejects(
    () => sources.fetchGatePayloads({ workspace: "acme", repoSlug: "widgets" }),
    /HTTP 503/,
  );
});
