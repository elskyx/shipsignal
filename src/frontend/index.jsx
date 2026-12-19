import React, { useCallback, useEffect, useState } from "react";
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  Lozenge,
  Select,
  Stack,
  Text,
} from "@forge/react";
import { invoke, view } from "@forge/bridge";

const VERDICT_APPEARANCE = {
  GO: "success",
  CAUTION: "inprogress",
  "NO-GO": "removed",
  UNKNOWN: "default",
};

function IssueLine({ issue, suffix }) {
  return (
    <Text>
      {issue.key} — {issue.summary} ({issue.status}, {issue.priority},{" "}
      {issue.assignee}){suffix ? ` — ${suffix}` : ""}
    </Text>
  );
}

function App() {
  const [projectKey, setProjectKey] = useState(null);
  const [versions, setVersions] = useState([]);
  const [selected, setSelected] = useState(null);
  const [report, setReport] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const context = await view.getContext();
        const key = context?.extension?.project?.key;
        setProjectKey(key);
        if (key) {
          const vs = await invoke("getVersions", { projectKey: key });
          setVersions(vs);
        }
      } catch (e) {
        setError(`Could not load project context: ${e.message}`);
      }
    })();
  }, []);

  const runReadiness = useCallback(async () => {
    if (!projectKey || !selected) return;
    setLoading(true);
    setError(null);
    try {
      const result = await invoke("getReadiness", {
        projectKey,
        versionName: selected.value,
      });
      setReport(result);
    } catch (e) {
      setError(`Readiness check failed: ${e.message}`);
    } finally {
      setLoading(false);
    }
  }, [projectKey, selected]);

  return (
    <Stack space="space.200">
      <Heading as="h2">ShipSignal — release readiness</Heading>
      <Text>
        Pick a fixVersion to compute its readiness score from live Jira data:
        open blockers, stale issues, and open high-priority bugs.
      </Text>
      {error && <Text>{error}</Text>}
      <Inline space="space.100" alignBlock="center">
        <Select
          placeholder="Select a version"
          options={versions.map((v) => ({ label: v.name, value: v.name }))}
          onChange={setSelected}
        />
        <Button appearance="primary" onClick={runReadiness} isDisabled={loading || !selected}>
          {loading ? "Checking…" : "Check readiness"}
        </Button>
      </Inline>

      {report && (
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center">
            <Heading as="h3">
              {report.score === null ? "No score" : `Score ${report.score}/100`}
            </Heading>
            <Lozenge appearance={VERDICT_APPEARANCE[report.verdict] ?? "default"}>
              {report.verdict}
            </Lozenge>
          </Inline>
          <Text>
            {report.doneIssues}/{report.totalIssues} issues done.
          </Text>
          {report.note && <Text>{report.note}</Text>}

          <Heading as="h4">Open blockers ({report.blockers.length})</Heading>
          {report.blockers.length === 0 && <Text>None. Nothing is hard-blocking this release.</Text>}
          {report.blockers.map((b) => (
            <IssueLine key={b.key} issue={b} suffix={b.reasons.join("; ")} />
          ))}

          <Heading as="h4">Open high-priority bugs ({report.openHighBugs.length})</Heading>
          {report.openHighBugs.map((b) => (
            <IssueLine key={b.key} issue={b} />
          ))}

          <Heading as="h4">
            Stale issues ({report.staleIssues.length}) — untouched for {report.staleDays}+ days
          </Heading>
          {report.staleIssues.map((s) => (
            <IssueLine key={s.key} issue={s} suffix={`${s.daysStale} days stale`} />
          ))}
          <Box>
            <Text>
              Tip: ask the ShipSignal Analyst in Rovo Chat — "Is version{" "}
              {selected?.value} ready to ship?" — or post the brief onto your
              release ticket with the Post release brief action.
            </Text>
          </Box>
        </Stack>
      )}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
