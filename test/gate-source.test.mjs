import assert from "node:assert/strict";
import test from "node:test";
import { createGateSignalProvider } from "../src/lib/gate-source.js";

/**
 * Gate-signal provider tests. The sources layer is stubbed (the
 * provider only depends on its fetchGatePayloads), while the real
 * lib/collectors.js reduces the stubbed payloads — so what is verified
 * here is the wiring: config extraction, precedence inputs, and the
 * "no gate computed" cases.
 */

function stubSources(payloads) {
  const calls = [];
  const sources = {
    fetchGatePayloads: async (config) => {
      calls.push(config);
      return payloads;
    },
  };
  return { sources, calls };
}

const FAILING_STATUSES = {
  values: [
    {
      key: "ci/tests",
      state: "FAILED",
      required: true,
      updated_on: "2026-12-02T08:05:00.000000+00:00",
    },
    {
      key: "ci/lint",
      state: "SUCCESSFUL",
      required: true,
      updated_on: "2026-12-02T08:05:00.000000+00:00",
    },
  ],
};

test("createGateSignalProvider: a sources object without fetchGatePayloads is rejected", () => {
  assert.throws(() => createGateSignalProvider(null), TypeError);
  assert.throws(() => createGateSignalProvider({}), TypeError);
});

test("no gateSource object: no fetch happens and the result is undefined", async () => {
  const { sources, calls } = stubSources({ statusesJson: FAILING_STATUSES });
  const provider = createGateSignalProvider(sources);
  assert.equal(await provider({ projectKey: "SHIP", versionName: "2.4.0" }), undefined);
  assert.equal(await provider({ projectKey: "SHIP", gateSource: "acme/widgets" }), undefined);
  assert.equal(await provider({ projectKey: "SHIP", gateSource: [1, 2] }), undefined);
  assert.equal(await provider(null), undefined);
  assert.deepEqual(calls, []);
});

test("gateSource fields are forwarded, unknown fields dropped, project/version ride along", async () => {
  const { sources, calls } = stubSources({ statusesJson: FAILING_STATUSES });
  const provider = createGateSignalProvider(sources);
  const signals = await provider({
    projectKey: "SHIP",
    versionName: "2.4.0",
    gateSource: {
      workspace: "acme",
      repoSlug: "widgets",
      commit: "a1b2c3d",
      branch: "release/2.4",
      requiredKeys: ["ci/tests"],
      notesPageId: "88412",
      apiToken: "must-not-be-forwarded",
    },
  });
  assert.deepEqual(calls, [
    {
      workspace: "acme",
      repoSlug: "widgets",
      commit: "a1b2c3d",
      branch: "release/2.4",
      requiredKeys: ["ci/tests"],
      notesPageId: "88412",
      projectKey: "SHIP",
      versionName: "2.4.0",
    },
  ]);
  assert.deepEqual(signals, { failingCiChecks: 1 });
});

test("fetched payloads that collect to nothing mean 'no gate computed'", async () => {
  const { sources } = stubSources({});
  const provider = createGateSignalProvider(sources);
  const signals = await provider({
    projectKey: "SHIP",
    versionName: "2.4.0",
    gateSource: { workspace: "acme", repoSlug: "widgets" },
  });
  assert.equal(signals, undefined);
});

test("a fetch failure propagates instead of reading as a green gate", async () => {
  const provider = createGateSignalProvider({
    fetchGatePayloads: async () => {
      throw new Error("HTTP 503");
    },
  });
  await assert.rejects(
    () =>
      provider({
        projectKey: "SHIP",
        versionName: "2.4.0",
        gateSource: { workspace: "acme", repoSlug: "widgets" },
      }),
    /HTTP 503/,
  );
});
