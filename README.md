# ShipSignal — Release Readiness Copilot for Jira

**Codegeist 2026 entry** (Apps for Software Teams; bonus tracks: Best Agents —
Rovo/Assignable agents, and Best app with Atlassian MCP).

ShipSignal answers *"is this version actually safe to ship?"* with a
deterministic, evidence-backed GO / CAUTION / NO-GO brief computed from live
Jira data — open blockers, stale issues, and open high-priority bugs — through
three surfaces that share one action layer:

- **ShipSignal Analyst**, a Rovo agent (`rovo:agent`) with a
  `release-readiness-review` skill (`rovo:skill`),
- an **MCP server** (`rovo:mcp`) exposing the same tools to external agents,
- a **Jira project page** dashboard (UI Kit).

## Actions / MCP tools

| Action | Verb | Inputs | What it returns |
|---|---|---|---|
| `get-version-readiness` | GET | `projectKey`, `versionName` | Score 0–100, verdict, counts, evidence lists, text brief |
| `list-release-blockers` | GET | `projectKey`, `versionName` | Open issues blocked by unresolved links or at Highest priority |
| `find-stale-issues` | GET | `projectKey`, `versionName`, `daysWithoutUpdate?` | Open issues untouched for N days (default 7) |
| `post-release-brief` | POST | `projectKey`, `versionName`, `issueKey` | Posts the brief as a comment on the issue; returns the comment ID |

Scoring lives in `src/lib/readiness.js` — pure functions, no Forge imports —
and is covered by unit tests that run anywhere:

```bash
npm test        # node --test, no Atlassian account needed
```

## Setup (requires the entrant's Atlassian account)

1. Create a free Atlassian account and a free Atlassian Cloud developer site
   with Jira on it, and activate **Rovo** on the site
   (https://developer.atlassian.com/cloud/).
2. Install the Forge CLI (≥ 13.3.0) and log in with an Atlassian API token:
   ```bash
   npm install -g @forge/cli@latest
   forge login
   ```
3. Register the app (writes the real app ID into `manifest.yml`, replacing
   the placeholder) and install dependencies:
   ```bash
   forge create        # or: forge register
   npm install
   ```
4. Validate, deploy, install:
   ```bash
   forge lint
   forge deploy
   forge install --site <your-site>.atlassian.net --product jira
   ```
5. Seed a demo project: create a project, a fixVersion, and a mix of done /
   in-progress / blocked / stale issues, then ask the ShipSignal Analyst in
   Rovo Chat: *"Is version 2.4.0 ready to ship?"*

## Permissions

`read:jira-work` (versions, JQL search, issue links) and `write:jira-work`
(only for the `post-release-brief` comment). Nothing else; no external
network calls, no Forge LLM usage.

## Status

Account-free scaffold: manifest, handlers, Jira data layer, scoring engine
with passing unit tests, UI skeleton, skill playbook. Pending (needs the
entrant's Atlassian account): `forge create` app ID, `forge lint` validation
of the Preview modules (`rovo:skill`, `rovo:mcp`), deploy/install, live
testing, demo video, Devpost submission. See `../findings.md` for the full
plan and milestones.
