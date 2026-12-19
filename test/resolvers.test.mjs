import assert from "node:assert/strict";
import test from "node:test";
import { buildResolver } from "../src/resolvers.js";

/**
 * Resolver tests. The resolver is built with a stubbed Jira data layer
 * (buildResolver dependency injection) and invoked through the real
 * @forge/resolver definitions envelope — no live Atlassian calls.
 */

function issue(key) {
  return {
    key,
    fields: {
      summary: `Issue ${key}`,
      status: { name: "Done", statusCategory: { key: "done" } },
      priority: { name: "Medium" },
      issuetype: { name: "Story" },
      assignee: { displayName: "Ada" },
      updated: new Date().toISOString(),
      issuelinks: [],
      fixVersions: [{ name: "2.4.0" }],
    },
  };
}

function stubResolver(overrides = {}) {
  return buildResolver({
    fetchVersionIssues: async () => [issue("SHIP-1"), issue("SHIP-2")],
    fetchVersions: async () => [
      { id: "100", name: "2.4.0", released: false, archived: false, releaseDate: "2026-12-20" },
      { id: "101", name: "2.3.0", released: true, archived: true, releaseDate: "2026-11-01" },
    ],
    ...overrides,
  });
}

async function invoke(resolver, functionKey, payload) {
  const definitions = resolver.getDefinitions();
  return definitions({ call: { functionKey, payload }, context: {} });
}

test("getVersions filters archived versions and maps the fields the UI needs", async () => {
  const versions = await invoke(stubResolver(), "getVersions", {
    projectKey: "SHIP",
  });
  assert.deepEqual(versions, [
    { id: "100", name: "2.4.0", released: false, releaseDate: "2026-12-20" },
  ]);
});

test("getReadiness without gate signals: Jira-only report, no gate", async () => {
  const r = await invoke(stubResolver(), "getReadiness", {
    projectKey: "SHIP",
    versionName: "2.4.0",
  });
  assert.equal(r.score, 100);
  assert.equal(r.verdict, "GO");
  assert.equal(r.gate, undefined);
});

test("getReadiness with flat gate fields merges the gate verdict conservatively", async () => {
  const r = await invoke(stubResolver(), "getReadiness", {
    projectKey: "SHIP",
    versionName: "2.4.0",
    failingCiChecks: 1,
    releaseNotesPresent: true,
  });
  assert.equal(r.gate.score, 85);
  assert.equal(r.gate.verdict, "CAUTION");
  assert.equal(r.verdict, "CAUTION");
  assert.equal(r.score, 100);
});

test("getReadiness with a nested gateSignals object honours hard gates", async () => {
  const r = await invoke(stubResolver(), "getReadiness", {
    projectKey: "SHIP",
    versionName: "2.4.0",
    gateSignals: { securityFlags: 1, releaseNotesPresent: true },
  });
  assert.equal(r.gate.verdict, "NO-GO");
  assert.deepEqual(r.gate.hardGates, ["1 unresolved security flag(s)"]);
  assert.equal(r.verdict, "NO-GO");
});

test("getReadiness auto-fetches gate signals through the injected provider", async () => {
  const providerCalls = [];
  const provider = async (payload) => {
    providerCalls.push(payload);
    return { failingCiChecks: 1, releaseNotesPresent: true };
  };
  const resolver = buildResolver(
    {
      fetchVersionIssues: async () => [issue("SHIP-1"), issue("SHIP-2")],
      fetchVersions: async () => [],
    },
    provider,
  );
  const payload = {
    projectKey: "SHIP",
    versionName: "2.4.0",
    gateSource: { workspace: "acme", repoSlug: "widgets" },
  };
  const r = await invoke(resolver, "getReadiness", payload);
  assert.deepEqual(providerCalls, [payload]);
  assert.equal(r.gate.score, 85);
  assert.equal(r.verdict, "CAUTION");
});

test("getReadiness: supplied signals win and the provider stays unused", async () => {
  let providerCalls = 0;
  const provider = async () => {
    providerCalls += 1;
    return { blockerBugs: 3 };
  };
  const resolver = buildResolver(
    {
      fetchVersionIssues: async () => [issue("SHIP-1"), issue("SHIP-2")],
      fetchVersions: async () => [],
    },
    provider,
  );
  const r = await invoke(resolver, "getReadiness", {
    projectKey: "SHIP",
    versionName: "2.4.0",
    releaseNotesPresent: true,
    gateSource: { workspace: "acme", repoSlug: "widgets" },
  });
  assert.equal(providerCalls, 0);
  assert.equal(r.gate.score, 100);
  assert.equal(r.verdict, "GO");
});
