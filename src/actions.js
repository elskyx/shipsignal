/**
 * ShipSignal action handlers.
 *
 * These four functions back every surface of the app:
 *  - the ShipSignal Analyst Rovo agent (via the `action` modules),
 *  - the release-readiness-review skill (same actions as dependencies),
 *  - the ShipSignal MCP server (the same actions exposed as MCP tools).
 *
 * Forge invokes an action's function with the action inputs as the payload.
 *
 * `getVersionReadiness` and `postReleaseBrief` also accept optional
 * cross-tool release-gate signals (Bitbucket PR review threads, CI check
 * status, release-notes presence, …) — as a nested `gateSignals` object
 * or as individual payload fields (see lib/gate-input.js). When supplied,
 * the gate verdict is merged conservatively into the headline verdict
 * and the brief gains a gate section. When the payload supplies none but
 * carries a `gateSource` configuration, the injected gate-signal
 * provider fetches and collects the signals automatically (see
 * lib/gate-source.js); the production handlers bind the real provider
 * from lib/gate-runtime.js. When neither is present, the report is the
 * Jira-only computation, unchanged.
 *
 * The handlers are built by `createActions` around a Jira data layer so
 * tests can inject stubs; the module-level exports are the production
 * handlers bound to the real @forge/api-backed helpers.
 */
import {
  addComment as defaultAddComment,
  fetchVersionIssues as defaultFetchVersionIssues,
  textToAdf,
} from "./lib/jira.js";
import { computeReadiness, formatBrief } from "./lib/readiness.js";
import { extractGateSignals } from "./lib/gate-input.js";
import { gateSignalProvider as defaultGateSignalProvider } from "./lib/gate-runtime.js";

function requireInputs(payload, names) {
  const missing = names.filter(
    (name) => payload?.[name] === undefined || payload?.[name] === "",
  );
  if (missing.length > 0) {
    throw new Error(
      `Missing required input(s): ${missing.join(", ")}. ` +
        "Provide the Jira project key and the fixVersion name.",
    );
  }
}

export function createActions(jira = {}, gateSignalProvider = null) {
  const fetchVersionIssues =
    jira.fetchVersionIssues ?? defaultFetchVersionIssues;
  const addComment = jira.addComment ?? defaultAddComment;
  const fetchGateSignals =
    typeof gateSignalProvider === "function" ? gateSignalProvider : null;

  async function buildReport(payload, options = {}) {
    requireInputs(payload, ["projectKey", "versionName"]);
    const issues = await fetchVersionIssues(
      payload.projectKey,
      payload.versionName,
    );
    return computeReadiness(issues, options);
  }

  // computeReadiness options carrying the gate signals, or no gate at
  // all. Caller-supplied signals win outright (the provider is not even
  // called); otherwise the provider gets its chance when the payload
  // carries a `gateSource` configuration.
  async function gateOptions(payload) {
    const supplied = extractGateSignals(payload);
    if (supplied) return { gateSignals: supplied };
    // The provider runs only on an otherwise-valid payload: a fetch
    // failure must never mask the missing-inputs error buildReport is
    // about to raise.
    const inputsPresent =
      typeof payload?.projectKey === "string" &&
      payload.projectKey !== "" &&
      typeof payload?.versionName === "string" &&
      payload.versionName !== "";
    if (fetchGateSignals && inputsPresent) {
      const fetched = await fetchGateSignals(payload);
      if (fetched) return { gateSignals: fetched };
    }
    return {};
  }

  async function getVersionReadiness(payload) {
    const report = await buildReport(payload, await gateOptions(payload));
    return {
      projectKey: payload.projectKey,
      versionName: payload.versionName,
      ...report,
      brief: formatBrief(report, payload.projectKey, payload.versionName),
    };
  }

  async function listReleaseBlockers(payload) {
    const report = await buildReport(payload);
    return {
      projectKey: payload.projectKey,
      versionName: payload.versionName,
      blockerCount: report.blockers.length,
      blockers: report.blockers,
    };
  }

  async function findStaleIssues(payload) {
    const days =
      typeof payload?.daysWithoutUpdate === "number" && payload.daysWithoutUpdate > 0
        ? Math.floor(payload.daysWithoutUpdate)
        : 7;
    const report = await buildReport(payload, { staleDays: days });
    return {
      projectKey: payload.projectKey,
      versionName: payload.versionName,
      daysWithoutUpdate: days,
      staleCount: report.staleIssues.length,
      staleIssues: report.staleIssues,
    };
  }

  async function postReleaseBrief(payload) {
    requireInputs(payload, ["projectKey", "versionName", "issueKey"]);
    const report = await buildReport(payload, await gateOptions(payload));
    const brief = formatBrief(report, payload.projectKey, payload.versionName);
    const comment = await addComment(payload.issueKey, textToAdf(brief));
    return {
      posted: true,
      issueKey: payload.issueKey,
      commentId: comment?.id ?? null,
      verdict: report.verdict,
      score: report.score,
    };
  }

  return {
    getVersionReadiness,
    listReleaseBlockers,
    findStaleIssues,
    postReleaseBrief,
  };
}

const defaultActions = createActions({}, defaultGateSignalProvider);

export const getVersionReadiness = defaultActions.getVersionReadiness;
export const listReleaseBlockers = defaultActions.listReleaseBlockers;
export const findStaleIssues = defaultActions.findStaleIssues;
export const postReleaseBrief = defaultActions.postReleaseBrief;
