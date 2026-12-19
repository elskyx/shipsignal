import assert from "node:assert/strict";
import test from "node:test";
import { createForgeFetch, fetchJson } from "../src/lib/forge-fetch.js";
import { BITBUCKET_API_BASE } from "../src/lib/sources.js";

/**
 * Forge fetch adapter tests. The @forge/api module is stubbed through
 * createForgeFetch's dependency injection — the stub records which
 * product method each URL routed to and the Route value it received,
 * and answers with canned responses. No Forge runtime is involved.
 */

function jsonResponse(body, { status = 200 } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

// routes: { "jira /rest/api/3/…": response, … } keyed by product + the
// Route value the adapter must produce for the URL.
function stubForgeApi(routes = {}) {
  const calls = [];
  const respond = (product) => async (routeArg) => {
    calls.push({ product, url: routeArg.value });
    const key = `${product} ${routeArg.value}`;
    if (Object.hasOwn(routes, key)) return routes[key];
    throw new Error(`unexpected Forge request: ${key}`);
  };
  const forgeApi = {
    asApp: () => ({
      requestJira: respond("jira"),
      requestConfluence: respond("confluence"),
      requestBitbucket: respond("bitbucket"),
    }),
  };
  return { forgeApi, calls };
}

test("createForgeFetch: a module without asApp() is rejected", () => {
  assert.throws(() => createForgeFetch(null), TypeError);
  assert.throws(() => createForgeFetch(undefined), TypeError);
  assert.throws(() => createForgeFetch({}), TypeError);
  assert.throws(() => createForgeFetch({ asApp: "nope" }), TypeError);
});

test("the production binding is a function (built without touching the runtime)", () => {
  assert.equal(typeof fetchJson, "function");
});

test("a /rest/ path routes to requestJira and the JSON body is parsed", async () => {
  const payload = [{ id: "10002", name: "2.4.0" }];
  const { forgeApi, calls } = stubForgeApi({
    "jira /rest/api/3/project/SHIP/versions": jsonResponse(payload),
  });
  const fetchJsonStub = createForgeFetch(forgeApi);
  const data = await fetchJsonStub("/rest/api/3/project/SHIP/versions");
  assert.deepEqual(data, payload);
  assert.deepEqual(calls, [
    { product: "jira", url: "/rest/api/3/project/SHIP/versions" },
  ]);
});

test("a /wiki/ path routes to requestConfluence, query string intact", async () => {
  const url =
    "/wiki/rest/api/content?spaceKey=REL&title=Release%20notes&expand=body.storage,body.view";
  const { forgeApi, calls } = stubForgeApi({
    [`confluence ${url}`]: jsonResponse({ results: [], size: 0 }),
  });
  const fetchJsonStub = createForgeFetch(forgeApi);
  assert.deepEqual(await fetchJsonStub(url), { results: [], size: 0 });
  assert.deepEqual(calls, [{ product: "confluence", url }]);
});

test("an absolute Bitbucket URL routes to requestBitbucket with the origin stripped", async () => {
  const url = `${BITBUCKET_API_BASE}/repositories/acme/widgets/pullrequests?state=OPEN`;
  const routeValue = "/2.0/repositories/acme/widgets/pullrequests?state=OPEN";
  const { forgeApi, calls } = stubForgeApi({
    [`bitbucket ${routeValue}`]: jsonResponse({ values: [] }),
  });
  const fetchJsonStub = createForgeFetch(forgeApi);
  assert.deepEqual(await fetchJsonStub(url), { values: [] });
  assert.deepEqual(calls, [{ product: "bitbucket", url: routeValue }]);
});

test("URLs no product owns are refused before any request is made", async () => {
  const { forgeApi, calls } = stubForgeApi();
  const fetchJsonStub = createForgeFetch(forgeApi);
  await assert.rejects(() => fetchJsonStub("https://example.com/rest/api/3/x"), /no Forge product route/);
  await assert.rejects(() => fetchJsonStub("rest/api/3/project/SHIP/versions"), /no Forge product route/);
  await assert.rejects(() => fetchJsonStub("/graphql"), /no Forge product route/);
  await assert.rejects(() => fetchJsonStub(42), TypeError);
  await assert.rejects(() => fetchJsonStub(""), TypeError);
  assert.deepEqual(calls, []);
});

test("a non-2xx response throws with the status and a body snippet", async () => {
  const { forgeApi } = stubForgeApi({
    "jira /rest/api/3/project/NOPE/versions": jsonResponse(
      { errorMessages: ["No project could be found with key 'NOPE'."] },
      { status: 404 },
    ),
  });
  const fetchJsonStub = createForgeFetch(forgeApi);
  await assert.rejects(
    () => fetchJsonStub("/rest/api/3/project/NOPE/versions"),
    (err) =>
      /Jira GET \/rest\/api\/3\/project\/NOPE\/versions failed \(HTTP 404\)/.test(
        err.message,
      ) && err.message.includes("No project could be found"),
  );
});

test("a 2xx body that is not JSON throws a parse error, not a bare SyntaxError", async () => {
  const { forgeApi } = stubForgeApi({
    "confluence /wiki/rest/api/content/88412?expand=body.storage,body.view":
      jsonResponse("<html>proxy error page</html>"),
  });
  const fetchJsonStub = createForgeFetch(forgeApi);
  await assert.rejects(
    () =>
      fetchJsonStub("/wiki/rest/api/content/88412?expand=body.storage,body.view"),
    (err) => /returned invalid JSON \(HTTP 200\)/.test(err.message) && !(err instanceof SyntaxError),
  );
});

test("an empty body parses to null (the mappings' 'nothing there')", async () => {
  const { forgeApi } = stubForgeApi({
    "jira /rest/api/3/project/SHIP/versions": {
      ok: true,
      status: 204,
      text: async () => "",
      json: async () => {
        throw new Error("no body");
      },
    },
  });
  const fetchJsonStub = createForgeFetch(forgeApi);
  assert.equal(await fetchJsonStub("/rest/api/3/project/SHIP/versions"), null);
});

test("a client missing the needed product method is a TypeError", async () => {
  const forgeApi = { asApp: () => ({ requestJira: async () => jsonResponse({}) }) };
  const fetchJsonStub = createForgeFetch(forgeApi);
  await assert.rejects(
    () => fetchJsonStub("/wiki/rest/api/content/88412"),
    (err) => err instanceof TypeError && /no requestConfluence method/.test(err.message),
  );
});

test("an unusable response object is a TypeError, not a crash downstream", async () => {
  const forgeApi = {
    asApp: () => ({ requestJira: async () => ({ status: "200" }) }),
  };
  const fetchJsonStub = createForgeFetch(forgeApi);
  await assert.rejects(
    () => fetchJsonStub("/rest/api/3/project/SHIP/versions"),
    TypeError,
  );
});
