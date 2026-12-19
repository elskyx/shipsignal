---
name: release-readiness-review
description: Run a release readiness review for a Jira fixVersion. Computes a deterministic readiness score and GO / CAUTION / NO-GO verdict from open blockers, stale issues, and open high-priority bugs, then presents an evidence-backed brief with next actions.
allowed-tools: get-version-readiness list-release-blockers find-stale-issues
---

# Release readiness review

Use this skill when a user asks whether a release or fixVersion is ready to
ship, what is blocking it, or asks for a go/no-go assessment.

## Inputs you need

- The Jira **project key** (for example `SHIP`).
- The **fixVersion name** (for example `2.4.0`).

If either is missing, ask the user for it before calling any action. Do not
guess a version name.

Optionally, if the user volunteers cross-tool release signals — failing CI
checks, unresolved pull-request review threads, open blocker bugs,
unresolved security flags, or whether release notes are written — pass
them to `get-version-readiness` as its optional gate inputs. The gate can
only hold the verdict back, never improve it. Never invent these numbers;
omit them when the user has not provided them.

## Procedure

1. Call `get-version-readiness` with the project key and version name. This
   returns the score, verdict, counts, and the full evidence lists.
2. If the user asks specifically about blockers, call
   `list-release-blockers`. If they ask about neglected work, call
   `find-stale-issues` (default threshold: 7 days without an update; pass
   `daysWithoutUpdate` if the user names a different threshold).
3. Present the result in this order:
   - **Verdict and score first** — e.g. "NO-GO — 42/100".
   - **Progress** — done vs. total issues in the version.
   - **Release gate** — only when gate inputs were supplied: the gate
     verdict and score, each factor that cost points, and any hard-gate
     holds (an open blocker bug or security flag forces NO-GO; a failing
     CI check caps the verdict at CAUTION). The headline verdict already
     reflects the stricter of the Jira verdict and the gate verdict.
   - **Blockers** — each with its issue key, summary, and reason (blocked by
     an unresolved issue, or Highest priority). For each blocker, suggest one
     concrete next action: chase the assignee, escalate to the owner of the
     blocking issue, or descope the issue from the version.
   - **Open high-priority bugs** — keys and priorities.
   - **Stale issues** — keys with days since last update; suggest nudging
     assignees or descoping.
4. Close with a one-line recommendation that follows from the verdict:
   - GO: the version is ready; suggest tagging the release and posting the
     brief to the release ticket.
   - CAUTION: shippable only if the listed risks are accepted; name the
     smallest set of issues to fix to reach GO.
   - NO-GO: do not ship; name the blockers that must clear first.
   - UNKNOWN: the version appears empty — ask the user to check the project
     key and version name.

## Interpreting the verdict

- **GO** — score 80+, no open blockers.
- **CAUTION** — score 50–79, or minor blockers only. Risks are real but
  bounded.
- **NO-GO** — score below 50, or any open Highest-priority blocker exists.
- **UNKNOWN** — no issues were found in the version.

## Rules

- Never invent issue keys, scores, or statuses. Only report what the
  actions returned.
- If an action fails (for example the version does not exist), report the
  error plainly and ask the user to verify the project key and version name.
- Do not post comments or modify issues as part of this skill; the
  `post-release-brief` action is a separate, explicit user request.
