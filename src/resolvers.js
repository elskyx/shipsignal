/**
 * Resolver for the ShipSignal Jira project page (UI Kit).
 * The frontend invokes these definitions via @forge/bridge `invoke`.
 *
 * `getReadiness` accepts the same optional release-gate signals as the
 * get-version-readiness action (nested `gateSignals` object or individual
 * payload fields — see lib/gate-input.js), so the dashboard can show the
 * same conservatively merged verdict the agent reports. A payload with a
 * `gateSource` configuration and no supplied signals gets its signals
 * fetched and collected automatically by the injected gate-signal
 * provider; the production resolver binds the real one from
 * lib/gate-runtime.js.
 *
 * Definitions are built by `buildResolver` around a Jira data layer so
 * tests can inject stubs; the exported `handler` is the production
 * resolver bound to the real @forge/api-backed helpers.
 */
import ResolverModule from "@forge/resolver";
import {
  fetchVersionIssues as defaultFetchVersionIssues,
  fetchVersions as defaultFetchVersions,
} from "./lib/jira.js";
import { computeReadiness } from "./lib/readiness.js";
import { extractGateSignals } from "./lib/gate-input.js";
import { gateSignalProvider as defaultGateSignalProvider } from "./lib/gate-runtime.js";

// @forge/resolver ships a CommonJS build whose class sits on `.default`
// under some loaders; unwrap defensively (a no-op in the Forge runtime,
// where the default import is the class itself).
const Resolver = ResolverModule?.default ?? ResolverModule;

export function buildResolver(jira = {}, gateSignalProvider = null) {
  const fetchVersionIssues =
    jira.fetchVersionIssues ?? defaultFetchVersionIssues;
  const fetchVersions = jira.fetchVersions ?? defaultFetchVersions;
  const fetchGateSignals =
    typeof gateSignalProvider === "function" ? gateSignalProvider : null;

  const resolver = new Resolver();

  resolver.define("getVersions", async ({ payload }) => {
    const versions = await fetchVersions(payload.projectKey);
    return versions
      .filter((v) => !v.archived)
      .map((v) => ({
        id: v.id,
        name: v.name,
        released: Boolean(v.released),
        releaseDate: v.releaseDate ?? null,
      }));
  });

  resolver.define("getReadiness", async ({ payload }) => {
    const issues = await fetchVersionIssues(
      payload.projectKey,
      payload.versionName,
    );
    // Caller-supplied signals win; the provider is the fallback, and
    // only for payloads that carry a `gateSource` configuration.
    let gateSignals = extractGateSignals(payload);
    if (!gateSignals && fetchGateSignals) {
      gateSignals = await fetchGateSignals(payload);
    }
    return computeReadiness(issues, gateSignals ? { gateSignals } : {});
  });

  return resolver;
}

export const handler = buildResolver({}, defaultGateSignalProvider).getDefinitions();
