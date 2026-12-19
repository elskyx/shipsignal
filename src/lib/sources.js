/**
 * ShipSignal live source layer.
 *
 * Turns Jira / Bitbucket / Confluence REST payloads into the exact
 * shapes lib/collectors.js consumes, so the release gate can be fed
 * automatically instead of from hand-built fixtures:
 *
 *   Bitbucket PR list + per-PR comments  -> mergePrComments
 *     (collectors expect comments merged into each PR under `comments`)
 *   Bitbucket commit statuses + the repo's required-check keys
 *     -> flagRequiredChecks (collectors honour a `required` flag)
 *   Jira version list  -> findVersion / notesFromVersion
 *     (a version `description` is a valid notes payload)
 *   Confluence content search  -> firstContentResult
 *   Jira issue search envelope  -> extractIssues (the bare issue array
 *     lib/readiness.js scores; mirrors what lib/jira.js returns)
 *
 * The mappings are pure. The fetch half is built by `createSources`
 * around an injected `fetchJson(url) -> Promise<parsed JSON>` — this
 * module never imports @forge/api or the global fetch, so tests drive
 * it with a stub. In production, lib/forge-fetch.js supplies the
 * fetchJson: it resolves Jira/Confluence paths ("/rest/api/3/…",
 * "/wiki/rest/api/…") against the installed site; Bitbucket URLs are
 * absolute because Bitbucket is a separate product.
 *
 * Tolerance policy (mirrors lib/collectors.js): malformed entries
 * inside a payload are skipped, never fatal. A top-level payload of an
 * entirely wrong type throws TypeError — that is a programming error
 * in the caller, not data noise. Mapping functions never mutate their
 * inputs; merged results are new objects.
 */

export const BITBUCKET_API_BASE = "https://api.bitbucket.org/2.0";

// Mirrors the cap in lib/jira.js: 10 pages is plenty for a release brief.
const MAX_PAGES = 10;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unwrapValues(payload) {
  if (Array.isArray(payload)) return payload;
  if (isPlainObject(payload) && Array.isArray(payload.values)) return payload.values;
  return null;
}

function requirePayload(payload, fnName) {
  if (payload === undefined || payload === null) return;
  if (typeof payload !== "object") {
    throw new TypeError(`${fnName}: payload must be an object or array, got ${typeof payload}`);
  }
}

// ---------------------------------------------------------------------
// 1. Jira payloads: issue search and project versions
// ---------------------------------------------------------------------

/**
 * Extract the issue array from a Jira issue-search payload.
 *
 * Payload: the response of POST /rest/api/3/search/jql (or the older
 * /rest/api/3/search) — { issues: [Issue, ...], nextPageToken, isLast }.
 * A bare array of issues is also accepted. Absent input yields [] (the
 * fetch simply found nothing); lib/readiness.js scores the result.
 */
export function extractIssues(searchJson) {
  requirePayload(searchJson, "extractIssues");
  if (searchJson === undefined || searchJson === null) return [];
  if (Array.isArray(searchJson)) return searchJson;
  return Array.isArray(searchJson.issues) ? searchJson.issues : [];
}

/**
 * Find one version by exact name in a Jira project-versions payload.
 *
 * Payload: GET /rest/api/3/project/{projectKey}/versions returns a bare
 * array of version objects ({ id, name, description, released,
 * archived, releaseDate, projectId, ... }); the paginated
 * /project/{projectKey}/version variant wraps them in { values: [...] }.
 * Both are accepted. Returns the version object, or null when the
 * payload is absent or no version carries that name. Entries without a
 * string `name` are skipped.
 */
export function findVersion(versionsJson, versionName) {
  requirePayload(versionsJson, "findVersion");
  if (versionsJson === undefined || versionsJson === null) return null;
  const versions = unwrapValues(versionsJson);
  if (versions === null) {
    throw new TypeError(
      "findVersion: payload is neither a version array nor a paginated envelope",
    );
  }
  for (const version of versions) {
    if (isPlainObject(version) && typeof version.name === "string" && version.name === versionName) {
      return version;
    }
  }
  return null;
}

/**
 * The release-notes payload carried by a Jira version: its
 * `description` string. Returns undefined when the version is absent or
 * the description is missing/blank, so callers can fall back to a
 * Confluence page and collectGateSignals can still tell "nobody looked"
 * apart from "looked, nothing written".
 */
export function notesFromVersion(version) {
  if (!isPlainObject(version)) return undefined;
  const description = version.description;
  return typeof description === "string" && description.trim().length > 0
    ? description
    : undefined;
}

// ---------------------------------------------------------------------
// 2. Bitbucket payloads: PR comments and required CI checks
// ---------------------------------------------------------------------

/**
 * Merge per-PR comment payloads into a Bitbucket PR list payload.
 *
 * `prJson` is the PR list envelope from
 *   GET /2.0/repositories/{workspace}/{repo_slug}/pullrequests
 * (or a bare array of PRs). `commentsByPrId` maps a PR `id` to that PR's
 * comments payload — the envelope from
 *   GET /2.0/repositories/{workspace}/{repo_slug}/pullrequests/{id}/comments
 * or a bare comment array. Each matched PR is copied with the payload
 * attached under `comments`, exactly where
 * countUnresolvedReviewThreads looks for it; PRs with no entry in the
 * map are copied unchanged. The envelope shape (array vs. { values })
 * and any sibling envelope fields are preserved. Neither input is
 * mutated.
 */
export function mergePrComments(prJson, commentsByPrId) {
  requirePayload(prJson, "mergePrComments");
  if (prJson === undefined || prJson === null) return prJson;
  const prs = unwrapValues(prJson);
  if (prs === null) {
    throw new TypeError(
      "mergePrComments: payload is neither a PR list envelope nor an array",
    );
  }
  const byId = isPlainObject(commentsByPrId) ? commentsByPrId : {};
  const merged = prs.map((pr) => {
    if (!isPlainObject(pr)) return pr;
    // Object keys are strings; Bitbucket PR ids are numbers in JSON.
    const comments = byId[pr.id] ?? byId[String(pr.id)];
    return comments === undefined ? { ...pr } : { ...pr, comments };
  });
  return Array.isArray(prJson) ? merged : { ...prJson, values: merged };
}

/**
 * Flag required CI checks on a Bitbucket commit-statuses payload.
 *
 * `statusesJson` is the envelope from
 *   GET /2.0/repositories/{workspace}/{repo_slug}/commit/{node}/statuses
 * (or a bare array). Every status whose `key` appears in `requiredKeys`
 * (the check keys branch protection requires for the release branch —
 * configuration the caller supplies) is copied with `required: true`
 * added, which is how countFailingCiChecks knows to count only those
 * checks. Unmatched statuses pass through unflagged. With no keys the
 * payload is returned with its shape — and entries — unchanged in
 * content. Neither input is mutated.
 */
export function flagRequiredChecks(statusesJson, requiredKeys) {
  requirePayload(statusesJson, "flagRequiredChecks");
  if (statusesJson === undefined || statusesJson === null) return statusesJson;
  const statuses = unwrapValues(statusesJson);
  if (statuses === null) {
    throw new TypeError(
      "flagRequiredChecks: payload is neither a statuses envelope nor an array",
    );
  }
  const keys = new Set(
    (Array.isArray(requiredKeys) ? requiredKeys : []).filter(
      (k) => typeof k === "string" && k.length > 0,
    ),
  );
  if (keys.size === 0) return statusesJson;
  const flagged = statuses.map((status) =>
    isPlainObject(status) && keys.has(status.key)
      ? { ...status, required: true }
      : status,
  );
  return Array.isArray(statusesJson) ? flagged : { ...statusesJson, values: flagged };
}

// ---------------------------------------------------------------------
// 3. Confluence payloads: content search
// ---------------------------------------------------------------------

/**
 * Pick the content object out of a Confluence content payload.
 *
 * Accepts the search envelope from
 *   GET /wiki/rest/api/content?spaceKey=…&title=…&expand=body.storage
 *     -> { results: [Content, ...], start, limit, size }
 * or a single content object (as returned by GET /content/{id}), which
 * is returned as-is. Returns null when the search found nothing, so the
 * caller can treat "no notes page" as "notes not supplied" rather than
 * "notes missing". The content object itself is what
 * detectReleaseNotesPresent reads.
 */
export function firstContentResult(contentJson) {
  requirePayload(contentJson, "firstContentResult");
  if (contentJson === undefined || contentJson === null) return null;
  if (Array.isArray(contentJson)) {
    return contentJson.length > 0 ? contentJson[0] : null;
  }
  if (Array.isArray(contentJson.results)) {
    return contentJson.results.length > 0 ? contentJson.results[0] : null;
  }
  if (isPlainObject(contentJson)) return contentJson;
  throw new TypeError(
    "firstContentResult: payload is neither a content search envelope nor a content object",
  );
}

// ---------------------------------------------------------------------
// 4. Fetch layer (HTTP injected)
// ---------------------------------------------------------------------

function requireSegment(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`sources: ${name} must be a non-empty string`);
  }
  return encodeURIComponent(value);
}

/**
 * Build the fetch half of the source layer around an injected
 * `fetchJson(url) -> Promise<parsed JSON>`. Every method returns
 * payloads already mapped into collector-ready shapes.
 */
export function createSources(fetchJson) {
  if (typeof fetchJson !== "function") {
    throw new TypeError("createSources: fetchJson must be a function");
  }

  // Follow a Bitbucket `next`-linked paginated endpoint, merging the
  // `values` of every page into one envelope.
  async function fetchAllValues(firstUrl) {
    const values = [];
    let url = firstUrl;
    for (let page = 0; page < MAX_PAGES && url; page += 1) {
      const data = await fetchJson(url);
      if (Array.isArray(data)) {
        values.push(...data);
        break;
      }
      if (!isPlainObject(data)) {
        throw new TypeError(`sources: expected a paginated payload from ${url}`);
      }
      if (Array.isArray(data.values)) values.push(...data.values);
      url = typeof data.next === "string" ? data.next : undefined;
    }
    return { values };
  }

  /**
   * Open pull requests for a repo, each with its comments merged in —
   * a payload countUnresolvedReviewThreads can read directly. Only OPEN
   * PRs are fetched (the collector ignores the rest anyway).
   */
  async function listPullRequests(workspace, repoSlug) {
    const ws = requireSegment(workspace, "workspace");
    const repo = requireSegment(repoSlug, "repoSlug");
    const prList = await fetchAllValues(
      `${BITBUCKET_API_BASE}/repositories/${ws}/${repo}/pullrequests?state=OPEN`,
    );
    const commentsByPrId = {};
    for (const pr of prList.values) {
      if (!isPlainObject(pr) || pr.id === undefined || pr.id === null) continue;
      commentsByPrId[pr.id] = await fetchAllValues(
        `${BITBUCKET_API_BASE}/repositories/${ws}/${repo}/pullrequests/${requireSegment(String(pr.id), "pull request id")}/comments`,
      );
    }
    return mergePrComments(prList, commentsByPrId);
  }

  /**
   * Commit statuses for one commit, as a { values } envelope. When
   * `requiredKeys` is supplied, matching checks are flagged `required`
   * before the payload reaches countFailingCiChecks.
   */
  async function getCommitStatuses(workspace, repoSlug, commit, { requiredKeys } = {}) {
    const ws = requireSegment(workspace, "workspace");
    const repo = requireSegment(repoSlug, "repoSlug");
    const node = requireSegment(commit, "commit");
    const statuses = await fetchAllValues(
      `${BITBUCKET_API_BASE}/repositories/${ws}/${repo}/commit/${node}/statuses`,
    );
    return flagRequiredChecks(statuses, requiredKeys);
  }

  /** One Confluence page by id, storage + view bodies expanded. */
  async function getContentById(contentId) {
    const id = requireSegment(contentId, "contentId");
    const data = await fetchJson(
      `/wiki/rest/api/content/${id}?expand=body.storage,body.view`,
    );
    return firstContentResult(data);
  }

  /**
   * The Confluence page with an exact title in a space (the usual
   * release-notes lookup), or null when no such page exists.
   */
  async function getContentByTitle(spaceKey, title) {
    const space = requireSegment(spaceKey, "spaceKey");
    const query =
      `spaceKey=${space}` +
      `&title=${encodeURIComponent(String(title ?? ""))}` +
      `&expand=body.storage,body.view`;
    const data = await fetchJson(`/wiki/rest/api/content?${query}`);
    return firstContentResult(data);
  }

  /** One Jira project version by name, or null when it does not exist. */
  async function getProjectVersion(projectKey, versionName) {
    const key = requireSegment(projectKey, "projectKey");
    const data = await fetchJson(`/rest/api/3/project/${key}/versions`);
    return findVersion(data, versionName);
  }

  /**
   * Fetch every configured source and return the payload object
   * collectGateSignals expects: { prJson, statusesJson,
   * notesJsonOrText, branch } — with a field present only for a source
   * that was configured. Release notes come from Confluence when a page
   * is configured (`notesPageId`, or `notesSpaceKey` + `notesTitle`);
   * otherwise, when `projectKey` + `versionName` are given, the Jira
   * version's description is used. A configured source that turns out
   * empty (no notes page, no version description) contributes no notes
   * field: "nobody could look" stays distinct from "looked, missing".
   * Fetch failures propagate — a broken source must not silently read
   * as a green gate.
   */
  async function fetchGatePayloads(config = {}) {
    const {
      workspace,
      repoSlug,
      commit,
      branch,
      requiredKeys,
      notesPageId,
      notesSpaceKey,
      notesTitle,
      projectKey,
      versionName,
    } = config;

    const payloads = {};
    if (branch !== undefined) payloads.branch = branch;

    if (workspace !== undefined && repoSlug !== undefined) {
      payloads.prJson = await listPullRequests(workspace, repoSlug);
      if (commit !== undefined) {
        payloads.statusesJson = await getCommitStatuses(workspace, repoSlug, commit, {
          requiredKeys,
        });
      }
    }

    let notes;
    if (notesPageId !== undefined) {
      notes = (await getContentById(notesPageId)) ?? undefined;
    } else if (notesSpaceKey !== undefined && notesTitle !== undefined) {
      notes = (await getContentByTitle(notesSpaceKey, notesTitle)) ?? undefined;
    }
    if (notes === undefined && projectKey !== undefined && versionName !== undefined) {
      notes = notesFromVersion(await getProjectVersion(projectKey, versionName));
    }
    if (notes !== undefined) payloads.notesJsonOrText = notes;

    return payloads;
  }

  return {
    listPullRequests,
    getCommitStatuses,
    getContentById,
    getContentByTitle,
    getProjectVersion,
    fetchGatePayloads,
  };
}
