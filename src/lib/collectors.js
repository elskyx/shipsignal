/**
 * ShipSignal gate-signal collectors.
 *
 * Pure functions — no Forge, Jira, or Bitbucket dependencies — that turn
 * raw API-shaped JSON payloads into the normalised gate signals consumed
 * by lib/scorecard.js (and normalised by lib/gate-input.js). This is the
 * layer that will let the action layer feed the release gate
 * *automatically* instead of relying on caller-supplied counts: a future
 * fetch layer (lib/jira.js-style, using @forge/api / web triggers) hands
 * the payloads it fetched to these functions and passes the result
 * straight into evaluateReleaseGate as `gateSignals`.
 *
 * Expected payload shapes (public Bitbucket Cloud REST 2.0 and
 * Confluence Cloud REST shapes; see each function for details):
 *
 *   - Pull requests: the paginated list envelope from
 *     GET /2.0/repositories/{workspace}/{repo_slug}/pullrequests,
 *     with each PR's comments (GET .../pullrequests/{id}/comments)
 *     merged in under a `comments` field by the fetch layer.
 *   - Commit statuses: the paginated envelope from
 *     GET /2.0/repositories/{workspace}/{repo_slug}/commit/{node}/statuses.
 *   - Release notes: a Confluence content object
 *     (GET /wiki/rest/api/content/{id}?expand=body.storage) or a plain
 *     string such as a Jira version `description`.
 *
 * Tolerance policy (mirrors lib/gate-input.js): malformed *entries*
 * inside a payload are skipped, never fatal — one weird comment must not
 * sink a release decision. A top-level payload of an entirely wrong type
 * (a number, a boolean) throws TypeError, because that is a programming
 * error in the fetch layer, not data noise.
 */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Unwrap a Bitbucket/Confluence paginated envelope ({ values: [...] })
 * or a bare array into a plain array. Returns null when the value is
 * neither — callers decide whether that is an error or an empty list.
 */
function unwrapValues(payload) {
  if (Array.isArray(payload)) return payload;
  if (isPlainObject(payload) && Array.isArray(payload.values)) return payload.values;
  return null;
}

function requirePayload(payload, fnName) {
  if (payload === undefined || payload === null) return;
  if (typeof payload !== "object") {
    throw new TypeError(`${fnName}: payload must be an object or array, got ${typeof payload}`);
  }
}

// ---------------------------------------------------------------------
// 1. Unresolved review threads from Bitbucket pull requests
// ---------------------------------------------------------------------

/**
 * Count unresolved review threads in Bitbucket pull requests.
 *
 * Payload: the PR list envelope from
 *   GET /2.0/repositories/{workspace}/{repo_slug}/pullrequests
 *     -> { size, page, pagelen, next, values: [PullRequest, ...] }
 * A bare array of PRs, or a single PR object, is also accepted.
 *
 * Each PullRequest is expected to carry its review comments merged in by
 * the fetch layer under `comments` — either the paginated envelope from
 *   GET /2.0/repositories/{workspace}/{repo_slug}/pullrequests/{id}/comments
 *     -> { values: [Comment, ...] }
 * or a bare array of Comment objects. A PR with no `comments` field
 * contributes 0 (the fetch layer simply did not load them).
 *
 * Relevant fields:
 *   PullRequest.state                    "OPEN" | "MERGED" | "DECLINED" | ...
 *   PullRequest.destination.branch.name  the branch the PR merges into
 *   Comment.parent                       present on replies; absent on
 *                                        top-level (thread-root) comments
 *   Comment.resolution                   null/absent while the thread is
 *                                        unresolved; an object
 *                                        ({ user, created_on }) once a
 *                                        reviewer resolves the thread
 *   Comment.deleted                      true for deleted comments
 *
 * Counting rules:
 *   - Only OPEN pull requests count: threads on merged/declined PRs no
 *     longer block anything.
 *   - When `branch` is given, only PRs whose destination branch name
 *     matches it exactly count (e.g. "release/2.4"). Without a branch,
 *     every open PR in the payload counts.
 *   - A "thread" is a top-level comment (no `parent`). Replies belong to
 *     their root's thread and are never counted separately, however many
 *     there are — the gate signal is "threads still requesting changes".
 *   - A thread counts when its root comment is not deleted and has no
 *     `resolution` yet.
 *
 * @param {object|Array} prJson  PR list envelope, array, or single PR.
 * @param {{branch?: string}} [options]
 * @returns {number} unresolved review thread count (>= 0)
 */
export function countUnresolvedReviewThreads(prJson, { branch } = {}) {
  requirePayload(prJson, "countUnresolvedReviewThreads");
  if (prJson === undefined || prJson === null) return 0;

  let prs = unwrapValues(prJson);
  if (prs === null) {
    // A single PR object (it has a destination and/or a comments field).
    if (isPlainObject(prJson) && ("destination" in prJson || "comments" in prJson)) {
      prs = [prJson];
    } else {
      throw new TypeError(
        "countUnresolvedReviewThreads: payload is neither a PR list envelope, an array, nor a single pull request object",
      );
    }
  }

  let count = 0;
  for (const pr of prs) {
    if (!isPlainObject(pr)) continue;
    // A missing state is treated as not-open: only a PR the API
    // explicitly reports as OPEN can block the release.
    if (pr.state !== "OPEN") continue;
    if (branch !== undefined) {
      const target = pr.destination?.branch?.name;
      if (target !== branch) continue;
    }
    const comments = unwrapValues(pr.comments) ?? [];
    for (const comment of comments) {
      if (!isPlainObject(comment)) continue;
      if (comment.parent) continue; // a reply — part of its root's thread
      if (comment.deleted === true) continue;
      if (comment.resolution !== undefined && comment.resolution !== null) continue;
      count += 1;
    }
  }
  return count;
}

// ---------------------------------------------------------------------
// 2. Failing required CI checks from commit statuses
// ---------------------------------------------------------------------

/**
 * States that mean "this check ran and failed", across the Bitbucket
 * build-status vocabulary (FAILED) and the generic/GitHub-style status
 * vocabulary (failure, error) a merged CI payload may use. Compared
 * case-insensitively.
 */
const FAILING_STATES = new Set(["failed", "failure", "error"]);

/**
 * Count failing required CI checks in a commit-statuses payload.
 *
 * Payload: the paginated envelope from
 *   GET /2.0/repositories/{workspace}/{repo_slug}/commit/{node}/statuses
 *     -> { size, page, pagelen, values: [Status, ...] }
 * (the /statuses/build variant has the same shape). A bare array of
 * Status objects is also accepted.
 *
 * Relevant Status fields:
 *   key         stable identifier of the check ("ci/tests", a build
 *               plan key, ...). Statuses are deduplicated by key.
 *   state       "SUCCESSFUL" | "INPROGRESS" | "FAILED" on Bitbucket;
 *               generic CI payloads may use "success" | "pending" |
 *               "failure" | "error". Compared case-insensitively.
 *   updated_on  ISO-8601 timestamp of the latest update (created_on is
 *               the fallback). Decides which duplicate wins.
 *   required    optional boolean the fetch layer may merge in from
 *               branch-permission / required-checks configuration.
 *
 * Counting rules:
 *   - Dedupe by `key`: the same check posts a new status on every run,
 *     and only its *latest* state matters — a check that failed an hour
 *     ago and passed on re-run must not fail the gate. Latest is decided
 *     by updated_on/created_on; on a timestamp tie (or missing
 *     timestamps) the later entry in the payload wins.
 *   - "Required": if at least one status in the payload is explicitly
 *     flagged `required: true`, only flagged checks count — the fetch
 *     layer knew which checks are required and said so. If none are
 *     flagged, every status counts: a statuses list fetched for a
 *     release candidate is normally exactly its required set, and
 *     silently ignoring all of them would be the worse failure.
 *   - A check fails the gate when its latest state is FAILED, FAILURE,
 *     or ERROR. INPROGRESS/pending and SUCCESSFUL never count.
 *   - Statuses without a usable `key` cannot be deduplicated and are
 *     skipped.
 *
 * @param {object|Array} statusesJson  Statuses envelope or bare array.
 * @returns {number} failing required check count (>= 0)
 */
export function countFailingCiChecks(statusesJson) {
  requirePayload(statusesJson, "countFailingCiChecks");
  if (statusesJson === undefined || statusesJson === null) return 0;

  const statuses = unwrapValues(statusesJson);
  if (statuses === null) {
    throw new TypeError(
      "countFailingCiChecks: payload is neither a statuses envelope nor an array",
    );
  }

  const anyFlaggedRequired = statuses.some(
    (s) => isPlainObject(s) && s.required === true,
  );

  // key -> { state, ts } for the latest entry seen for that key.
  const latestByKey = new Map();
  for (const status of statuses) {
    if (!isPlainObject(status)) continue;
    if (anyFlaggedRequired && status.required !== true) continue;
    const key = status.key;
    if (typeof key !== "string" || key.length === 0) continue;
    const tsRaw = status.updated_on ?? status.created_on;
    const ts = typeof tsRaw === "string" ? Date.parse(tsRaw) : NaN;
    const entry = { state: status.state, ts: Number.isNaN(ts) ? null : ts };
    const current = latestByKey.get(key);
    if (
      current === undefined ||
      // Later timestamp wins; ties and unknown timestamps fall back to
      // payload order (entries are visited in order, so replacing on
      // ">=" makes the later entry win).
      entry.ts === null ||
      current.ts === null ||
      entry.ts >= current.ts
    ) {
      latestByKey.set(key, entry);
    }
  }

  let count = 0;
  for (const { state } of latestByKey.values()) {
    if (typeof state === "string" && FAILING_STATES.has(state.toLowerCase())) {
      count += 1;
    }
  }
  return count;
}

// ---------------------------------------------------------------------
// 3. Release-notes presence
// ---------------------------------------------------------------------

/**
 * Minimum amount of real text (characters, after markup is stripped and
 * whitespace collapsed) for notes to count as written. Below this, what
 * is there is a heading or a fragment, not release notes.
 */
export const RELEASE_NOTES_MIN_CHARS = 20;

/**
 * Whole-text placeholders: notes whose entire content (lowercased,
 * whitespace collapsed, trailing punctuation stripped) is one of these
 * say "not written yet", whatever their character count.
 */
const PLACEHOLDER_TEXTS = new Set([
  "",
  "-",
  "tbd",
  "tba",
  "todo",
  "to do",
  "wip",
  "work in progress",
  "n/a",
  "na",
  "none",
  "placeholder",
  "coming soon",
  "release notes",
  "release notes coming soon",
  "no release notes",
  "no notes",
]);

const HTML_ENTITIES = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
};

function stripHtml(html) {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39|apos);/g, (m) => HTML_ENTITIES[m] ?? m);
}

/** Collect every `text` string in an Atlassian Document Format tree. */
function collectAdfText(node, out) {
  if (Array.isArray(node)) {
    for (const child of node) collectAdfText(child, out);
  } else if (isPlainObject(node)) {
    if (typeof node.text === "string") out.push(node.text);
    if (node.content !== undefined) collectAdfText(node.content, out);
    if (node.attrs !== undefined && typeof node.attrs.text === "string") {
      out.push(node.attrs.text);
    }
  }
}

/**
 * Extract the plain text from a notes payload of any supported shape:
 * a raw string (HTML or plain), a Confluence content object's
 * body.storage / body.view (HTML) or body.atlas_doc_format (ADF JSON
 * string or object), an ADF document object, or an object carrying a
 * `value` / `description` / `text` string. Returns "" when no text can
 * be found.
 */
function extractNotesText(payload) {
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return extractNotesText(JSON.parse(trimmed));
      } catch {
        // Not actually JSON — treat it as literal text below.
      }
    }
    return stripHtml(payload);
  }
  if (Array.isArray(payload)) {
    // An ADF content array.
    const parts = [];
    collectAdfText(payload, parts);
    return parts.join(" ");
  }
  if (!isPlainObject(payload)) return "";

  const body = isPlainObject(payload.body) ? payload.body : undefined;
  const representations = [
    body?.storage?.value,
    body?.view?.value,
    body?.atlas_doc_format?.value,
    payload.value,
    payload.description,
    payload.text,
  ];
  for (const candidate of representations) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return extractNotesText(candidate);
    }
    if (isPlainObject(candidate) || Array.isArray(candidate)) {
      const text = extractNotesText(candidate);
      if (text.trim().length > 0) return text;
    }
  }
  // An ADF document object ({ type: "doc", content: [...] }).
  if (payload.type === "doc" || Array.isArray(payload.content)) {
    const parts = [];
    collectAdfText(payload, parts);
    return parts.join(" ");
  }
  return "";
}

/**
 * Decide whether release notes are actually written.
 *
 * Payload: any of —
 *   - a Confluence content object from
 *       GET /wiki/rest/api/content/{id}?expand=body.storage
 *       -> { id, title, body: { storage: { value: "<p>…</p>",
 *            representation: "storage" } }, version: {…} }
 *     (body.view and body.atlas_doc_format are also understood),
 *   - an ADF document (object or JSON string),
 *   - a plain string, e.g. a Jira version `description` or raw
 *     Confluence storage-format HTML.
 *
 * Notes count as present only when the payload contains *non-trivial*
 * content: at least RELEASE_NOTES_MIN_CHARS characters of real text
 * after markup is stripped, and not merely a whole-text placeholder
 * ("TBD", "coming soon", "Release notes", ...). A missing/empty payload
 * is simply "not present" — this function answers a boolean question
 * and never throws on absent input (a wrong *type*, e.g. a number,
 * still throws TypeError).
 *
 * @param {object|string} notesJsonOrText
 * @returns {boolean}
 */
export function detectReleaseNotesPresent(notesJsonOrText) {
  if (notesJsonOrText === undefined || notesJsonOrText === null) return false;
  if (typeof notesJsonOrText !== "string" && typeof notesJsonOrText !== "object") {
    throw new TypeError(
      `detectReleaseNotesPresent: payload must be a string or object, got ${typeof notesJsonOrText}`,
    );
  }
  const text = extractNotesText(notesJsonOrText).replace(/\s+/g, " ").trim();
  if (text.length < RELEASE_NOTES_MIN_CHARS) return false;
  const normalised = text.toLowerCase().replace(/[.!…]+$/u, "").trim();
  if (PLACEHOLDER_TEXTS.has(normalised)) return false;
  if (normalised.startsWith("lorem ipsum")) return false;
  return true;
}

// ---------------------------------------------------------------------
// Combined helper
// ---------------------------------------------------------------------

/**
 * Build a gateSignals object from whichever raw payloads were fetched.
 *
 * Fields are included only for payloads actually supplied (neither
 * `undefined` nor `null`), so the result plugs straight into
 * lib/gate-input.js / lib/scorecard.js semantics: "the collector ran
 * and found 0" stays distinguishable from "nobody looked". With no
 * payloads at all the result is an empty object, which
 * extractGateSignals turns into `undefined` (Jira-only report) and
 * evaluateReleaseGate reports as UNKNOWN.
 *
 * @param {object} [payloads]
 * @param {object|Array} [payloads.prJson]         Bitbucket PR payload.
 * @param {object|Array} [payloads.statusesJson]   Commit-statuses payload.
 * @param {object|string} [payloads.notesJsonOrText] Notes payload.
 * @param {string} [payloads.branch]  Destination branch filter for the
 *   PR collector (e.g. the release branch the candidate is cut from).
 * @returns {{unresolvedReviewThreads?: number, failingCiChecks?: number,
 *   releaseNotesPresent?: boolean}}
 */
export function collectGateSignals({ prJson, statusesJson, notesJsonOrText, branch } = {}) {
  const signals = {};
  if (prJson !== undefined && prJson !== null) {
    signals.unresolvedReviewThreads = countUnresolvedReviewThreads(prJson, { branch });
  }
  if (statusesJson !== undefined && statusesJson !== null) {
    signals.failingCiChecks = countFailingCiChecks(statusesJson);
  }
  if (notesJsonOrText !== undefined && notesJsonOrText !== null) {
    signals.releaseNotesPresent = detectReleaseNotesPresent(notesJsonOrText);
  }
  return signals;
}
