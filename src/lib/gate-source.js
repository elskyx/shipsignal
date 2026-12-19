/**
 * ShipSignal automatic gate-signal provider.
 *
 * Builds the provider the action layer and the UI resolver call when a
 * payload carries no caller-supplied gate signals: it reads the payload's
 * `gateSource` configuration, fetches the raw payloads through
 * lib/sources.js, and reduces them with lib/collectors.js. The result is
 * a gateSignals object in exactly the shape lib/gate-input.js produces
 * for caller-supplied signals, so downstream nothing can tell the two
 * apart.
 *
 * `gateSource` fields (all optional individually; a source is fetched
 * only when its fields are present — see fetchGatePayloads):
 *   workspace, repoSlug   Bitbucket repo for PR review threads
 *   commit                commit whose CI statuses are read (needs the
 *                         workspace/repoSlug pair)
 *   branch                destination-branch filter for the PR collector
 *   requiredKeys          CI check keys branch protection requires
 *   notesPageId           Confluence release-notes page, by id …
 *   notesSpaceKey + notesTitle   … or by space and exact title
 *
 * The payload's own projectKey/versionName always ride along, so the
 * Jira version description remains the release-notes fallback. Unknown
 * gateSource fields are dropped, never forwarded.
 *
 * Returns undefined when the payload has no `gateSource` object, or when
 * the fetched payloads collect to no signals at all: both mean "no gate
 * was computed", and the caller falls back to the Jira-only report —
 * the pre-existing behaviour, unchanged. Fetch failures propagate: a
 * broken source must not silently read as a green gate.
 */
import { collectGateSignals } from "./collectors.js";

const GATE_SOURCE_FIELDS = Object.freeze([
  "workspace",
  "repoSlug",
  "commit",
  "branch",
  "requiredKeys",
  "notesPageId",
  "notesSpaceKey",
  "notesTitle",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createGateSignalProvider(sources) {
  if (sources == null || typeof sources.fetchGatePayloads !== "function") {
    throw new TypeError(
      "createGateSignalProvider: expected the sources object built by createSources",
    );
  }

  return async function gateSignalsFromSources(payload) {
    if (!isPlainObject(payload) || !isPlainObject(payload.gateSource)) {
      return undefined;
    }
    const config = {};
    for (const field of GATE_SOURCE_FIELDS) {
      if (payload.gateSource[field] !== undefined) {
        config[field] = payload.gateSource[field];
      }
    }
    if (typeof payload.projectKey === "string") config.projectKey = payload.projectKey;
    if (typeof payload.versionName === "string") config.versionName = payload.versionName;

    const signals = collectGateSignals(await sources.fetchGatePayloads(config));
    return Object.keys(signals).length > 0 ? signals : undefined;
  };
}
