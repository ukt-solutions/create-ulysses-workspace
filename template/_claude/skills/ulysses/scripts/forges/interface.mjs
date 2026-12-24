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
//   prMerge({ id, strategy = 'merge', deleteBranch = false, repo? })
//     → { merged: true, url }
//     strategy: 'merge' | 'squash' | 'rebase'
//     The PR is read before the merge is sent, so a merge is never sent
//     without knowing the PR is unmerged: one that is already merged —
//     behind a `prView` that has gone stale, say (gh:310) — is success, and
//     nothing is sent. The merge itself is sent at most once. When the forge
//     cannot answer it (ForgeUnavailable), the PR is read again and success
//     is reported if it turns out merged, its branch deleted as the merge
//     call would have. throws PrNotFound, MergeRejected (the forge answered
//     "no"), ForgeUnavailable (the PR could not be read, so nothing was
//     sent) or MergeUnconfirmed (the merge got no answer and the PR could
//     not be re-read). Recovering from any of them never needs a second
//     merge: a re-run starts with the read.
//   prView({ id, repo?, json? })
//     → { id, url, state, mergeable, mergeStateStatus, reviewDecision, title,
//         createdAt }
//     json may name additional fields to pass through. createdAt (an ISO
//     timestamp) is when the PR opened — a caller judging whether a
//     "no checks yet" read is a race needs it.
//   prList({ state = 'merged', base?, head?, search?, limit = 100, repo? })
//     → [{ id, number, title, url, headRefName, baseRefName, mergedAt, state }]
//     `base`/`head` filter by target/source branch (e.g. the open PR for a
//     task branch); `search` passes through the forge's own search syntax
//     (e.g. 'merged:>2026-01-01T00:00:00Z'), so callers can bound a window
//     without this interface growing a date vocabulary. Two guarantees ride
//     on that: an adapter translating `merged:>X` client-side (the GitLab
//     adapter does — pass a full timestamp) throws on an unparseable X
//     rather than silently listing unbounded, and when a full page means
//     older results may exist beyond it the returned array carries a
//     non-enumerable `truncated: true` (callers that only map the list
//     never see it).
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
// (MERGE_UNCONFIRMED), a merge call got no usable answer and the PR could
// not be re-read afterwards.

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

// A merge call got no usable answer, and the PR could not be re-read
// afterwards, so nobody knows whether it merged. The message says so, and
// that re-running is safe — prMerge reads the PR again before any merge is
// sent (gh:310).
export class MergeUnconfirmed extends ForgeError {
  constructor(id, reason) {
    super(
      `Merge not confirmed for ${id}: ${reason}. The forge gave no usable answer and the PR could not be re-read, `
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
  // gh, on its GraphQL and REST calls: `HTTP 504: 504 Gateway Timeout (…)`
  String.raw`\bHTTP(?:/\d(?:\.\d)?)?[ :/]+5\d\d\b`,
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
