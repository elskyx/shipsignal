/**
 * ShipSignal Forge fetch adapter.
 *
 * Implements the `fetchJson(url) -> Promise<parsed JSON>` contract that
 * lib/sources.js is built around, on top of @forge/api's product
 * request methods (api.asApp().requestJira / requestConfluence /
 * requestBitbucket). The URL alone decides the product:
 *
 *   /rest/api/...                          -> Jira
 *   /wiki/...                              -> Confluence
 *   https://api.bitbucket.org/2.0/...      -> Bitbucket (the origin is
 *     stripped; requestBitbucket routes are API-relative)
 *
 * Anything else is refused: a URL this adapter cannot place is a
 * programming error in the caller, not a fetch failure. Forge product
 * methods only accept Route objects, so site-relative paths — built by
 * lib/sources.js from encodeURIComponent'd segments — are wrapped with
 * assumeTrustedRoute, and absolute Bitbucket URLs go through
 * routeFromAbsolute, which validates them as URLs before stripping the
 * origin.
 *
 * Responses are read as text and parsed here so failures are explicit:
 * a non-2xx status throws with the status and a body snippet (the same
 * shape lib/jira.js's ensureOk produces), and a 2xx body that is not
 * valid JSON throws instead of leaking a bare SyntaxError. An empty
 * body (204, or a bodyless 200) parses to null, which the sources
 * mappings already treat as "nothing there". Errors propagate by
 * design — lib/sources.js documents that a broken source must not
 * silently read as a green gate.
 *
 * The @forge/api module is injected into `createForgeFetch` (the house
 * factory-injection pattern), so tests drive the adapter with a stub;
 * the module-level `fetchJson` is the production binding.
 */
import api, { assumeTrustedRoute, routeFromAbsolute } from "@forge/api";
import { BITBUCKET_API_BASE } from "./sources.js";

const BODY_SNIPPET = 300;

function productFor(url, forgeApi) {
  const client = forgeApi.asApp();
  if (url === BITBUCKET_API_BASE || url.startsWith(`${BITBUCKET_API_BASE}/`)) {
    return {
      product: "Bitbucket",
      request: client.requestBitbucket,
      route: routeFromAbsolute(url),
    };
  }
  if (url.startsWith("/wiki/")) {
    return {
      product: "Confluence",
      request: client.requestConfluence,
      route: assumeTrustedRoute(url),
    };
  }
  if (url.startsWith("/rest/")) {
    return {
      product: "Jira",
      request: client.requestJira,
      route: assumeTrustedRoute(url),
    };
  }
  throw new Error(
    `fetchJson: no Forge product route for URL ${JSON.stringify(url)} — ` +
      "expected a /rest/ (Jira) or /wiki/ (Confluence) path, or a " +
      `${BITBUCKET_API_BASE} URL`,
  );
}

export function createForgeFetch(forgeApi) {
  if (forgeApi == null || typeof forgeApi.asApp !== "function") {
    throw new TypeError(
      "createForgeFetch: expected the @forge/api module (an object with asApp())",
    );
  }

  return async function fetchJson(url) {
    if (typeof url !== "string" || url.length === 0) {
      throw new TypeError(
        `fetchJson: url must be a non-empty string, got ${typeof url}`,
      );
    }
    const { product, request, route } = productFor(url, forgeApi);
    if (typeof request !== "function") {
      throw new TypeError(
        `fetchJson: @forge/api asApp() exposes no request${product} method`,
      );
    }
    const res = await request(route);
    if (
      res === null ||
      typeof res !== "object" ||
      typeof res.status !== "number" ||
      typeof res.text !== "function"
    ) {
      throw new TypeError(
        `fetchJson: ${product} request for ${url} returned an unusable response`,
      );
    }
    const bodyText = await res.text();
    if (!res.ok) {
      throw new Error(
        `fetchJson: ${product} GET ${url} failed (HTTP ${res.status}): ` +
          bodyText.slice(0, BODY_SNIPPET),
      );
    }
    if (bodyText.trim().length === 0) return null;
    try {
      return JSON.parse(bodyText);
    } catch {
      throw new Error(
        `fetchJson: ${product} GET ${url} returned invalid JSON ` +
          `(HTTP ${res.status}): ${bodyText.slice(0, BODY_SNIPPET)}`,
      );
    }
  };
}

/** Production binding: the real @forge/api module. */
export const fetchJson = createForgeFetch(api);
