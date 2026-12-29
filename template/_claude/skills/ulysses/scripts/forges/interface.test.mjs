#!/usr/bin/env node
// Tests for the forge interface module — factory dispatch and error types,
// the classification of a CLI's failure text, and the reads shared by the
// adapters: one through an outage, and the one that settles a merge call
// that did not prove the merge.
// Run: node template/_claude/skills/ulysses/scripts/forges/interface.test.mjs
import {
  createForge,
  ForgeError,
  PrNotFound,
  ReleaseNotFound,
  WorkflowNotFound,
  MergeRejected,
  ForgeUnavailable,
  MergeUnconfirmed,
  isUnavailable,
  readThroughOutage,
  settleUnprovenMerge,
  REREAD_BACKOFF_MS,
} from './interface.mjs';

let failed = 0, passed = 0;
const ok = () => { passed++; };
const fail = (msg) => { failed++; console.error(`  FAIL: ${msg}`); };
const check = (cond, msg) => { if (cond) ok(); else fail(msg); };

console.log('# error types');

// All forge errors descend from ForgeError so callers can catch broadly.
{
  const e = new PrNotFound('owner/repo#42');
  if (e instanceof ForgeError && e.code === 'PR_NOT_FOUND' && e.id === 'owner/repo#42') ok();
  else fail(`PrNotFound shape wrong: ${e.message} / code=${e.code} / id=${e.id}`);
}
{
  const e = new ReleaseNotFound('v1.2.3');
  if (e instanceof ForgeError && e.code === 'RELEASE_NOT_FOUND' && e.tag === 'v1.2.3') ok();
  else fail(`ReleaseNotFound shape wrong`);
}
{
  const e = new WorkflowNotFound({ runId: '123' });
  if (e instanceof ForgeError && e.code === 'WORKFLOW_NOT_FOUND') ok();
  else fail(`WorkflowNotFound shape wrong`);
}
{
  const e = new MergeRejected('owner/repo#1', 'required reviews missing');
  if (e instanceof ForgeError && e.code === 'MERGE_REJECTED' && /required reviews/.test(e.reason)) ok();
  else fail(`MergeRejected shape wrong`);
}
// The two errors that mean "unknown", not "no" (gh:310). A forge that
// answered with a 5xx or could not be reached leaves the question open.
{
  const e = new ForgeUnavailable('gh: HTTP 502');
  check(e instanceof ForgeError && e.code === 'FORGE_UNAVAILABLE' && e.name === 'ForgeUnavailable' && e.message === 'gh: HTTP 502',
    `ForgeUnavailable shape wrong: ${e.message} / code=${e.code}`);
  check(!(e instanceof MergeRejected) && !(e instanceof PrNotFound), 'an unavailable forge is neither a rejection nor a missing PR');
}
// A merge call that got no answer, behind a PR that could not be re-read.
// Its message has to carry three things: what the forge said, that nobody
// knows whether the merge landed, and that a re-run is safe.
{
  const e = new MergeUnconfirmed('owner/repo#42', 'gh: HTTP 504: 504 Gateway Timeout');
  check(e instanceof ForgeError && e.code === 'MERGE_UNCONFIRMED' && e.name === 'MergeUnconfirmed'
      && e.id === 'owner/repo#42' && e.reason === 'gh: HTTP 504: 504 Gateway Timeout',
    `MergeUnconfirmed shape wrong: ${e.message} / code=${e.code}`);
  check(/504 Gateway Timeout/.test(e.message), `the message carries the forge's own text: ${e.message}`);
  check(/nobody knows whether it merged/.test(e.message), `the message says the outcome is unknown: ${e.message}`);
  check(/Re-running is safe: the PR is read again before any merge is sent/.test(e.message),
    `the message says a re-run is safe, and why: ${e.message}`);
  check(!(e instanceof MergeRejected), 'an unconfirmed merge is not a rejection');
}

console.log('# isUnavailable: a 5xx or a network failure, and nothing else');

// Real gh and glab stderr for a forge that is down for the count or cannot
// be reached. Every row must classify as unavailable.
const UNAVAILABLE = [
  ['gh, GraphQL 504', 'gh: HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)'],
  ['gh, bare HTTP 502', 'gh: HTTP 502'],
  ['gh, server error', 'gh: Server Error (HTTP 502)'],
  ['gh, non-200', 'non-200 OK status code: 502 Bad Gateway'],
  ['glab, a merge answered 502', 'PUT https://gitlab.com/api/v4/projects/1/merge_requests/42/merge: 502 {message: 502 Bad Gateway}'],
  ['glab, a quoted URL and a bare 503', 'Get "https://gitlab.com/api/v4/projects/1/merge_requests/42": 503 Service Unavailable'],
  ['glab, 502', 'glab: 502 Bad Gateway (HTTP 502)'],
  ['503 on its own', '503 Service Unavailable'],
  ['504 as GitLab prints it', '504 Gateway Time-out'],
  ['500 on its own', '500 Internal Server Error'],
  ['a 5xx without a reason text', 'PUT https://gitlab.com/api/v4/projects/1/merge_requests/42/merge: 500 '],
  ["GitHub's own GraphQL timeout", 'GraphQL: Something went wrong while executing your query. Please include ABCD:1234 when contacting support.'],
  ['gh, cannot connect', 'gh: error connecting to api.github.com\ndial tcp: lookup api.github.com on 192.168.1.1:53: no such host'],
  ['dial tcp', 'dial tcp 140.82.121.6:443: connect: operation timed out'],
  ['no such host', 'lookup gitlab.com on 192.168.1.1:53: no such host'],
  ['could not resolve host', "fatal: unable to access 'https://github.com/foo/bar.git/': Could not resolve host: github.com"],
  ['connection reset', 'read tcp 192.168.1.2:51514->140.82.121.6:443: read: connection reset by peer'],
  ['connection refused', 'connect: connection refused'],
  ['i/o timeout', 'Put "https://gitlab.com/api/v4/projects/1": read tcp: i/o timeout'],
  ['TLS handshake timeout', 'net/http: TLS handshake timeout'],
  ['context deadline exceeded', 'Put "https://gitlab.com/api/v4/projects/1/merge_requests/42/merge": context deadline exceeded'],
  ['Client.Timeout exceeded', 'net/http: request canceled (Client.Timeout exceeded while awaiting headers)'],
  ['unexpected EOF', 'unexpected EOF'],
  ['a URL error ending in EOF', 'Put "https://gitlab.com/api/v4/projects/1/merge_requests/42/merge": EOF'],
  ['network is unreachable', 'connect: network is unreachable'],
  ['glab, gave up retrying', 'giving up after 2 attempt(s): Get "https://gitlab.com/api/v4/projects/1/merge_requests/42": EOF'],
  // The same failures as Windows words them, and as HTTP/2 reports a
  // connection the server took away.
  ['a dropped connection, on Windows', 'write tcp 10.0.0.2:51514->140.82.121.6:443: wsasend: An existing connection was forcibly closed by the remote host.'],
  ['a broken pipe', 'write tcp 10.0.0.2:51514->140.82.121.6:443: write: broken pipe'],
  ['an HTTP/2 stream error', 'stream error: stream ID 17; INTERNAL_ERROR; received from peer'],
  ['an HTTP/2 GOAWAY', 'http2: server sent GOAWAY and closed the connection; ErrCode=PROTOCOL_ERROR, debug=""'],
  ['an HTTP/2 connection lost', 'http2: client connection lost'],
  ['an HTTP/2 headers timeout', 'http2: timeout awaiting response headers'],
  ['a canceled request', 'net/http: request canceled'],
  ['a read that timed out, on macOS', 'read tcp 10.0.0.1:5->1.2.3.4:443: read: operation timed out'],
  ['a socket closed under a read', 'read tcp 10.0.0.1:5->1.2.3.4:443: use of closed network connection'],
  ['a party that did not respond, on Windows', 'wsarecv: A connection attempt failed because the connected party did not properly respond after a period of time'],
  ['a status line with the protocol', 'HTTP/1.1 502 Bad Gateway'],
  ['a 5xx after HTTP/2', 'HTTP/2 503 Service Unavailable'],
];
for (const [what, text] of UNAVAILABLE) {
  check(isUnavailable(text) === true, `unavailable — ${what}: ${JSON.stringify(text)}`);
}

// Every 4xx is the forge answering "no": available, and the caller's to read.
const AVAILABLE_4XX = [
  ['gh, GraphQL 404', 'gh: HTTP 404: Not Found (https://api.github.com/graphql)'],
  ['gh api, 404', 'gh: Not Found (HTTP 404)'],
  ['gh, 401', 'gh: Bad credentials (HTTP 401)'],
  ['gh, 403', 'gh: HTTP 403: Resource not accessible by integration (https://api.github.com/graphql)'],
  ['gh, 429', 'HTTP 429: API rate limit exceeded for 1.2.3.4. (Retry after 27 seconds, or reduce your request rate.) (https://api.github.com/graphql)'],
  ['gh, 408', 'HTTP 408: Request Timeout (https://api.github.com/graphql)'],
  ['glab, 404', 'glab: 404 Not Found (HTTP 404)'],
  ['glab, 405', '405 Method Not Allowed: Merge request is not yet ready to be merged'],
  ['glab, 405 in the URL-error shape', 'PUT https://gitlab.com/api/v4/projects/1/merge_requests/42/merge: 405 Method Not Allowed {message: 405 Method Not Allowed}'],
  ['glab, 422', 'PUT https://gitlab.com/api/v4/projects/1/merge_requests/42/merge: 422 {message: ["Cannot merge into target"]}'],
  ['glab, 401', 'HTTP 401: unauthorized'],
];
for (const [what, text] of AVAILABLE_4XX) {
  check(isUnavailable(text) === false, `a 4xx is an answer — ${what}: ${JSON.stringify(text)}`);
}

// A number that only looks like a status: an MR number in a path, a PR
// number in a message, a port in a host. None of these is the forge failing.
const NOT_A_STATUS = [
  ['an MR number in the URL, before a 405', 'PUT https://gitlab.com/api/v4/projects/1/merge_requests/502/merge: 405 Method Not Allowed'],
  ['a PR number after #', 'Pull request foo/bar#504 is not mergeable'],
  ['a PR number in a GraphQL message', 'GraphQL: Could not resolve to a PullRequest with the number of 502'],
  ['a host port', 'gitlab.example.com:5000'],
  ['a host port in a URL-error, before a 404', 'Get "https://gitlab.example.com:5000/api/v4/projects/1/merge_requests/42": 404 Not Found'],
  ['a byte count', 'gh: wrote 502 bytes'],
  ['a four-digit number', 'gh pr checks 5000 failed: no checks reported'],
  ['a branch name that quotes an HTTP path', "no checks reported on the 'bugfix/http/504-retry' branch"],
  ['a reason phrase on a 4xx', '408 Request Timeout'],
  ['a branch whose name quotes an outage', "no checks reported on the 'fix/502-bad-gateway' branch"],
  ['a timeout the forge reported as a verdict', 'HTTP 422: Unprocessable Entity - Timeouts can only be changed by organization owners'],
];
for (const [what, text] of NOT_A_STATUS) {
  check(isUnavailable(text) === false, `not a status — ${what}: ${JSON.stringify(text)}`);
}
check(isUnavailable('') === false, 'empty text classifies as available');
check(isUnavailable(undefined) === false, 'no text at all classifies as available');

console.log('# readThroughOutage: reads again only while the forge cannot answer');

// A sleepFn that records instead of waiting: nothing here sleeps for real.
const sleepLog = () => {
  const sleeps = [];
  return { sleeps, sleepFn: async (ms) => { sleeps.push(ms); } };
};
// A read with a scripted answer per call — a string is a read that answered,
// an Error one that threw — holding the last one ever after.
const scriptedRead = (script) => {
  let calls = 0;
  const fn = async () => {
    const answer = script[Math.min(calls, script.length - 1)];
    calls += 1;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  fn.count = () => calls;
  return fn;
};
const outage = (message) => new ForgeUnavailable(message);

check(JSON.stringify(REREAD_BACKOFF_MS) === JSON.stringify([2000, 4000, 8000, 16000]),
  `the backoff is one read at once, then one after each delay: ${JSON.stringify(REREAD_BACKOFF_MS)}`);

// A read that answers at once is read once, and nothing sleeps.
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead(['ok']);
  const out = await readThroughOutage(read, { sleepFn });
  check(read.count() === 1 && sleeps.length === 0, `one read, no sleep: calls=${read.count()} sleeps=${JSON.stringify(sleeps)}`);
  check(out.value === 'ok' && out.answered === true && out.unavailable === null, `the read is the result: ${JSON.stringify(out)}`);
}

// Unavailable twice, then an answer: read again after each backoff step.
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([outage('502'), outage('502'), 'ok']);
  const out = await readThroughOutage(read, { sleepFn });
  check(read.count() === 3, `read once more after each failure: calls=${read.count()}`);
  check(JSON.stringify(sleeps) === JSON.stringify([2000, 4000]), `the sleeps step up the backoff: ${JSON.stringify(sleeps)}`);
  check(out.value === 'ok' && out.answered === true && out.unavailable === null, `the answering read is the result: ${JSON.stringify(out)}`);
}

// An outage that outlasts the backoff: one read per delay plus the first,
// then the last error, and no read to show.
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([outage('502 a'), outage('502 b'), outage('502 c'), outage('502 d'), outage('502 e')]);
  const out = await readThroughOutage(read, { sleepFn });
  check(read.count() === 5, `a read at once and one per delay: calls=${read.count()}`);
  check(JSON.stringify(sleeps) === JSON.stringify([2000, 4000, 8000, 16000]), `every delay was taken, and no more: ${JSON.stringify(sleeps)}`);
  check(out.value === null && out.answered === false, `nothing was read: ${JSON.stringify(out)}`);
  check(out.unavailable instanceof ForgeUnavailable && out.unavailable.message === '502 e', `the last failure is returned: ${out.unavailable?.message}`);
}

// Only ForgeUnavailable is retried. Any other error is an answer — the PR
// is gone, the forge said no — and propagates at once, with no sleep.
for (const err of [new Error('gh pr view failed: HTTP 404'), new PrNotFound('owner/repo#42'), new MergeRejected('owner/repo#42', 'no')]) {
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([err]);
  let threw = null;
  try { await readThroughOutage(read, { sleepFn }); } catch (e) { threw = e; }
  check(threw === err && read.count() === 1 && sleeps.length === 0,
    `${err.constructor.name} propagates at once: threw=${threw?.constructor?.name} calls=${read.count()} sleeps=${sleeps.length}`);
}

// `until` keeps reading — only while the forge answers — until it holds. A
// merge can land a few seconds after a 504, so "not merged" is read again.
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([{ merged: false }, { merged: false }, { merged: true }, { merged: true }]);
  const out = await readThroughOutage(read, { until: (s) => s.merged, sleepFn });
  check(read.count() === 3, `read until the predicate holds: calls=${read.count()}`);
  check(JSON.stringify(sleeps) === JSON.stringify([2000, 4000]), `a delay before each further read: ${JSON.stringify(sleeps)}`);
  check(out.value?.merged === true && out.unavailable === null, `the satisfying read is the result: ${JSON.stringify(out)}`);
}

// The backoff runs out while the forge keeps answering "not yet": the read
// is returned for the caller to judge, with no failure attached.
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([{ merged: false }]);
  const out = await readThroughOutage(read, { until: (s) => s.merged, sleepFn });
  check(read.count() === 5 && sleeps.length === 4, `every attempt was made: calls=${read.count()} sleeps=${sleeps.length}`);
  check(out.value?.merged === false && out.answered === true && out.unavailable === null,
    `the last answering read is the result: ${JSON.stringify(out)}`);
}

// An answer, then an outage that outlasts the backoff: the caller gets both,
// and `unavailable` says the last attempt could not answer.
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([{ merged: false }, outage('502'), outage('502'), outage('502'), outage('502')]);
  const out = await readThroughOutage(read, { until: (s) => s.merged, sleepFn });
  check(read.count() === 5, `calls=${read.count()}`);
  check(out.value?.merged === false && out.answered === true, `the last answering read is kept: ${JSON.stringify(out.value)}`);
  check(out.unavailable instanceof ForgeUnavailable, `and so is the failure of the attempt after it: ${out.unavailable?.message}`);
}

// A non-ForgeUnavailable error in the middle of a retry sequence propagates
// at once: the PR vanishing while it is being re-read is an answer.
{
  const { sleeps, sleepFn } = sleepLog();
  const gone = new PrNotFound('owner/repo#42');
  const read = scriptedRead([outage('502'), gone]);
  let threw = null;
  try { await readThroughOutage(read, { until: () => false, sleepFn }); } catch (e) { threw = e; }
  check(threw === gone && read.count() === 2 && sleeps.length === 1,
    `a 404 on the re-read is final: threw=${threw?.constructor?.name} calls=${read.count()} sleeps=${sleeps.length}`);
}

// A caller that passes no sleepFn — every caller outside a test — waits for
// real. The timer is stood in for here, so this test itself never waits.
{
  const realSetTimeout = globalThis.setTimeout;
  const waits = [];
  globalThis.setTimeout = (fn, ms) => { waits.push(ms); fn(); };
  const read = scriptedRead([outage('502'), outage('502'), 'ok']);
  try {
    const out = await readThroughOutage(read);
    check(out.value === 'ok' && read.count() === 3, `an omitted sleepFn still reads again: ${JSON.stringify(out)} calls=${read.count()}`);
    check(JSON.stringify(waits) === JSON.stringify([2000, 4000]), `and waits the backoff on a real timer: ${JSON.stringify(waits)}`);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}

console.log('# settleUnprovenMerge: a merge call that did not prove the merge is settled by reading the PR');

const PR = 'owner/repo#42';
const MERGED_STATE = { merged: true };
const OPEN_STATE = { merged: false };
const isMerged = (s) => s.merged === true;
const RATE_LIMIT = new Error('gh api repos/owner/repo/pulls/42 failed: gh: API rate limit exceeded (HTTP 403)');
const NOT_JSON = new SyntaxError('gh api repos/owner/repo/pulls/42 returned unparseable output: Unexpected token < in JSON at position 0');
const GONE = new PrNotFound(PR);

// 'refused' — the forge answered the merge call no (a 4xx). One read is
// made at once: the merge may have landed all the same, behind a resend or
// a failed branch deletion.
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([MERGED_STATE]);
  const out = await settleUnprovenMerge({ call: 'refused', id: PR, reason: 'HTTP 405', read, isMerged, sleepFn });
  check(read.count() === 1 && sleeps.length === 0, `one read, at once: calls=${read.count()} sleeps=${JSON.stringify(sleeps)}`);
  check(out.merged === true && out.value === MERGED_STATE, `a PR read merged behind a refused call is a merge: ${JSON.stringify(out)}`);
}
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([OPEN_STATE]);
  const out = await settleUnprovenMerge({ call: 'refused', id: PR, reason: 'HTTP 405', read, isMerged, sleepFn });
  check(out.merged === false && out.value === OPEN_STATE, `a PR read not merged leaves the call's error to stand: ${JSON.stringify(out)}`);
  check(read.count() === 1 && sleeps.length === 0, `and that is one read: calls=${read.count()} sleeps=${sleeps.length}`);
}
{
  // The read cannot be had because the forge is down: it is retried through
  // the backoff, and a call that never gets its read leaves the merge
  // unconfirmed — its own "no" was not the last word on the merge.
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([outage('502'), outage('502'), outage('502'), outage('502'), outage('502')]);
  let threw = null;
  try { await settleUnprovenMerge({ call: 'refused', id: PR, reason: 'HTTP 405', read, isMerged, sleepFn }); } catch (e) { threw = e; }
  check(threw instanceof MergeUnconfirmed && threw.reason === 'HTTP 405', `an unreadable PR behind a refused call is MergeUnconfirmed: ${threw?.message}`);
  check(read.count() === 5 && JSON.stringify(sleeps) === JSON.stringify([2000, 4000, 8000, 16000]), `read through the backoff: calls=${read.count()} sleeps=${JSON.stringify(sleeps)}`);
}
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([outage('502'), MERGED_STATE]);
  const out = await settleUnprovenMerge({ call: 'refused', id: PR, reason: 'HTTP 405', read, isMerged, sleepFn });
  check(out.merged === true && JSON.stringify(sleeps) === JSON.stringify([2000]), `an outage that lifts lets the read be made: ${JSON.stringify(out)} sleeps=${JSON.stringify(sleeps)}`);
}
{
  // The read fails in any other way — the PR is gone, the read was refused,
  // its output is not the PR — and the call's error stands: the forge did
  // answer the merge call, so there is something to fall back on.
  for (const failedRead of [GONE, RATE_LIMIT, NOT_JSON]) {
    const { sleeps, sleepFn } = sleepLog();
    const read = scriptedRead([failedRead]);
    const out = await settleUnprovenMerge({ call: 'refused', id: PR, reason: 'HTTP 405', read, isMerged, sleepFn });
    check(out.merged === false && out.value === null && read.count() === 1 && sleeps.length === 0,
      `a read failing otherwise behind a refused call changes nothing (${failedRead.constructor.name}): ${JSON.stringify(out)}`);
  }
}

// 'unanswered' — the forge gave the merge call no answer (a 5xx, a network
// failure). A merge can land a few seconds behind a 5xx, so "not merged" is
// read again through the backoff.
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([OPEN_STATE, OPEN_STATE, MERGED_STATE]);
  const out = await settleUnprovenMerge({ call: 'unanswered', id: PR, reason: 'HTTP 504', read, isMerged, sleepFn });
  check(out.merged === true && read.count() === 3 && JSON.stringify(sleeps) === JSON.stringify([2000, 4000]),
    `read again while not merged: ${JSON.stringify(out)} calls=${read.count()} sleeps=${JSON.stringify(sleeps)}`);
}
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([OPEN_STATE]);
  const out = await settleUnprovenMerge({ call: 'unanswered', id: PR, reason: 'HTTP 504', read, isMerged, sleepFn });
  check(out.merged === false && read.count() === 5 && sleeps.length === 4,
    `a PR still not merged at the end of the backoff leaves the call's error to stand: ${JSON.stringify(out)}`);
}
{
  for (const script of [[outage('502'), outage('502'), outage('502'), outage('502'), outage('502')], [OPEN_STATE, outage('502'), outage('502'), outage('502'), outage('502')]]) {
    const { sleeps, sleepFn } = sleepLog();
    const read = scriptedRead(script);
    let threw = null;
    try { await settleUnprovenMerge({ call: 'unanswered', id: PR, reason: 'HTTP 504', read, isMerged, sleepFn }); } catch (e) { threw = e; }
    check(threw instanceof MergeUnconfirmed && threw.reason === 'HTTP 504',
      `a read that never answers behind an unanswered call is MergeUnconfirmed, with what the call said: ${threw?.message}`);
  }
}
{
  // A read that fails in any other way than the PR being gone — a rate
  // limit, a body that is not JSON — is no proof that the merge failed. The
  // merge is unconfirmed, and the reason carries what the read said.
  for (const failedRead of [RATE_LIMIT, NOT_JSON]) {
    const { sleeps, sleepFn } = sleepLog();
    const read = scriptedRead([failedRead]);
    let threw = null;
    try { await settleUnprovenMerge({ call: 'unanswered', id: PR, reason: 'HTTP 504', read, isMerged, sleepFn }); } catch (e) { threw = e; }
    check(threw instanceof MergeUnconfirmed && !(threw instanceof MergeRejected),
      `a read failing otherwise behind an unanswered call is MergeUnconfirmed (${failedRead.constructor.name}): ${threw?.message}`);
    check(/HTTP 504/.test(threw?.reason ?? '') && threw.reason.includes(failedRead.message),
      `and its reason carries the call's text and the read's: ${threw?.reason}`);
    check(read.count() === 1 && sleeps.length === 0, `final at once: calls=${read.count()} sleeps=${sleeps.length}`);
  }
  // A PR that is gone is an answer of its own: PrNotFound, as it is.
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([GONE]);
  let threw = null;
  try { await settleUnprovenMerge({ call: 'unanswered', id: PR, reason: 'HTTP 504', read, isMerged, sleepFn }); } catch (e) { threw = e; }
  check(threw === GONE && read.count() === 1 && sleeps.length === 0, `a PR gone on the re-read is PrNotFound: ${threw?.message}`);
}

// 'claimed' — the call claimed success (glab exits 0) without proving it.
// One read, retried only while the forge cannot answer; a read that cannot
// say means as little as one that cannot answer.
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([MERGED_STATE]);
  const out = await settleUnprovenMerge({ call: 'claimed', id: PR, reason: 'glab exited 0', read, isMerged, sleepFn });
  check(out.merged === true && read.count() === 1 && sleeps.length === 0, `one read confirms it: ${JSON.stringify(out)}`);
}
{
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([outage('502'), MERGED_STATE]);
  const out = await settleUnprovenMerge({ call: 'claimed', id: PR, reason: 'glab exited 0', read, isMerged, sleepFn });
  check(out.merged === true && JSON.stringify(sleeps) === JSON.stringify([2000]), `an outage that lifts lets the read be made: ${JSON.stringify(out)} sleeps=${JSON.stringify(sleeps)}`);
}
{
  // Answered "not merged" is final at once: the merge was queued, not
  // applied, and the caller says so in its own words.
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([OPEN_STATE]);
  const out = await settleUnprovenMerge({ call: 'claimed', id: PR, reason: 'glab exited 0', read, isMerged, sleepFn });
  check(out.merged === false && out.value === OPEN_STATE && read.count() === 1 && sleeps.length === 0,
    `a read saying not merged is returned, once: ${JSON.stringify(out)}`);
}
{
  for (const failedRead of [outage('502'), RATE_LIMIT, NOT_JSON]) {
    const { sleeps, sleepFn } = sleepLog();
    const read = scriptedRead([failedRead]);
    let threw = null;
    try { await settleUnprovenMerge({ call: 'claimed', id: PR, reason: 'glab exited 0', read, isMerged, sleepFn }); } catch (e) { threw = e; }
    check(threw instanceof MergeUnconfirmed && !(threw instanceof MergeRejected) && /exited 0/.test(threw?.message ?? ''),
      `a read that cannot say behind a claimed merge is MergeUnconfirmed (${failedRead.constructor.name}): ${threw?.message}`);
    check(failedRead instanceof ForgeUnavailable ? sleeps.length === 4 : read.count() === 1 && sleeps.length === 0,
      `an outage is waited out, a failure is not: calls=${read.count()} sleeps=${JSON.stringify(sleeps)}`);
  }
  const { sleeps, sleepFn } = sleepLog();
  const read = scriptedRead([GONE]);
  let threw = null;
  try { await settleUnprovenMerge({ call: 'claimed', id: PR, reason: 'glab exited 0', read, isMerged, sleepFn }); } catch (e) { threw = e; }
  check(threw === GONE && read.count() === 1 && sleeps.length === 0, `an MR gone on the confirming read is PrNotFound: ${threw?.message}`);
}

console.log('# createForge dispatch');

// Unset config defaults to github (back-compat for pre-forge-field workspaces).
{
  const noop = () => ({ status: 0, stdout: 'git@github.com:foo/bar.git\n', stderr: '' });
  const forge = createForge(undefined, { spawnFn: noop });
  if (forge.identity === 'github:foo/bar') ok();
  else fail(`Default-to-github failed: identity=${forge.identity}`);
}

// Explicit type: 'github' constructs an adapter.
{
  const noop = () => ({ status: 0, stdout: 'git@github.com:foo/bar.git\n', stderr: '' });
  const forge = createForge({ type: 'github', repo: 'baz/qux' }, { spawnFn: noop });
  if (forge.identity === 'github:baz/qux') ok();
  else fail(`Explicit github failed: identity=${forge.identity}`);
}

// Type: 'gitlab' constructs a GitLab adapter (repo literal, no git call).
{
  const spawnFn = (cmd, args) => ({ status: 1, stdout: '', stderr: `unexpected call: ${cmd} ${args.join(' ')}` });
  const forge = createForge({ type: 'gitlab', repo: 'group/sub/proj' }, { spawnFn });
  if (forge.identity === 'gitlab:group/sub/proj') ok();
  else fail(`gitlab dispatch failed: identity=${forge.identity}`);
}

// An account on the forge block (gh:278): every call runs under that gh
// account's stored token. The token command is gh itself — `gh auth token
// --user <login>`, which reads the account's token without switching the
// active one — so the mock answers it, and the gh call that follows carries
// what it printed.
{
  const calls = [];
  const spawnFn = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, env: opts.env });
    if (cmd === 'gh' && args.join(' ') === 'auth token --user octo-work') return { status: 0, stdout: 'tok-for-octo-work\n', stderr: '' };
    if (cmd === 'gh' && args[1] === 'view') return { status: 0, stdout: JSON.stringify({ number: 7, url: 'u', state: 'OPEN' }), stderr: '' };
    return { status: 1, stdout: '', stderr: `unexpected call: ${cmd} ${args.join(' ')}` };
  };
  const forge = createForge({ type: 'github', repo: 'foo/bar', account: 'octo-work' }, { spawnFn });
  await forge.prView({ id: 'foo/bar#7' });
  const view = calls.find((c) => c.cmd === 'gh' && c.args[1] === 'view');
  if (view?.env?.GH_TOKEN === 'tok-for-octo-work' && view.env.GH_ENTERPRISE_TOKEN === 'tok-for-octo-work') ok();
  else fail(`a read under an account carries its token (GH_TOKEN: ${view?.env?.GH_TOKEN})`);
  const asked = calls.filter((c) => c.cmd === 'gh' && c.args[0] === 'auth').map((c) => c.args.join(' '));
  if (JSON.stringify(asked) === JSON.stringify(['auth token --user octo-work'])) ok();
  else fail(`the token is asked for by name, once, and never by a switch: ${JSON.stringify(asked)}`);
}

// An account is GitHub-only. On a GitLab forge it is refused where the
// adapter is built, whether the type is given or read from the origin — a
// mixed workspace gets the latter from each GitLab repo's origin.
{
  const originOnGitLab = () => ({ status: 0, stdout: 'git@gitlab.example.com:team/app.git\n', stderr: '' });
  for (const config of [
    { type: 'gitlab', repo: 'group/sub/proj', account: 'octo-work' },
    { host: 'gitlab.example.com', account: 'octo-work' },
  ]) {
    let threw = null;
    try { createForge(config, { spawnFn: originOnGitLab }); } catch (e) { threw = e; }
    if (threw?.code === 'IDENTITY_FAILED' && /workspace\.forge\.account/.test(threw.message) && /GitHub-only/.test(threw.message)) ok();
    else fail(`account on a GitLab forge is refused: ${threw?.message ?? 'did not throw'}`);
  }
}

// An account beside a writeIdentity is refused the same way: two answers to
// one question.
{
  let threw = null;
  try { createForge({ type: 'github', repo: 'foo/bar', account: 'octo-work', writeIdentity: { tokenCommand: ['mint-token'] } }); } catch (e) { threw = e; }
  if (threw?.code === 'IDENTITY_FAILED' && /workspace\.forge\.account/.test(threw.message) && /writeIdentity/.test(threw.message)) ok();
  else fail(`account beside a writeIdentity is refused: ${threw?.message ?? 'did not throw'}`);
}

// Unknown type throws with a specific code.
{
  let threw = null;
  try { createForge({ type: 'bitbucket' }); } catch (e) { threw = e; }
  if (threw instanceof ForgeError && threw.code === 'UNKNOWN_TYPE'
      && /bitbucket/.test(threw.message)) ok();
  else fail(`Unknown type error wrong: ${threw?.message ?? 'did not throw'}`);
}

// Config: false means "explicitly disabled" — every call throws FORGE_DISABLED.
{
  let threw = null;
  try { createForge(false); } catch (e) { threw = e; }
  if (threw instanceof ForgeError && threw.code === 'FORGE_DISABLED') ok();
  else fail(`Disabled-config error wrong: ${threw?.message ?? 'did not throw'}`);
}

// Invalid config (non-object, non-false) is rejected with INVALID_CONFIG.
{
  let threw = null;
  try { createForge('github'); } catch (e) { threw = e; }
  if (threw instanceof ForgeError && threw.code === 'INVALID_CONFIG') ok();
  else fail(`Invalid-config error wrong: ${threw?.message ?? 'did not throw'}`);
}

console.log('# adapter selection by repo host (no explicit type)');

// A gitlab.com origin selects the GitLab adapter — this is what lets a
// workspace leave `type` unset and still mix hosts per repo.
{
  const spawnFn = () => ({ status: 0, stdout: 'git@gitlab.com:group/sub/proj.git\n', stderr: '' });
  const forge = createForge(undefined, { spawnFn });
  if (forge.identity === 'gitlab:group/sub/proj') ok();
  else fail(`gitlab-origin inference failed: identity=${forge.identity}`);
}

// The configured self-managed host selects the GitLab adapter too.
{
  const spawnFn = () => ({ status: 0, stdout: 'https://gitlab.example.com/acme/app.git\n', stderr: '' });
  const forge = createForge({ host: 'gitlab.example.com' }, { spawnFn });
  if (forge.identity === 'gitlab:acme/app') ok();
  else fail(`self-managed inference failed: identity=${forge.identity}`);
}

// An explicit repo slug does not opt out of host inference — /release
// passes the repo's own origin-derived slug, so a GitLab repo still lands
// on the gitlab adapter (gh would then be aimed at a GitLab project).
{
  const spawnFn = () => ({ status: 0, stdout: 'git@gitlab.com:group/sub/proj.git\n', stderr: '' });
  const forge = createForge({ repo: 'group/sub/proj' }, { spawnFn });
  if (forge.identity === 'gitlab:group/sub/proj') ok();
  else fail(`explicit-repo gitlab inference failed: identity=${forge.identity}`);
}

// With no origin to read (or an unparseable one), the GitHub default
// stands — back-compat for pre-forge-field workspaces.
{
  const spawnFn = () => ({ status: 1, stdout: '', stderr: 'not a git repository' });
  const forge = createForge({ repo: 'explicit/repo' }, { spawnFn });
  if (forge.identity === 'github:explicit/repo') ok();
  else fail(`explicit-repo default failed: identity=${forge.identity}`);
}

// An origin on an unrecognised host keeps the GitHub default; the github
// adapter then reports the unparseable remote itself.
{
  const spawnFn = () => ({ status: 0, stdout: 'git@bitbucket.org:acme/app.git\n', stderr: '' });
  let threw = null;
  try { createForge({}, { spawnFn }); } catch (e) { threw = e; }
  if (threw && /Cannot parse GitHub remote/.test(threw.message)) ok();
  else fail(`unknown-host default wrong: ${threw?.message ?? 'no throw'}`);
}

// An SSH host alias picks the adapter from the host it resolves to (gh:280).
{
  const spawnFn = (cmd, args) => {
    if (cmd === 'ssh') return { status: 0, stdout: 'hostname gitlab.example.com\n', stderr: '' };
    if (args.join(' ') === 'remote get-url origin') return { status: 0, stdout: 'git@gl-work:team/app.git\n', stderr: '' };
    return { status: 1, stdout: '', stderr: 'no mock' };
  };
  const forge = createForge({ host: 'gitlab.example.com' }, { spawnFn });
  if (forge.identity === 'gitlab:team/app') ok();
  else fail(`alias to the configured GitLab host inferred wrong: identity=${forge.identity}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
