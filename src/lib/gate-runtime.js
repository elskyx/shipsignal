/**
 * Production wiring for automatic gate signals.
 *
 * The composition the Forge runtime uses: the real @forge/api adapter
 * (lib/forge-fetch.js) under the sources layer (lib/sources.js) under
 * the gate-signal provider (lib/gate-source.js). src/actions.js and
 * src/resolvers.js bind this provider by default; tests never touch
 * this module — they inject stubs through the factories instead.
 */
import { fetchJson } from "./forge-fetch.js";
import { createSources } from "./sources.js";
import { createGateSignalProvider } from "./gate-source.js";

export const gateSignalProvider = createGateSignalProvider(
  createSources(fetchJson),
);
