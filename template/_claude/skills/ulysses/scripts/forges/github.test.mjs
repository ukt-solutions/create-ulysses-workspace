#!/usr/bin/env node
// Tests for the GitHub forge adapter. Uses an injected spawnFn to mock
// gh calls — no subprocess actually runs.
// Run: node template/_claude/skills/ulysses/scripts/forges/github.test.mjs
import {
  createForge,
  PrNotFound,
  ReleaseNotFound,
  WorkflowNotFound,
  MergeRejected,
  MergeUnconfirmed,
  ForgeError,
  ForgeUnavailable,
} from './interface.mjs';

let failed = 0, passed = 0;
const ok = () => { passed++; };
const fail = (msg) => { failed++; console.error(`  FAIL: ${msg}`); };
const check = (cond, msg) => { if (cond) ok(); else fail(msg); };

// buildSpawn returns canned responses keyed by argv (matches the pattern
// in trackers/github-issues.test.mjs).
function buildSpawn(responses) {
  const calls = [];
  const fn = (cmd, args, options) => {
    calls.push({ cmd, args: [...args], input: options?.input });
    const key = args.join(' ');
    // `key in responses` rather than truthy-check — an empty-string response
    // is a legitimate mock (e.g. `gh pr merge` prints nothing on success).
    if (!(key in responses)) {
      return { status: 1, stdout: '', stderr: `no mock for: ${cmd} ${key}` };
    }
    const resp = responses[key];
    if (typeof resp === 'function') return resp(args, options);
    return { status: 0, stdout: resp, stderr: '' };
  };
  fn.calls = calls;
  return fn;
}

// Responses for buildSpawn, which takes a string or a function: a gh call
// that failed, saying `stderr`, and one that succeeded, printing `stdout`.
const refusing = (stderr) => () => ({ status: 1, stdout: '', stderr });
const printing = (stdout = '') => () => ({ status: 0, stdout, stderr: '' });

// A mock answering each of `answers` in turn — a string is stdout of a call
// that succeeded; a function or object is the call's whole result — and the
// last one ever after.
const answering = (...answers) => {
  let n = 0;
  return () => {
    const answer = answers[Math.min(n, answers.length - 1)];
    n += 1;
    const result = typeof answer === 'function' ? answer() : answer;
    return typeof result === 'string' ? { status: 0, stdout: result, stderr: '' } : result;
  };
};

const GH_ORIGIN = 'git@github.com:foo/bar.git\n';

console.log('# prCreate');

// Builds the right argv and parses the URL out of gh's stdout.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'pr create --repo foo/bar --title PR title --body-file - --base main --head feature/x':
      'https://github.com/foo/bar/pull/42\n',
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const pr = await forge.prCreate({ title: 'PR title', body: 'body', base: 'main', head: 'feature/x' });
  if (pr.number === 42 && pr.url === 'https://github.com/foo/bar/pull/42' && pr.id === 'foo/bar#42') ok();
  else fail(`prCreate result wrong: ${JSON.stringify(pr)}`);

  // body is piped on stdin via --body-file -
  const create = spawnFn.calls.find(c => c.args.includes('create'));
  if (create.input === 'body') ok();
  else fail(`prCreate did not pipe body on stdin: input=${create.input}`);
}

// draft: true adds --draft.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'pr create --repo foo/bar --title WIP --body-file - --draft':
      'https://github.com/foo/bar/pull/7\n',
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const pr = await forge.prCreate({ title: 'WIP', draft: true });
  if (pr.number === 7) ok();
  else fail(`draft prCreate wrong: ${JSON.stringify(pr)}`);
}

console.log('# prMerge');

// The PR as `gh api repos/{owner}/{repo}/pulls/{n}` prints it: unmerged,
// its head branch on this repository. prMerge reads it before it sends a
// merge, so every merge test answers that read (gh:310).
const restState = (over = {}) => JSON.stringify({
  number: 42, state: 'open', merged: false,
  head: { ref: 'feature/x', repo: { full_name: 'foo/bar' } },
  ...over,
});
const REST_KEY = 'api repos/foo/bar/pulls/42';

// Strategy maps to --merge / --squash / --rebase.
for (const [strategy, flag] of [['merge', '--merge'], ['squash', '--squash'], ['rebase', '--rebase']]) {
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    [REST_KEY]: restState(),
    [`pr merge 42 --repo foo/bar ${flag}`]: '',
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const res = await forge.prMerge({ id: 'foo/bar#42', strategy });
  if (res.merged === true && res.url === 'https://github.com/foo/bar/pull/42') ok();
  else fail(`prMerge ${strategy} wrong: ${JSON.stringify(res)}`);
}

// deleteBranch adds --delete-branch.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'api repos/foo/bar/pulls/9': restState({ number: 9 }),
    'pr merge 9 --repo foo/bar --squash --delete-branch': '',
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  await forge.prMerge({ id: '#9', strategy: 'squash', deleteBranch: true });
  const call = spawnFn.calls.find(c => c.args.includes('merge'));
  if (call.args.includes('--delete-branch')) ok();
  else fail(`deleteBranch not passed: ${call.args.join(' ')}`);
}

// Merge that gh rejects with a "not found" error → throws PrNotFound.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'api repos/foo/bar/pulls/99': restState({ number: 99 }),
    'pr merge 99 --repo foo/bar --merge': refusing('could not resolve pull request: not found'),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  let threw = null;
  try { await forge.prMerge({ id: 'foo/bar#99' }); } catch (e) { threw = e; }
  if (threw instanceof PrNotFound) ok();
  else fail(`expected PrNotFound, got: ${threw?.message ?? 'no throw'}`);
}

// Merge that gh rejects for other reasons → throws MergeRejected with the gh stderr.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'api repos/foo/bar/pulls/5': restState({ number: 5 }),
    'pr merge 5 --repo foo/bar --merge': refusing('PR is not mergeable: required reviews missing'),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  let threw = null;
  try { await forge.prMerge({ id: '5' }); } catch (e) { threw = e; }
  if (threw instanceof MergeRejected && /required reviews/i.test(threw.reason)) ok();
  else fail(`expected MergeRejected, got: ${threw?.message ?? 'no throw'}`);
}

// A PR that is gone cannot be merged: the read before the merge says so,
// and no merge is sent.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'api repos/foo/bar/pulls/77': refusing('gh: Not Found (HTTP 404)'),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  let threw = null;
  try { await forge.prMerge({ id: 'foo/bar#77' }); } catch (e) { threw = e; }
  if (threw instanceof PrNotFound && !spawnFn.calls.some((c) => c.args[1] === 'merge')) ok();
  else fail(`a missing PR is PrNotFound with no merge sent, got: ${threw?.message ?? 'no throw'}`);
}

// `base` is the branch the caller was given leave to merge into. It is held
// against the read made just before the merge, so a PR retargeted since is
// refused with nothing sent (gh:328). A merged PR is success wherever it went.
for (const [what, over, expected] of [
  ['the same base', { base: { ref: 'integration/x' } }, 'merged'],
  ['another base', { base: { ref: 'main' } }, 'BASE_CHANGED'],
  ['no base in the answer', {}, 'BASE_CHANGED'],
  ['another base, already merged', { base: { ref: 'main' }, state: 'closed', merged: true }, 'merged'],
]) {
  const spawnFn = buildSpawn({ [REST_KEY]: restState(over), 'pr merge 42 --repo foo/bar --squash': '' });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  let got;
  let message = '';
  try { got = (await forge.prMerge({ id: 'foo/bar#42', strategy: 'squash', base: 'integration/x' })).merged && 'merged'; } catch (e) { got = e.code; message = e.message; }
  const sent = spawnFn.calls.some((c) => c.args[1] === 'merge');
  if (got === expected && sent === (what === 'the same base')) ok();
  else fail(`prMerge with ${what}: ${got}, merge sent: ${sent} ${message}`);
  if (expected === 'merged' || message.includes('integration/x')) ok();
  else fail(`the refusal should name the expected base: ${message}`);
}

console.log('# prMerge: a merge gh did not answer is settled by reading the PR again (gh:310)');

const PR_URL = 'https://github.com/foo/bar/pull/42';
const MERGE_KEY = 'pr merge 42 --repo foo/bar --squash --delete-branch';
const REF_KEY = 'api --method DELETE repos/foo/bar/git/refs/heads/feature/x';
const GATEWAY_TIMEOUT = 'gh: HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)';
const BAD_GATEWAY = 'gh: Server Error (HTTP 502)';
// gh merged the PR and then could not delete its branch: the call exits
// non-zero with a 4xx that says nothing about the merge.
const BRANCH_UNDELETED = 'gh: failed to delete branch: DELETE "https://api.github.com/foo/bar/git/refs/heads/feature/x": 404 Reference does not exist (https://docs.github.com/rest)';
const UNMERGED = restState();
const MERGED = restState({ state: 'closed', merged: true });
const argvOf = (spawnFn) => spawnFn.calls.map((c) => c.args.join(' '));

// Runs one scenario: `reads` scripts the REST reads of the PR, `merge` is
// what `gh pr merge` answered, and a call the scenario did not script fails
// with a text saying so. Returns what the adapter did — out or err, the
// sleeps it asked for and every argv it ran — after asserting, in every
// scenario, that the merge command was run at most once. That is the
// invariant the re-read exists for: a second merge is what re-runs used to
// send behind a 504. (What gh itself does inside that one command is gh's.)
async function attempt(reads, merge, { deleteBranch = true } = {}) {
  const sleeps = [];
  const spawnFn = buildSpawn({
    [REST_KEY]: answering(...reads),
    [`pr merge 42 --repo foo/bar --squash${deleteBranch ? ' --delete-branch' : ''}`]: merge,
    [REF_KEY]: '',
  });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, {
    spawnFn,
    sleepFn: async (ms) => { sleeps.push(ms); },
  });
  let out = null;
  let err = null;
  try { out = await forge.prMerge({ id: 'foo/bar#42', strategy: 'squash', deleteBranch }); } catch (e) { err = e; }
  const merges = spawnFn.calls.filter((c) => c.args[1] === 'merge').length;
  check(merges <= 1, `the merge command ran ${merges} times — it is never run twice`);
  return { out, err, sleeps, argv: argvOf(spawnFn) };
}
const readsOf = ({ argv }) => argv.filter((a) => a === REST_KEY).length;
const NEVER_SENT = refusing('a merge was sent that the scenario did not script');

{
  // The reported case: gh's merge call gets a 504 Gateway Timeout, and the
  // PR has in fact merged. REST says so at the first re-read, so nothing
  // sleeps, and the merge counts.
  const run = await attempt([UNMERGED, MERGED], refusing(GATEWAY_TIMEOUT));
  check(run.out?.merged === true && run.out.url === PR_URL && run.err === null,
    `a 504 behind which the PR merged is a merge: ${JSON.stringify(run.out)} ${run.err?.message ?? ''}`);
  check(JSON.stringify(run.argv) === JSON.stringify([REST_KEY, MERGE_KEY, REST_KEY, REF_KEY]),
    `read, merge, re-read, then delete the branch: ${JSON.stringify(run.argv)}`);
  check(run.sleeps.length === 0, `the first re-read is at once: ${JSON.stringify(run.sleeps)}`);
}

{
  // A merge can land a few seconds after a 504, so "not merged" is read
  // again: at once, then after 2 s and 4 s.
  const run = await attempt([UNMERGED, UNMERGED, UNMERGED, MERGED], refusing(GATEWAY_TIMEOUT));
  check(run.out?.merged === true && run.err === null, `a late merge is still a merge: ${JSON.stringify(run.out)} ${run.err?.message ?? ''}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000, 4000]), `the re-reads step up the backoff: ${JSON.stringify(run.sleeps)}`);
  check(readsOf(run) === 4 && run.argv.at(-1) === REF_KEY, `read once before and three times after: ${JSON.stringify(run.argv)}`);
}

{
  // A 504, and the PR never merges: a rejection carrying gh's own text.
  const run = await attempt([UNMERGED], refusing(GATEWAY_TIMEOUT));
  check(run.err instanceof MergeRejected && run.err.code === 'MERGE_REJECTED' && run.err.reason === GATEWAY_TIMEOUT,
    `a PR that stays unmerged is MergeRejected with the 504 text: ${run.err?.message ?? 'no throw'}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000, 4000, 8000, 16000]), `every backoff step was read through: ${JSON.stringify(run.sleeps)}`);
  check(readsOf(run) === 6 && !run.argv.includes(REF_KEY), `an unmerged PR keeps its branch: ${JSON.stringify(run.argv)}`);
}

{
  // A 504, and every re-read fails too: nobody knows whether it merged, and
  // the error says so — with the 504 that started it.
  const run = await attempt([UNMERGED, refusing(BAD_GATEWAY)], refusing(GATEWAY_TIMEOUT));
  check(run.err instanceof MergeUnconfirmed && run.err.code === 'MERGE_UNCONFIRMED' && run.err.id === 'foo/bar#42'
      && run.err.reason === GATEWAY_TIMEOUT,
    `an unreadable PR after a 504 is MergeUnconfirmed: ${run.err?.message ?? 'no throw'}`);
  check(/nobody knows whether it merged/.test(run.err?.message ?? '') && /Re-running is safe/.test(run.err?.message ?? ''),
    `and its message says what is unknown and that a re-run is safe: ${run.err?.message}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000, 4000, 8000, 16000]) && readsOf(run) === 6 && !run.argv.includes(REF_KEY),
    `it read through the backoff and deleted nothing: ${JSON.stringify(run.sleeps)} ${JSON.stringify(run.argv)}`);
}

{
  // The forge answers "not merged" once, then goes silent past the
  // backoff. A half-minute-old read is no verdict on a merge that may have
  // landed since, so the outcome is unknown rather than rejected.
  const run = await attempt([UNMERGED, UNMERGED, refusing(BAD_GATEWAY)], refusing(GATEWAY_TIMEOUT));
  check(run.err instanceof MergeUnconfirmed && !(run.err instanceof MergeRejected),
    `an outage after one good read is MergeUnconfirmed: ${run.err?.message ?? 'no throw'}`);
}

{
  // A network failure is no answer either.
  const run = await attempt([UNMERGED, MERGED], refusing('gh: error connecting to api.github.com\ndial tcp: lookup api.github.com on 192.168.1.1:53: no such host'));
  check(run.out?.merged === true && run.err === null && run.sleeps.length === 0,
    `a merge that could not reach GitHub is re-read: ${JSON.stringify(run.out)} ${run.err?.message ?? ''}`);
}

{
  // A 5xx whose body happens to say "not found" is still no answer: the
  // unavailable check comes before the not-found one.
  const run = await attempt([UNMERGED, MERGED], refusing('gh: HTTP 502: {"message":"Not Found"}'));
  check(run.out?.merged === true && run.err === null, `a 5xx is never read as a missing PR: ${run.err?.message ?? ''}`);
}

{
  // The PR is read before anything is sent. One already merged — by an
  // earlier run whose merge call got a 504 while `gh pr view` went on
  // saying OPEN — is done: no merge is sent, and no branch is deleted.
  // This call merged nothing, somebody may have pushed to the branch
  // since, and gh deletes no branch for a merge it did not make either.
  const run = await attempt([MERGED], NEVER_SENT);
  check(run.out?.merged === true && run.out.url === PR_URL && run.err === null,
    `an already-merged PR is a merge: ${JSON.stringify(run.out)} ${run.err?.message ?? ''}`);
  check(JSON.stringify(run.argv) === JSON.stringify([REST_KEY]),
    `one read, and nothing else — no merge, no deletion: ${JSON.stringify(run.argv)}`);
}

{
  // The read before the merge is unavailable throughout: nothing is sent,
  // and the error says so.
  const run = await attempt([refusing(BAD_GATEWAY)], NEVER_SENT);
  check(run.err instanceof ForgeUnavailable && run.err.code === 'FORGE_UNAVAILABLE' && /no merge was sent/.test(run.err.message),
    `an unreadable PR sends no merge: ${run.err?.message ?? 'no throw'}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000, 4000, 8000, 16000]) && readsOf(run) === 5,
    `the read was retried through the backoff: ${JSON.stringify(run.sleeps)}`);
  check(!run.argv.includes(MERGE_KEY) && !run.argv.includes(REF_KEY), `nothing was sent or deleted: ${JSON.stringify(run.argv)}`);
}

{
  // The read before the merge fails once and then answers: the merge goes
  // ahead, and gh exiting 0 is the merge — gh deletes the branch itself.
  const run = await attempt([refusing('gh: HTTP 502'), UNMERGED], printing());
  check(run.out?.merged === true && run.err === null, `a read that recovers lets the merge through: ${run.err?.message ?? ''}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000]) && JSON.stringify(run.argv) === JSON.stringify([REST_KEY, REST_KEY, MERGE_KEY]),
    `one wait, then the merge, and no deletion of the adapter's own: ${JSON.stringify(run.sleeps)} ${JSON.stringify(run.argv)}`);
}

{
  // A 4xx is the forge answering, and its answer is final — but only once
  // the PR has been read, because gh can merge a PR and still fail. A PR
  // read not merged gets the original error, with nothing slept on.
  const rejected = await attempt([UNMERGED, UNMERGED], refusing('PR is not mergeable: required reviews missing'));
  check(rejected.err instanceof MergeRejected && rejected.err.reason === 'PR is not mergeable: required reviews missing'
      && !(rejected.err instanceof MergeUnconfirmed),
    `a rejection is MergeRejected: ${rejected.err?.message ?? 'no throw'}`);
  check(rejected.sleeps.length === 0 && JSON.stringify(rejected.argv) === JSON.stringify([REST_KEY, MERGE_KEY, REST_KEY]),
    `a rejection is settled with exactly one read, and no sleep: ${JSON.stringify(rejected.sleeps)} ${JSON.stringify(rejected.argv)}`);
  const gone = await attempt([UNMERGED, UNMERGED], refusing('could not resolve pull request: not found'));
  check(gone.err instanceof PrNotFound && gone.sleeps.length === 0 && JSON.stringify(gone.argv) === JSON.stringify([REST_KEY, MERGE_KEY, REST_KEY]),
    `a not-found is PrNotFound, after the same one read: ${gone.err?.message ?? 'no throw'} ${JSON.stringify(gone.argv)}`);
}

{
  // gh merged the PR and then failed to delete its branch. Its stderr is a
  // 4xx that says nothing about the merge; only the read knows. The merge
  // counts, and the deletion is tried here, best-effort.
  const run = await attempt([UNMERGED, MERGED], refusing(BRANCH_UNDELETED));
  check(run.out?.merged === true && run.err === null,
    `a merge that landed before gh failed counts: ${JSON.stringify(run.out)} ${run.err?.message ?? ''}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([]) && JSON.stringify(run.argv) === JSON.stringify([REST_KEY, MERGE_KEY, REST_KEY, REF_KEY]),
    `one read after the failed call, then the branch: ${JSON.stringify(run.sleeps)} ${JSON.stringify(run.argv)}`);
}

{
  // A plain refusal whose read cannot be had: the call's "no" was not the
  // last word after all, so nothing is known — unconfirmed, not rejected.
  const run = await attempt([UNMERGED, refusing(BAD_GATEWAY)], refusing(BRANCH_UNDELETED));
  check(run.err instanceof MergeUnconfirmed && !(run.err instanceof MergeRejected) && run.err.reason === BRANCH_UNDELETED,
    `an unreadable PR behind a refused call is MergeUnconfirmed: ${run.err?.message ?? 'no throw'}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000, 4000, 8000, 16000]) && !run.argv.includes(REF_KEY),
    `read through the backoff, and nothing deleted: ${JSON.stringify(run.sleeps)} ${JSON.stringify(run.argv)}`);
}

{
  // A plain refusal whose read fails in any other way: the forge did answer
  // the merge call, so its answer stands — the original error, as before
  // the read existed.
  for (const [what, failedRead] of [
    ['a PR that is gone', refusing('gh: Not Found (HTTP 404)')],
    ['a refused read', refusing('gh: Bad credentials (HTTP 401)')],
    ['a body that is not JSON', ''],
  ]) {
    const run = await attempt([UNMERGED, failedRead], refusing(BRANCH_UNDELETED));
    check(run.err instanceof MergeRejected && !(run.err instanceof MergeUnconfirmed) && run.err.reason === BRANCH_UNDELETED
        && run.sleeps.length === 0,
      `a read failing otherwise leaves the refusal as it was — ${what}: ${run.err?.message}`);
  }
}

{
  // Behind the 504, a read that fails in any way but the PR being gone — a
  // rate limit, a body that is not JSON — is no proof that the merge failed.
  // The merge is unconfirmed, and the reason carries what the read said, so
  // the PR is never listed as still open on the strength of it.
  for (const [what, failedRead, said] of [
    ['a rate limit', refusing('gh: API rate limit exceeded for 1.2.3.4. (HTTP 403)'), 'API rate limit exceeded'],
    ['a body that is not JSON', '', 'unparseable'],
  ]) {
    const run = await attempt([UNMERGED, failedRead], refusing(GATEWAY_TIMEOUT));
    check(run.err instanceof MergeUnconfirmed && !(run.err instanceof MergeRejected),
      `a read failing otherwise behind a 504 is MergeUnconfirmed — ${what}: ${run.err?.message ?? 'no throw'}`);
    check((run.err?.reason ?? '').includes(GATEWAY_TIMEOUT) && (run.err?.reason ?? '').includes(said) && run.sleeps.length === 0,
      `its reason carries the 504 and what the read said — ${what}: ${run.err?.reason}`);
  }
}

{
  // The branch gh never got to delete is deleted once the merge is known —
  // only a branch of this repository (compared without regard to case),
  // never a fork's, and not at all without deleteBranch.
  const onFork = restState({ state: 'closed', merged: true, head: { ref: 'feature/x', repo: { full_name: 'someone/fork' } } });
  const fork = await attempt([UNMERGED, onFork], refusing(GATEWAY_TIMEOUT));
  check(fork.out?.merged === true && !fork.argv.includes(REF_KEY), `a fork's branch is left alone: ${JSON.stringify(fork.argv)}`);

  const sameRepo = restState({ state: 'closed', merged: true, head: { ref: 'feature/x', repo: { full_name: 'Foo/Bar' } } });
  const cased = await attempt([UNMERGED, sameRepo], refusing(GATEWAY_TIMEOUT));
  check(cased.argv.at(-1) === REF_KEY, `this repository's branch is deleted whatever its case: ${JSON.stringify(cased.argv)}`);

  const noRepo = restState({ state: 'closed', merged: true, head: { ref: 'feature/x', repo: null } });
  const orphan = await attempt([UNMERGED, noRepo], refusing(GATEWAY_TIMEOUT));
  check(orphan.out?.merged === true && !orphan.argv.includes(REF_KEY), `a head that names no repository deletes nothing: ${JSON.stringify(orphan.argv)}`);

  const kept = await attempt([UNMERGED, MERGED], refusing(GATEWAY_TIMEOUT), { deleteBranch: false });
  check(kept.out?.merged === true && !kept.argv.includes(REF_KEY), `without deleteBranch the branch stays: ${JSON.stringify(kept.argv)}`);
}

{
  // Each segment of the ref is encoded for its place in the URL path. Left
  // as it is, `feature/foo#12` would delete `feature/foo` — a `#` ends a
  // path in a URL — and a space or a `?` would end the request.
  for (const [ref, encoded] of [
    ['feature/foo#12', 'feature/foo%2312'],
    ['feature/a?b c', 'feature/a%3Fb%20c'],
    ['feature/50%/ü', 'feature/50%25/%C3%BC'],
    ['feature/x', 'feature/x'],
  ]) {
    const merged = restState({ state: 'closed', merged: true, head: { ref, repo: { full_name: 'foo/bar' } } });
    const spawnFn = buildSpawn({ [REST_KEY]: answering(UNMERGED, merged), [MERGE_KEY]: refusing(GATEWAY_TIMEOUT) });
    const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn, sleepFn: async () => {} });
    let err = null;
    try { await forge.prMerge({ id: 'foo/bar#42', strategy: 'squash', deleteBranch: true }); } catch (e) { err = e; }
    const deletions = spawnFn.calls.filter((c) => c.args.includes('DELETE')).map((c) => c.args.at(-1));
    check(err === null && JSON.stringify(deletions) === JSON.stringify([`repos/foo/bar/git/refs/heads/${encoded}`]),
      `the ref reaches gh encoded, segment by segment — ${ref}: ${JSON.stringify(deletions)} ${err?.message ?? ''}`);
  }
}

{
  // The deletion is best-effort: the merge stands when it fails, because
  // the branch may be gone already.
  const spawnFn = buildSpawn({
    [REST_KEY]: answering(UNMERGED, MERGED),
    [MERGE_KEY]: refusing(GATEWAY_TIMEOUT),
    [REF_KEY]: refusing('Reference does not exist (HTTP 422)'),
  });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn, sleepFn: async () => {} });
  let res = null;
  let err = null;
  try { res = await forge.prMerge({ id: 'foo/bar#42', strategy: 'squash', deleteBranch: true }); } catch (e) { err = e; }
  check(res?.merged === true && res.url === PR_URL, `a failed branch deletion does not undo a merge: ${JSON.stringify(res)} ${err?.message ?? ''}`);
  check(spawnFn.calls.filter((c) => c.args[1] === 'merge').length === 1, 'and sends no merge');
}

{
  // A re-read that answers in any other way is that answer, at once. A PR
  // that is gone is PrNotFound — after the merge call as well as before it.
  const after = await attempt([UNMERGED, refusing('gh: Not Found (HTTP 404)')], refusing(GATEWAY_TIMEOUT));
  check(after.err instanceof PrNotFound && after.sleeps.length === 0 && JSON.stringify(after.argv) === JSON.stringify([REST_KEY, MERGE_KEY, REST_KEY]),
    `a PR gone on the re-read is PrNotFound: ${after.err?.message ?? 'no throw'} ${JSON.stringify(after.argv)}`);
  const before = await attempt([refusing('gh: Not Found (HTTP 404)')], NEVER_SENT);
  check(before.err instanceof PrNotFound && before.sleeps.length === 0 && JSON.stringify(before.argv) === JSON.stringify([REST_KEY]),
    `a PR gone before the merge is PrNotFound, with nothing sent: ${JSON.stringify(before.argv)}`);
  // Any other failure of the read is a plain error carrying gh's text.
  const denied = await attempt([refusing('gh: Bad credentials (HTTP 401)')], NEVER_SENT);
  check(denied.err instanceof Error && !(denied.err instanceof ForgeError) && /Bad credentials/.test(denied.err.message) && denied.sleeps.length === 0,
    `a 401 on the read is a plain error, final at once: ${denied.err?.message}`);
  const garbage = await attempt([''], NEVER_SENT);
  check(garbage.err instanceof Error && !(garbage.err instanceof ForgeError) && /unparseable/.test(garbage.err.message) && !garbage.argv.includes(MERGE_KEY),
    `stdout that is not the PR is a plain error: ${garbage.err?.message}`);
}

{
  // Only stdout is the PR: gh can print a hint on stderr beside a good read.
  const run = await attempt([{ status: 0, stdout: MERGED, stderr: '✓ something verbose gh felt like saying\n' }], NEVER_SENT);
  check(run.out?.merged === true && run.err === null, `stderr beside a good read is ignored: ${run.err?.message ?? ''}`);
}

console.log('# prView');

// Returns normalized fields plus a _raw escape hatch.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'pr view 42 --repo foo/bar --json number,url,state,title,mergeable,mergeStateStatus,reviewDecision,headRefName,baseRefName,isDraft,mergedAt,createdAt,updatedAt':
      JSON.stringify({
        number: 42, url: 'https://github.com/foo/bar/pull/42', state: 'OPEN',
        title: 'PR title', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
        reviewDecision: '', headRefName: 'feature/x', baseRefName: 'main',
        isDraft: false, mergedAt: null, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-02T00:00:00Z',
      }),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const view = await forge.prView({ id: 'foo/bar#42' });
  if (view.number === 42 && view.state === 'OPEN' && view.mergeable === 'MERGEABLE'
      && view._raw.headRefName === 'feature/x') ok();
  else fail(`prView wrong: ${JSON.stringify(view)}`);
  if (view.createdAt === '2026-09-01T00:00:00Z') ok();
  else fail(`prView createdAt wrong: ${view.createdAt}`);
  if (view.updatedAt === '2026-09-02T00:00:00Z') ok();
  else fail(`prView updatedAt wrong: ${view.updatedAt}`);
}

// not-found surfaces as PrNotFound.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'pr view 999 --repo foo/bar --json number,url,state,title,mergeable,mergeStateStatus,reviewDecision,headRefName,baseRefName,isDraft,mergedAt,createdAt,updatedAt':
      () => ({ status: 1, stdout: '', stderr: 'pull request not found' }),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  let threw = null;
  try { await forge.prView({ id: '999' }); } catch (e) { threw = e; }
  if (threw instanceof PrNotFound) ok();
  else fail(`prView not-found wrong: ${threw?.message ?? 'no throw'}`);
}

// A forge that cannot answer — a 5xx, a network failure — leaves the PR's
// state unknown, which is ForgeUnavailable (gh:310): not a plain error, and
// never a missing PR, even when the failure text has not-found words in it.
for (const stderr of [
  'gh: HTTP 502: 502 Bad Gateway (https://api.github.com/graphql)',
  'gh: error connecting to api.github.com\ndial tcp: lookup api.github.com: no such host',
  'gh: HTTP 502: {"message":"Not Found"}',
]) {
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'pr view 42 --repo foo/bar --json number,url,state,title,mergeable,mergeStateStatus,reviewDecision,headRefName,baseRefName,isDraft,mergedAt,createdAt,updatedAt':
      refusing(stderr),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  let threw = null;
  try { await forge.prView({ id: 'foo/bar#42' }); } catch (e) { threw = e; }
  if (threw instanceof ForgeUnavailable && threw.code === 'FORGE_UNAVAILABLE' && /gh pr view failed: /.test(threw.message)
      && threw.message.includes(stderr.trim())) ok();
  else fail(`an unanswered prView is ForgeUnavailable, got: ${threw?.message ?? 'no throw'}`);
}

// A 4xx is an answer, and stays a plain error carrying gh's text.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'pr view 42 --repo foo/bar --json number,url,state,title,mergeable,mergeStateStatus,reviewDecision,headRefName,baseRefName,isDraft,mergedAt,createdAt,updatedAt':
      refusing('gh: HTTP 401: Bad credentials (https://api.github.com/graphql)'),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  let threw = null;
  try { await forge.prView({ id: 'foo/bar#42' }); } catch (e) { threw = e; }
  if (threw && !(threw instanceof ForgeError) && /Bad credentials/.test(threw.message)) ok();
  else fail(`a 4xx on prView stays a plain error, got: ${threw?.message ?? 'no throw'}`);
}

console.log('# prList');
{
  const listJson = JSON.stringify([
    { number: 78, title: 'fix: three context bugs', url: 'https://x/pull/78',
      headRefName: 'chore/framework-modernization', headRefOid: 'a1b2c3', baseRefName: 'main',
      mergedAt: '2026-09-06T07:19:52Z', state: 'MERGED' },
    { number: 77, title: 'release: v0.17.0-beta.0', url: 'https://x/pull/77',
      headRefName: 'release/v0.17.0-beta.0', baseRefName: 'main',
      mergedAt: '2026-08-01T00:00:00Z', state: 'MERGED' },
  ]);
  const key = 'pr list --repo foo/bar --state merged --limit 100 --json '
    + 'number,title,url,headRefName,headRefOid,baseRefName,mergedAt,state --base main '
    + '--search merged:>2026-07-01';
  const spawnFn = buildSpawn({ [key]: listJson });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  const prs = await forge.prList({ base: 'main', search: 'merged:>2026-07-01' });
  if (prs.length === 2) ok(); else fail(`prList returned ${prs.length}`);
  if (prs[0]?.id === 'foo/bar#78') ok(); else fail(`prList id wrong: ${prs[0]?.id}`);
  if (prs[0]?.headRefName === 'chore/framework-modernization') ok();
  else fail(`prList headRefName wrong: ${prs[0]?.headRefName}`);
  if (prs[0]?.mergedAt === '2026-09-06T07:19:52Z') ok(); else fail('prList mergedAt wrong');
  if (prs[0]?.headSha === 'a1b2c3') ok(); else fail(`prList headSha wrong: ${prs[0]?.headSha}`);
  if (prs.truncated === undefined) ok(); else fail('a list shorter than the limit is complete');
  if (spawnFn.calls[0].args.includes('--search')) ok(); else fail('prList did not pass --search');
  if (spawnFn.calls[0].args.includes('merged')) ok(); else fail('prList did not pass state');
}

{
  // An empty list is a legitimate answer, not a parse error. gh prints
  // nothing at all in some versions, so the adapter must tolerate '' too.
  const key = 'pr list --repo foo/bar --state merged --limit 100 --json '
    + 'number,title,url,headRefName,headRefOid,baseRefName,mergedAt,state';
  const spawnFn = buildSpawn({ [key]: '' });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  const prs = await forge.prList({});
  if (Array.isArray(prs) && prs.length === 0) ok();
  else fail(`prList on empty stdout should be [], got ${JSON.stringify(prs)}`);
}

{
  // `head` filters by source branch — how task-pr.mjs finds the PR a
  // previous --create run already opened for the task branch.
  const listJson = JSON.stringify([
    { number: 9, title: 'feat: x', url: 'https://x/pull/9',
      headRefName: 'feature/x', baseRefName: 'main', mergedAt: null, state: 'OPEN' },
  ]);
  const key = 'pr list --repo foo/bar --state open --limit 100 --json '
    + 'number,title,url,headRefName,headRefOid,baseRefName,mergedAt,state --head feature/x';
  const spawnFn = buildSpawn({ [key]: listJson });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  const prs = await forge.prList({ state: 'open', head: 'feature/x' });
  if (prs.length === 1 && prs[0]?.id === 'foo/bar#9' && prs[0]?.state === 'OPEN') ok();
  else fail(`prList head filter wrong: ${JSON.stringify(prs)}`);
}

{
  // As many PRs as were asked for: there may be more, and the caller has to
  // be able to tell, since "no PR targets this branch" is not true of a list
  // that was cut off.
  const key = 'pr list --repo foo/bar --state all --limit 2 --json '
    + 'number,title,url,headRefName,headRefOid,baseRefName,mergedAt,state';
  const rows = [1, 2].map((number) => ({ number, title: 't', url: 'u', headRefName: `b${number}`,
    headRefOid: `sha${number}`, baseRefName: 'main', mergedAt: null, state: 'CLOSED' }));
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn: buildSpawn({ [key]: JSON.stringify(rows) }) });
  const prs = await forge.prList({ state: 'all', limit: 2 });
  if (prs.truncated === true && Object.keys(prs).length === 2) ok();
  else fail(`a full list should be flagged truncated, unenumerably: ${prs.truncated} ${Object.keys(prs)}`);
}

console.log('# prChecks');

const CHECKS_KEY = 'pr checks 42 --repo foo/bar --json name,state,bucket,link';
const CHECKS_URL = 'https://github.com/foo/bar/pull/42/checks';

// All-pass rows → success; the argv asks for the bucket categorization
// the aggregate state is derived from.
{
  const spawnFn = buildSpawn({
    [CHECKS_KEY]: JSON.stringify([
      { name: 'build', state: 'SUCCESS', bucket: 'pass', link: 'https://x/build' },
      { name: 'lint', state: 'SKIPPED', bucket: 'skipping', link: 'https://x/lint' },
    ]),
  });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  const checks = await forge.prChecks({ id: 'foo/bar#42' });
  if (checks.state === 'success' && checks.url === CHECKS_URL && checks.failing.length === 0) ok();
  else fail(`prChecks success wrong: ${JSON.stringify(checks)}`);
  if (spawnFn.calls[0].args.join(' ') === CHECKS_KEY) ok();
  else fail(`prChecks argv wrong: ${spawnFn.calls[0].args.join(' ')}`);
}

// A failing row: gh exits 1 with the checks JSON still on stdout — the
// JSON is the answer, the exit status carries nothing it does not. The
// failing list names the failed check and its link.
{
  const spawnFn = buildSpawn({
    [CHECKS_KEY]: () => ({
      status: 1,
      stdout: JSON.stringify([
        { name: 'build', state: 'SUCCESS', bucket: 'pass', link: 'https://x/build' },
        { name: 'test', state: 'FAILURE', bucket: 'fail', link: 'https://x/test' },
      ]),
      stderr: 'some checks were failing',
    }),
  });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  const checks = await forge.prChecks({ id: 'foo/bar#42' });
  if (checks.state === 'failure' && checks.failing.length === 1
      && checks.failing[0].name === 'test' && checks.failing[0].url === 'https://x/test') ok();
  else fail(`prChecks failure wrong: ${JSON.stringify(checks)}`);
}

// Pending rows: gh exits 8 — again the JSON decides, and the state is
// pending, not failure.
{
  const spawnFn = buildSpawn({
    [CHECKS_KEY]: () => ({
      status: 8,
      stdout: JSON.stringify([
        { name: 'build', state: 'IN_PROGRESS', bucket: 'pending', link: 'https://x/build' },
      ]),
      stderr: '',
    }),
  });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  const checks = await forge.prChecks({ id: 'foo/bar#42' });
  if (checks.state === 'pending' && checks.failing.length === 0) ok();
  else fail(`prChecks pending wrong: ${JSON.stringify(checks)}`);
}

// No CI at all — the real gh 2.89 shape: no JSON on stdout, exit 1, and
// "no checks reported on the '<branch>' branch" on stderr. That absence is
// the answer, 'none', not an error.
{
  const spawnFn = buildSpawn({
    [CHECKS_KEY]: () => ({ status: 1, stdout: '', stderr: "no checks reported on the 'feature/x' branch" }),
  });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  const checks = await forge.prChecks({ id: 'foo/bar#42' });
  if (checks.state === 'none' && checks.failing.length === 0 && checks.url === CHECKS_URL) ok();
  else fail(`prChecks no-checks-reported wrong: ${JSON.stringify(checks)}`);
}

// No rows at all → 'none' too (other gh versions print an empty array).
{
  const spawnFn = buildSpawn({ [CHECKS_KEY]: '[]' });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  const checks = await forge.prChecks({ id: 'foo/bar#42' });
  if (checks.state === 'none' && checks.failing.length === 0) ok();
  else fail(`prChecks none wrong: ${JSON.stringify(checks)}`);
}

// Not-found prose maps to PrNotFound, as prMerge does — the PR is gone,
// not check-less.
{
  const spawnFn = buildSpawn({
    [CHECKS_KEY]: () => ({ status: 1, stdout: '', stderr: 'could not resolve pull request: not found' }),
  });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  let threw = null;
  try { await forge.prChecks({ id: 'foo/bar#42' }); } catch (e) { threw = e; }
  if (threw instanceof PrNotFound) ok();
  else fail(`prChecks not-found wrong: ${threw?.message ?? 'no throw'}`);
}

// A cancelled check never passed — it counts as failing, not as done.
{
  const spawnFn = buildSpawn({
    [CHECKS_KEY]: JSON.stringify([
      { name: 'e2e', state: 'CANCELLED', bucket: 'cancel', link: 'https://x/e2e' },
    ]),
  });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  const checks = await forge.prChecks({ id: 'foo/bar#42' });
  if (checks.state === 'failure' && checks.failing[0]?.name === 'e2e') ok();
  else fail(`prChecks cancel wrong: ${JSON.stringify(checks)}`);
}

// Output that is not JSON — gh printing prose on an auth or network
// failure — is the one real error, whatever the exit status.
{
  const spawnFn = buildSpawn({
    [CHECKS_KEY]: refusing('gh: authentication required'),
  });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  let threw = null;
  try { await forge.prChecks({ id: 'foo/bar#42' }); } catch (e) { threw = e; }
  if (threw && !(threw instanceof ForgeError) && /authentication required/.test(threw.message)) ok();
  else fail(`prChecks non-JSON wrong: ${threw?.message ?? 'no throw'}`);
}

// A forge that cannot answer — a 5xx, a network failure — leaves the PR's
// CI unknown, and that is ForgeUnavailable: not 'none' (which would let a
// merge through), not a plain error (gh:310). prChecks does not retry; the
// message keeps gh's text and the read is made exactly once.
for (const stderr of [
  'gh: HTTP 502: 502 Bad Gateway (https://api.github.com/graphql)',
  'gh: error connecting to api.github.com\ndial tcp: lookup api.github.com: no such host',
  'gh: HTTP 502: no checks reported, the forge says',
]) {
  const spawnFn = buildSpawn({ [CHECKS_KEY]: refusing(stderr) });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  let threw = null;
  try { await forge.prChecks({ id: 'foo/bar#42' }); } catch (e) { threw = e; }
  if (threw instanceof ForgeUnavailable && threw.code === 'FORGE_UNAVAILABLE' && /gh pr checks 42 failed: /.test(threw.message)
      && threw.message.includes(stderr.trim())) ok();
  else fail(`an unanswered prChecks is ForgeUnavailable, got: ${threw?.message ?? 'no throw'}`);
  if (spawnFn.calls.length === 1) ok();
  else fail(`prChecks retried on its own: ${spawnFn.calls.length} calls`);
}

// A 4xx on prChecks is an answer: a plain error with gh's text — neither
// retried nor unavailable. A missing PR stays PrNotFound, as above.
{
  const spawnFn = buildSpawn({ [CHECKS_KEY]: refusing('gh: HTTP 401: Bad credentials (https://api.github.com/graphql)') });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn });
  let threw = null;
  try { await forge.prChecks({ id: 'foo/bar#42' }); } catch (e) { threw = e; }
  if (threw && !(threw instanceof ForgeError) && /Bad credentials/.test(threw.message)) ok();
  else fail(`a 4xx on prChecks stays a plain error, got: ${threw?.message ?? 'no throw'}`);
}

console.log('# releaseView');

// Normalizes the JSON gh release view returns.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'release view v1.2.3 --repo foo/bar --json name,tagName,url,publishedAt,isDraft,isPrerelease':
      JSON.stringify({
        name: 'Release 1.2.3', tagName: 'v1.2.3',
        url: 'https://github.com/foo/bar/releases/tag/v1.2.3',
        publishedAt: '2026-05-01T00:00:00Z', isDraft: false, isPrerelease: false,
      }),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const rel = await forge.releaseView({ tag: 'v1.2.3' });
  if (rel.tag === 'v1.2.3' && rel.name === 'Release 1.2.3'
      && rel.url === 'https://github.com/foo/bar/releases/tag/v1.2.3' && rel.isPrerelease === false) ok();
  else fail(`releaseView wrong: ${JSON.stringify(rel)}`);
}

// not-found surfaces as ReleaseNotFound.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'release view v9.9.9 --repo foo/bar --json name,tagName,url,publishedAt,isDraft,isPrerelease':
      () => ({ status: 1, stdout: '', stderr: 'release not found' }),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  let threw = null;
  try { await forge.releaseView({ tag: 'v9.9.9' }); } catch (e) { threw = e; }
  if (threw instanceof ReleaseNotFound) ok();
  else fail(`releaseView not-found wrong: ${threw?.message ?? 'no throw'}`);
}

console.log('# releaseCreate');

// Builds the right argv with all options and parses the URL from stdout.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'release create v1.2.3 --repo foo/bar --target abc123 --title Release 1.2.3 --generate-notes':
      'https://github.com/foo/bar/releases/tag/v1.2.3\n',
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const rel = await forge.releaseCreate({ tag: 'v1.2.3', target: 'abc123', title: 'Release 1.2.3' });
  if (rel.tag === 'v1.2.3' && rel.url === 'https://github.com/foo/bar/releases/tag/v1.2.3') ok();
  else fail(`releaseCreate full wrong: ${JSON.stringify(rel)}`);
}

// Without target/title/generateNotes the argv is minimal: repo + tag only.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'release create v0.1.0 --repo foo/bar': 'https://github.com/foo/bar/releases/tag/v0.1.0\n',
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const rel = await forge.releaseCreate({ tag: 'v0.1.0', generateNotes: false });
  if (rel.url === 'https://github.com/foo/bar/releases/tag/v0.1.0') ok();
  else fail(`releaseCreate minimal wrong: ${JSON.stringify(rel)}`);
  const call = spawnFn.calls.find(c => c.args.includes('create'));
  if (call.args.includes('--generate-notes')) fail('releaseCreate passed --generate-notes despite generateNotes: false');
  else ok();
  if (call.args.includes('--target') || call.args.includes('--title')) fail('releaseCreate passed target/title when unset');
  else ok();
}

// URL is the last stdout line (gh may print warnings first).
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'release create v2.0.0 --repo foo/bar --generate-notes':
      'warning: something verbose\nhttps://github.com/foo/bar/releases/tag/v2.0.0\n\n',
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const rel = await forge.releaseCreate({ tag: 'v2.0.0' });
  if (rel.url === 'https://github.com/foo/bar/releases/tag/v2.0.0') ok();
  else fail(`releaseCreate URL parse wrong: ${JSON.stringify(rel)}`);
}

// Non-zero exit throws with stderr.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'release create v3.0.0 --repo foo/bar --generate-notes': () => ({
      status: 1, stdout: '', stderr: 'tag already exists',
    }),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  let threw = null;
  try { await forge.releaseCreate({ tag: 'v3.0.0' }); } catch (e) { threw = e; }
  if (threw && /tag already exists/.test(threw.message)) ok();
  else fail(`releaseCreate failure wrong: ${threw?.message ?? 'no throw'}`);
}

console.log('# workflowRunFind');

// Finds the most recent run for a workflow/branch, returns null when none.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'run list --repo foo/bar --workflow publish.yml --limit 1 --json databaseId,status,conclusion,url,headBranch,createdAt --branch v1.2.3':
      JSON.stringify([{
        databaseId: 12345, status: 'completed', conclusion: 'success',
        url: 'https://github.com/foo/bar/actions/runs/12345',
        headBranch: 'v1.2.3', createdAt: '2026-05-01T00:00:00Z',
      }]),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const run = await forge.workflowRunFind({ workflow: 'publish.yml', branch: 'v1.2.3' });
  if (run.runId === '12345' && run.status === 'completed' && run.conclusion === 'success') ok();
  else fail(`workflowRunFind wrong: ${JSON.stringify(run)}`);
}

{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'run list --repo foo/bar --workflow publish.yml --limit 1 --json databaseId,status,conclusion,url,headBranch,createdAt --branch v0.0.0':
      JSON.stringify([]),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const run = await forge.workflowRunFind({ workflow: 'publish.yml', branch: 'v0.0.0' });
  if (run === null) ok();
  else fail(`workflowRunFind no-results wrong: ${JSON.stringify(run)}`);
}

console.log('# workflowRunWatch');

// Success: exit 0, returns { exitCode: 0 }.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'run watch 999 --repo foo/bar --exit-status': '',
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const res = await forge.workflowRunWatch({ runId: '999', exitStatus: true });
  if (res.exitCode === 0) ok();
  else fail(`workflowRunWatch success wrong: ${JSON.stringify(res)}`);
}

// Failure: non-zero exit code surfaces via res.exitCode without throwing,
// so callers can record the failure URL.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'run watch 999 --repo foo/bar --exit-status': () => ({
      status: 1, stdout: '', stderr: 'workflow run failed',
    }),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  const res = await forge.workflowRunWatch({ runId: '999', exitStatus: true });
  if (res.exitCode === 1 && /failed/.test(res.stderr)) ok();
  else fail(`workflowRunWatch failure wrong: ${JSON.stringify(res)}`);
}

// "Not found" stderr surfaces as WorkflowNotFound.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GH_ORIGIN,
    'run watch 999 --repo foo/bar': () => ({
      status: 1, stdout: '', stderr: 'could not find workflow run',
    }),
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  let threw = null;
  try { await forge.workflowRunWatch({ runId: '999' }); } catch (e) { threw = e; }
  if (threw instanceof WorkflowNotFound) ok();
  else fail(`workflowRunWatch not-found wrong: ${threw?.message ?? 'no throw'}`);
}

console.log('# repo resolution');

// Explicit config.repo wins over the git remote.
{
  let calledGit = false;
  const spawnFn = buildSpawn({});
  const wrapped = (cmd, args, opts) => {
    if (cmd === 'git') calledGit = true;
    return spawnFn(cmd, args, opts);
  };
  const forge = createForge({ type: 'github', repo: 'explicit/repo' }, { spawnFn: wrapped });
  if (forge.identity === 'github:explicit/repo' && !calledGit) ok();
  else fail(`explicit repo failed: identity=${forge.identity} calledGit=${calledGit}`);
}

// 'auto' falls back to parsing the git remote.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': 'https://github.com/some/proj.git\n',
  });
  const forge = createForge({ type: 'github', repo: 'auto' }, { spawnFn });
  if (forge.identity === 'github:some/proj') ok();
  else fail(`auto-resolve wrong: identity=${forge.identity}`);
}

console.log('# SSH host alias origin (gh:280)');
{
  const spawnFn = buildSpawn({
    'remote get-url origin': 'git@github-work:foo/bar.git\n',
    '-G github-work': 'user git\nhostname github.com\n',
  });
  const forge = createForge({ type: 'github' }, { spawnFn });
  if (forge.identity === 'github:foo/bar') ok();
  else fail(`alias origin resolved wrong: identity=${forge.identity}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
