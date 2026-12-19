# ShipSignal — Release Readiness for Jira

**Codegeist 2026 entry** (Apps for Software Teams).

ShipSignal answers *"is this version actually safe to ship?"* with a
deterministic, evidence-backed GO / CAUTION / NO-GO brief computed from live
Jira data — open blockers, stale issues, and open high-priority bugs — shown
on a **Jira project page** dashboard (UI Kit).

## Actions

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

## Setup (requires an Atlassian account)

1. Create a free Atlassian account and a free Atlassian Cloud developer site
   with Jira on it (https://developer.atlassian.com/cloud/).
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
   in-progress / blocked / stale issues, then open the ShipSignal project
   page to see the readiness score and verdict.

## Permissions

`read:jira-work` (versions, JQL search, issue links) and `write:jira-work`
(only for the `post-release-brief` comment). Nothing else; no external
network calls.

## Status

Dashboard renders in production on the entrant's Jira site; scoring engine
covered by passing unit tests (105/105). Demo video and Devpost submission
pending.
