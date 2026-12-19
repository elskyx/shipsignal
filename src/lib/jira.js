/**
 * Jira REST helpers for ShipSignal, built on @forge/api.
 *
 * All calls run as the app (api.asApp()) so the Rovo agent, MCP tools, and
 * UI resolver share one permission story: read:jira-work for queries,
 * write:jira-work for the brief comment.
 */
import api, { route } from "@forge/api";

const ISSUE_FIELDS = [
  "summary",
  "status",
  "priority",
  "issuetype",
  "assignee",
  "updated",
  "issuelinks",
  "fixVersions",
];

function escapeJqlValue(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function ensureOk(res, what) {
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${what} failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  return res;
}

/** All fixVersions of a project: [{ id, name, released, archived, releaseDate }] */
export async function fetchVersions(projectKey) {
  const res = await ensureOk(
    await api
      .asApp()
      .requestJira(route`/rest/api/3/project/${projectKey}/versions`),
    `Fetching versions for project ${projectKey}`,
  );
  return res.json();
}

/**
 * Every issue in a fixVersion, following pagination.
 * Uses the current JQL search endpoint (POST /rest/api/3/search/jql).
 */
export async function fetchVersionIssues(projectKey, versionName) {
  const jql =
    `project = "${escapeJqlValue(projectKey)}" ` +
    `AND fixVersion = "${escapeJqlValue(versionName)}" ` +
    `ORDER BY priority DESC, updated ASC`;

  const issues = [];
  let nextPageToken;
  // Hard cap: 10 pages x 100 = 1,000 issues per version is plenty for a brief.
  for (let page = 0; page < 10; page += 1) {
    const res = await ensureOk(
      await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jql,
          fields: ISSUE_FIELDS,
          maxResults: 100,
          ...(nextPageToken ? { nextPageToken } : {}),
        }),
      }),
      `Searching issues for ${projectKey} version ${versionName}`,
    );
    const data = await res.json();
    issues.push(...(data.issues ?? []));
    if (data.isLast || !data.nextPageToken) break;
    nextPageToken = data.nextPageToken;
  }
  return issues;
}

/** Post a comment (Atlassian Document Format body) on an issue. */
export async function addComment(issueKey, adfBody) {
  const res = await ensureOk(
    await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: adfBody }),
    }),
    `Posting comment on ${issueKey}`,
  );
  return res.json();
}

/** Convert the plain-text brief into a minimal ADF document. */
export function textToAdf(text) {
  return {
    type: "doc",
    version: 1,
    content: text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => ({
        type: "paragraph",
        content: [{ type: "text", text: line }],
      })),
  };
}
