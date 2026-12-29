// Forge adapter interface. Skills import only from this module.
//
// Where `trackers/` covers issue lifecycle (issues, comments, labels,
// milestones), `forges/` covers cross-cutting repo-host operations:
// pull requests, releases, and workflow runs. The two abstractions are
// intentionally separate — a workspace could in principle mix
// (e.g. `github-issues` tracker + `gitlab` forge), though the common
// case is forge = same host as tracker.
//
// Method contracts:
//
//   prCreate({ title, body, draft = false, base, head, repo? })
//     → { id, url, number }
//   prMerge({ id, strategy = 'merge', deleteBranch = false, base?, repo? })
//     → { merged: true, url }
//     strategy: 'merge' | 'squash' | 'rebase'
//     The PR is read before anything is sent, so a merge is never sent
//     without knowing the PR is unmerged: one that is already merged —
//     behind a `prView` that has gone stale, say (gh:310) — is success,
//     nothing is sent, and no branch is deleted. `base` is the branch the
//     caller was given leave to merge into: the same read must say that an
//     unmerged PR targets it, or BaseChanged is thrown and nothing is sent
//     (gh:328). The merge command is run at most once. Its exit is not taken as the merge's story, because a
//     CLI can merge and still fail: gh merges, then cannot delete the
//     branch; glab's client resends a merge after a 5xx and reports the
//     resend. So after any failure the PR is read before anything is
//     reported. Read merged is success, the branch deleted when deleteBranch
//     asked for it. Read not merged, the call's own error stands: PrNotFound
//     or MergeRejected. A merge that got no answer is read for longer, since
//     it can land a few seconds behind its 5xx. throws ForgeUnavailable when
//     the PR could not be read, so nothing was sent, and MergeUnconfirmed
//     when the merge went unproven and the PR could not be re-read.
//     Recovering from any of them never needs a second merge: a re-run
//     starts with the read.
//   prView({ id, repo?, json? })
//     → { id, url, state, mergeable, mergeStateStatus, reviewDecision, title,
//         baseRefName, createdAt }
//     json may name additional fields to pass through. createdAt (an ISO
//     timestamp) is when the PR opened — a caller judging whether a
//     "no checks yet" read is a race needs it.
//   prList({ state = 'merged', base?, head?, search?, limit = 100, repo? })
//     → [{ id, number, title, url, headRefName, headSha, baseRefName,
//          mergedAt, state }]
//     `base`/`head` filter by target/source branch (e.g. the open PR for a
//     task branch). `headSha` is the PR's last commit: it says whether a
//     branch of that name still holds what the PR held. `search` passes
//     through the forge's own search syntax (e.g.
//     'merged:>2026-01-01T00:00:00Z'), so callers can bound a window without
//     this interface growing a date vocabulary. An adapter translating
//     `merged:>X` client-side (the GitLab adapter does — pass a full
//     timestamp) throws on an unparseable X rather than silently listing
//     unbounded. When the list holds as many results as `limit` asked for,
//     more may exist, and the array carries a non-enumerable
//     `truncated: true` (callers that only map the list never see it).
//   prChecks({ id, repo? })
//     → { state: 'pending' | 'success' | 'failure' | 'none', url,
//         failing: [{ name, url }], note? }
//     The PR's CI picture: 'success' or 'failure' once its checks finished,
//     'pending' while they run, 'none' when the PR has no checks at all.
//     `failing` lists the failing check runs (name + url) when the state is
//     'failure'; `url` points where a human looks — the PR's checks page
//     (GitHub) or the head pipeline (GitLab). A GitLab pipeline on a
//     `manual` job reads as pending with a `note` saying so (approving the
//     job resumes the pipeline), and `skipped` counts as success, matching
//     GitHub's skipping bucket. The read is conservative on both forges:
//     GitHub weighs every check on the PR, required or not, and GitLab's
//     `failing` excludes allow_failure jobs — allowed to fail, they do not
//     fail the pipeline.
//     throws PrNotFound when the PR is gone, and ForgeUnavailable when the
//     forge answered with a 5xx or could not be reached: the PR's CI is then
//     unknown, which is neither a state nor a verdict. Nothing is retried
//     here — a caller that can wait reads again (gh:310).
//   releaseView({ tag, repo? })
//     → { tag, url, name, publishedAt }
//     throws ReleaseNotFound if the tag has no release
//   releaseCreate({ tag, target?, title?, generateNotes = true, notes?, repo? })
//     → { url, tag }
//     target: commitish the tag points at (default: the repo's default
//     branch head); title: release name (default: the tag)
//     generateNotes: when true (the default) the forge generates the
//     release notes from merged PRs — this is the only notes mechanism
//     the workspace ships. GitLab has no such generation; its adapter
//     throws NOT_SUPPORTED for generateNotes: true and takes the notes
//     text via `notes` with generateNotes: false.
//   workflowRunFind({ workflow, branch, repo?, limit = 1 })
//     → { runId, status, conclusion, url } | null
//   workflowRunWatch({ runId, repo?, exitStatus = false })
//     → { exitCode }
//     exitStatus: when true, the underlying command exits non-zero on
//     workflow failure; the adapter still returns the exit code rather
//     than throwing — callers decide how to handle a failed run.
//
// `repo` defaults: each adapter resolves a default repo at construction
// time (e.g. from `workspace.forge.repo` or the local git origin remote);
// callers pass `repo` only when targeting a different one.
//
// All methods are async and may throw `ForgeError` subclasses on
// adapter-detectable failures. Raw spawn failures throw `Error`. Two of the
// typed failures mean "unknown" rather than "no", and no caller may read
// them as a refusal: ForgeUnavailable (FORGE_UNAVAILABLE), the forge
// answered with a 5xx or could not be reached; and MergeUnconfirmed
// (MERGE_UNCONFIRMED), a merge call did not prove the merge and the PR could
// not be read afterwards.

import '../../lib/require-node.mjs';
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import { createGithubAdapter } from './github.mjs';
import { createGitlabAdapter } from './gitlab.mjs';
import { parseForgeRemote, sshHostname } from '../merge-mode.mjs';
import { identityFor, applyWriteIdentity } from '../write-identity.mjs';

export class ForgeError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ForgeError';
    this.code = code;
  }
}

export class PrNotFound extends ForgeError {
  constructor(id) {
    super(`Pull request not found: ${id}`, 'PR_NOT_FOUND');
    this.name = 'PrNotFound';
    this.id = id;
  }
}

export class ReleaseNotFound extends ForgeError {
  constructor(tag) {
    super(`Release not found for tag: ${tag}`, 'RELEASE_NOT_FOUND');
    this.name = 'ReleaseNotFound';
    this.tag = tag;
  }
}

export class WorkflowNotFound extends ForgeError {
  constructor(query) {
    super(`Workflow run not found: ${JSON.stringify(query)}`, 'WORKFLOW_NOT_FOUND');
    this.name = 'WorkflowNotFound';
    this.query = query;
  }
}

export class MergeRejected extends ForgeError {
  constructor(id, reason) {
    super(`Merge rejected for ${id}: ${reason}`, 'MERGE_REJECTED');
    this.name = 'MergeRejected';
    this.id = id;
    this.reason = reason;
  }
}

// The PR targets another branch than the one the caller was given leave to
// merge it into, so no merge was sent (gh:328). A PR's base can change after
// it was opened: somebody edits it, or the forge retargets the PR because
// its base was merged and deleted.
export class BaseChanged extends ForgeError {
  constructor(id, { expected, actual }) {
    super(`${id} targets ${actual ?? 'an unknown branch'} now, not ${expected} — no merge was sent`, 'BASE_CHANGED');
    this.name = 'BaseChanged';
    this.id = id;
    this.expected = expected;
    this.actual = actual ?? null;
  }
}

// The forge answered with a 5xx or could not be reached, so the answer to
// what was asked is unknown. It is not a refusal: a caller that can wait
// reads again (readThroughOutage), and one that cannot stops without acting
// on a guess.
export class ForgeUnavailable extends ForgeError {
  constructor(message) {
    super(message, 'FORGE_UNAVAILABLE');
    this.name = 'ForgeUnavailable';
  }
}

// A merge call did not prove its merge — it failed, or glab exited 0 without
// the MR being merged — and the PR could not be read afterwards, so nobody
// knows whether it merged. The message says so, and that re-running is safe:
// prMerge reads the PR again before any merge is sent (gh:310).
export class MergeUnconfirmed extends ForgeError {
  constructor(id, reason) {
    super(
      `Merge not confirmed for ${id}: ${reason}. The merge call proved nothing, and the PR could not be read afterwards, `
        + 'so nobody knows whether it merged. Re-running is safe: the PR is read again before any merge is sent.',
      'MERGE_UNCONFIRMED',
    );
    this.name = 'MergeUnconfirmed';
    this.id = id;
    this.reason = reason;
  }
}

// What the CLIs print when the forge itself failed — a 5xx status, or a
// network failure on the way to it — as opposed to the forge answering "no"
// (gh:310). A 5xx is recognised by a number where a status stands, never by
// a number alone: an MR number in a URL path, a PR number in a message and
// a port in a host all look like one, and none of them means the forge is
// down. Every 4xx is the forge's answer. The network phrases are what gh
// and glab — Go programs, on macOS and Windows alike — print when the
// connection itself fails; they name the failure, never a status.
const SERVER_STATUS_RE = new RegExp([
  // gh, on its GraphQL and REST calls: `HTTP 504: 504 Gateway Timeout (…)` —
  // or `HTTP/1.1 502 Bad Gateway`. No `/` after the protocol: a branch
  // called `bugfix/http/504-retry` is a name, not a status.
  String.raw`\bHTTP(?:/\d(?:\.\d)?)?[ :]+5\d\d\b`,
  // a Go URL error, as glab prints it: `PUT "https://…/merge": 502 {…}`
  String.raw`\bhttps?:\/\/\S+"?: 5\d\d\b`,
  // a status line (`502 Bad Gateway`), or the bare `502 {` of a JSON body
  String.raw`\b5\d\d (?:(?:Bad Gateway|Service Unavailable|Internal Server Error|Server Error|Gateway Time-?out)\b|\{)`,
  // GitHub GraphQL's own timeout
  'Something went wrong while executing your query',
].join('|'), 'i');
const NETWORK_RE = new RegExp([
  String.raw`\berror connecting to\b`,
  String.raw`\bdial tcp\b`,
  String.raw`\bno such host\b`,
  String.raw`\bcould not resolve host\b`,
  String.raw`\bconnection (?:reset|refused)\b`,
  String.raw`\bi/o timeout\b`,
  String.raw`\bTLS handshake timeout\b`,
  String.raw`\bcontext deadline exceeded\b`,
  String.raw`\bClient\.Timeout exceeded\b`,
  String.raw`\bunexpected EOF\b`,
  String.raw`: EOF\b`,
  String.raw`\bnetwork is unreachable\b`,
  String.raw`\bgiving up after \d+ attempt`,
  // a connection the far end dropped: how Windows words it, and how a
  // later write on that socket fails on any system
  String.raw`\bforcibly closed by the remote host\b`,
  String.raw`\bbroken pipe\b`,
  // an HTTP/2 stream or connection the server took away mid-request
  String.raw`\bstream error: stream ID \d+\b`,
  String.raw`\bserver sent GOAWAY\b`,
  String.raw`\bhttp2: (?:client connection lost|timeout awaiting)\b`,
  String.raw`\brequest canceled\b`,
  // the socket itself: a read or write on it that went wrong, however the
  // system words the timeout
  String.raw`\b(?:read|write) tcp\b`,
  String.raw`\boperation timed out\b`,
  String.raw`\bconnected party did not properly respond\b`,
].join('|'), 'i');

// Whether a CLI's failure text (its stderr) says the forge could not
// answer, rather than answered no.
export function isUnavailable(text) {
  if (typeof text !== 'string' || text === '') return false;
  return SERVER_STATUS_RE.test(text) || NETWORK_RE.test(text);
}

// How long to wait before each further read of a PR the forge just failed
// to answer for: one read at once, then one after each of these. Thirty
// seconds in all — long enough for a merge that lands a few seconds behind
// its 504, short enough to fail while a re-run is still worth something.
export const REREAD_BACKOFF_MS = [2000, 4000, 8000, 16000];

const sleepForReal = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read a PR through an outage. `read` is called at once; while it throws
 * ForgeUnavailable it is called again after each step of REREAD_BACKOFF_MS,
 * sleeping through `sleepFn`. `until`, when given, keeps reading — as long
 * as the forge answers — until a read satisfies it: a merge can land a few
 * seconds after a 504, so "not merged" is no verdict on its own. Any other
 * error from `read` is an answer — the PR is gone, the forge said no — and
 * propagates at once.
 *
 * Resolves with { value, answered, unavailable }:
 *   value        the last read that answered, or null when none did
 *   answered     whether any read answered
 *   unavailable  the ForgeUnavailable the last attempt threw, or null when
 *                that attempt answered. `value` is the final word only when
 *                this is null: an earlier read may be half a minute old, and
 *                a merge may have landed since.
 */
export async function readThroughOutage(read, { until = null, sleepFn = sleepForReal } = {}) {
  let value = null;
  let answered = false;
  for (let attempt = 0; ; attempt += 1) {
    let unavailable = null;
    try {
      value = await read();
      answered = true;
      if (!until || until(value)) return { value, answered, unavailable: null };
    } catch (err) {
      if (!(err instanceof ForgeUnavailable)) throw err;
      unavailable = err;
    }
    if (attempt >= REREAD_BACKOFF_MS.length) return { value, answered, unavailable };
    await sleepFn(REREAD_BACKOFF_MS[attempt]);
  }
}

/**
 * The read a merge is gated on: `read`, through an outage. When the forge
 * never answers, the error is ForgeUnavailable and says that no merge was
 * sent — the one fact a caller needs before deciding what to do next.
 * `what` names the PR in that sentence ("the pull request").
 */
export async function readBeforeMerge(read, { what, sleepFn }) {
  const { value, answered, unavailable } = await readThroughOutage(read, { sleepFn });
  if (!answered) {
    throw new ForgeUnavailable(`${unavailable.message} — ${what} could not be read, so no merge was sent`);
  }
  return value;
}

/**
 * Settle a merge call that did not prove the merge, by reading the PR
 * instead of trusting the call (gh:310). A CLI's final word is not always
 * the story of the merge: glab's client resends a merge by itself after a
 * 5xx, so its last stderr is the resend's 405 — over an MR that is merged —
 * and gh can merge a PR and then fail to delete its branch.
 *
 *   read       reads the PR
 *   isMerged   whether a read says it has merged
 *   call       what the merge call amounts to, which decides how long the
 *              PR is read for and what a read that cannot say means:
 *     'refused'     The forge answered no (a 4xx). One read is made, retried
 *                   only while the forge cannot answer. A merge that landed
 *                   behind the call is still counted; otherwise the call's
 *                   error stands, and a read that fails in any other way
 *                   changes nothing — the forge did answer the call.
 *     'unanswered'  The forge gave no answer (a 5xx, a network failure). A
 *                   merge can land a few seconds behind a 5xx, so "not
 *                   merged" is read again until the backoff is used up. And
 *                   a read that cannot say whether it merged — a 403, a body
 *                   that is not JSON; anything but a PR that is gone —
 *                   leaves it unconfirmed rather than proving it failed.
 *     'claimed'     The call claimed success (glab exits 0) without proving
 *                   it. One read is made as for 'refused', and a read that
 *                   cannot say means as little as one that cannot answer:
 *                   the merge is unconfirmed.
 *   id, reason   the PR, and what the call said: what MergeUnconfirmed
 *                carries
 *
 * Resolves with { merged: true, value }, the read that says the PR is
 * merged; or with { merged: false, value }, when the call's own failure is
 * to stand — `value` is the read that said the PR is not merged, or null
 * when the read, not the PR, is why nothing is known. Throws
 * MergeUnconfirmed when the forge never answered the read, and a
 * PrNotFound from the read as it is: a PR that is gone is an answer.
 */
export async function settleUnprovenMerge({ call, id, reason, read, isMerged, sleepFn = sleepForReal }) {
  let outcome;
  try {
    outcome = await readThroughOutage(read, { until: call === 'unanswered' ? isMerged : null, sleepFn });
  } catch (err) {
    // The read answered, but not with the PR's state.
    if (call === 'refused') return { merged: false, value: null };
    if (err instanceof PrNotFound) throw err;
    throw new MergeUnconfirmed(id, `${reason}; and the PR could not be re-read: ${err.message}`);
  }
  if (outcome.unavailable) throw new MergeUnconfirmed(id, reason);
  return { merged: isMerged(outcome.value), value: outcome.value };
}

// createForge takes the `workspace.forge` config block. If the block is
// absent (`undefined`/`null`), default to GitHub — this matches the
// migration story documented in `.claude/rules/forge-operations.md`:
// existing workspaces predate the field, so an unset value means
// "behave as you always have." A workspace that wants to opt out of
// forge operations entirely should set `workspace.forge: false`;
// callers passing `false` will get a no-op throw on every method.
//
// The options reach the adapter, the one built for a write identity
// included: `spawnFn`, `cwd`, and `sleepFn` — how a re-read through an
// outage waits, which tests replace so that none is slept for.
//
// With no explicit `type`, the adapter is picked from the repo's host: the
// origin remote is parsed, and a gitlab.com (or configured self-managed
// `host`) origin selects GitLab, anything else stays GitHub. An explicit
// `repo` slug does not opt out of that — callers like /release pass the
// repo's own origin-derived slug, so the origin remains the right signal
// (a GitLab repo must not land on the gh adapter because its slug alone
// names no host). Only a workspace with no origin at all — or an
// unparseable one — keeps the GitHub default, and the adapter then
// surfaces the git failure itself. This is also what lets one workspace
// mix GitHub and GitLab repos: each repo's origin names where its PRs
// live.
export function createForge(config, options = {}) {
  if (config === false) {
    throw new ForgeError(
      'Forge operations disabled — set workspace.forge in workspace.json to enable.',
      'FORGE_DISABLED',
    );
  }
  const resolved = config ?? {};
  if (typeof resolved !== 'object') {
    throw new ForgeError(
      `Invalid workspace.forge config: expected object, got ${typeof resolved}`,
      'INVALID_CONFIG',
    );
  }
  const type = resolved.type ?? inferForgeType(resolved, options);
  let build;
  switch (type) {
    case 'github':
      build = (spawnFn) => createGithubAdapter(resolved, { ...options, spawnFn });
      break;
    case 'gitlab':
      build = (spawnFn) => createGitlabAdapter(resolved, { ...options, spawnFn });
      break;
    default:
      throw new ForgeError(`Unknown forge type: ${type}`, 'UNKNOWN_TYPE');
  }
  // workspace.forge.writeIdentity (gh:254) or workspace.forge.account
  // (gh:278): the configured token covers the operations its list names, and
  // under "all" every operation that reaches the CLI, reads included
  // (gh:281). Either way it fails closed. Resolved before the adapter is
  // built, so a malformed block stops every operation rather than letting
  // one slip through under the logged-in account. The identity is read with
  // the type in effect, the origin's when none is given: `account` is
  // GitHub-only, and a GitLab repo of a mixed workspace meets it as one.
  const identity = identityFor({ ...resolved, type }, 'forge');
  const spawnFn = options.spawnFn ?? nodeSpawnSync;
  return applyWriteIdentity(build(spawnFn), build, identity, { spawnFn, cwd: options.cwd });
}

// Resolve the adapter type from where the repo actually lives. The remote
// is read once here; the adapter re-reads it when resolving its own repo,
// keeping the two consistent (same spawnFn, same origin).
function inferForgeType(config, options) {
  const spawnFn = options.spawnFn ?? nodeSpawnSync;
  const result = spawnFn('git', ['remote', 'get-url', 'origin'], { encoding: 'utf-8' });
  if (result.status !== 0) return 'github'; // the adapter surfaces the failure
  const hosts = config?.host ? [config.host] : [];
  const resolveHost = (h) => sshHostname(h, { spawnFn });
  return parseForgeRemote(String(result.stdout || '').trim(), { hosts, resolveHost })?.forge ?? 'github';
}
