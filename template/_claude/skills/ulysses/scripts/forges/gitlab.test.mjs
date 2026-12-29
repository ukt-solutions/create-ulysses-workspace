#!/usr/bin/env node
// Tests for the GitLab forge adapter. Uses an injected spawnFn to mock
// glab calls — no subprocess actually runs.
// Run: node template/_claude/skills/ulysses/scripts/forges/gitlab.test.mjs
import {
  createForge, PrNotFound, ReleaseNotFound, MergeRejected, MergeUnconfirmed, ForgeError, ForgeUnavailable,
} from './interface.mjs';

let failed = 0, passed = 0;
const ok = () => { passed++; };
const fail = (msg) => { failed++; console.error(`  FAIL: ${msg}`); };
const check = (cond, msg) => { if (cond) ok(); else fail(msg); };

// buildSpawn returns canned responses keyed by argv (matches the pattern
// in github.test.mjs). It also captures env so host handling is observable.
function buildSpawn(responses) {
  const calls = [];
  const fn = (cmd, args, options) => {
    calls.push({ cmd, args: [...args], input: options?.input, env: options?.env });
    const key = args.join(' ');
    // `key in responses` rather than truthy-check — an empty-string response
    // is a legitimate mock (e.g. `glab mr merge` prints nothing on success).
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

const GL_ORIGIN = 'git@gitlab.com:group/sub/proj.git\n';
const PROJECT = 'group/sub/proj';
const MR_URL = `https://gitlab.com/${PROJECT}/-/merge_requests`;
const HEAD_SHA = 'c0ffee1234567890abcdef1234567890abcdef12';

// A merge request entity as `glab ... --output json` prints it (the raw
// GitLab API shape; `sha` is omitted unless a test adds it, so the default
// exercises a view that cannot supply the merge's --sha).
const mrEntity = (over = {}) => JSON.stringify({
  iid: 42,
  title: 'feat: the thing',
  state: 'opened',
  source_branch: 'feature/x',
  target_branch: 'main',
  web_url: `${MR_URL}/42`,
  merged_at: null,
  draft: false,
  has_conflicts: false,
  detailed_merge_status: 'not_approved',
  references: { short: '!42', relative: '!42', full: `${PROJECT}!42` },
  ...over,
});

// Responses for buildSpawn, which takes a string or a function: a glab call
// that failed, saying `stderr`, and one that succeeded, printing nothing.
const refusing = (stderr) => () => ({ status: 1, stdout: '', stderr });
const EXIT_0 = () => ({ status: 0, stdout: '', stderr: '' });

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

console.log('# prCreate');

// Builds the right argv and parses the MR number out of glab's stdout.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr create --repo ${PROJECT} --title MR title --description body --yes --target-branch main --source-branch feature/x`]:
      `${MR_URL}/42\n`,
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  const pr = await forge.prCreate({ title: 'MR title', body: 'body', base: 'main', head: 'feature/x' });
  if (pr.number === 42 && pr.url === `${MR_URL}/42` && pr.id === `${PROJECT}!42`) ok();
  else fail(`prCreate result wrong: ${JSON.stringify(pr)}`);
  // The description travels as an argv element — glab has no --body-file.
  const create = spawnFn.calls.find(c => c.args.includes('create'));
  if (create.args[create.args.indexOf('--description') + 1] === 'body') ok();
  else fail(`prCreate did not pass the description: ${create.args.join(' ')}`);
}

// draft: true adds --draft.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr create --repo ${PROJECT} --title WIP --description  --yes --draft`]: `${MR_URL}/7\n`,
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  const pr = await forge.prCreate({ title: 'WIP', draft: true });
  if (pr.number === 7) ok();
  else fail(`draft prCreate wrong: ${JSON.stringify(pr)}`);
}

console.log('# prMerge');

// The view of an MR as it is before a merge: opened. prMerge views the MR
// before it sends anything, so every merge test answers that view.
const MERGED_AT = '2026-09-06T07:19:52Z';
const OPENED = mrEntity();
const MERGED = mrEntity({ state: 'merged', merged_at: MERGED_AT });
// A view mock for an MR that merges between the view before the merge and
// the view after it: opened the first time, merged from then on.
const mergingView = (over = {}) => {
  let views = 0;
  return () => {
    const entity = views === 0 ? over : { ...over, state: 'merged', merged_at: MERGED_AT };
    views += 1;
    return { status: 0, stdout: mrEntity(entity), stderr: '' };
  };
};

// Strategy maps to --squash / --rebase, plain merge adds no flag — and
// --auto-merge=false is always present (glab's default auto-merge would
// queue the merge behind a running pipeline and still exit 0). The
// entity reports no head SHA, so the merge proceeds without --sha rather
// than failing. The merge is verified: the MR is viewed before (draft
// check) and after (it must read MERGED).
for (const [strategy, flag] of [['merge', null], ['squash', '--squash'], ['rebase', '--rebase']]) {
  const key = `mr merge 42 --repo ${PROJECT} --yes --auto-merge=false${flag ? ` ${flag}` : ''}`;
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr view 42 --repo ${PROJECT} --output json`]: mergingView(),
    [key]: '',
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  const res = await forge.prMerge({ id: `${PROJECT}!42`, strategy });
  if (res.merged === true && res.url === `${MR_URL}/42`) ok();
  else fail(`prMerge ${strategy} wrong: ${JSON.stringify(res)}`);
  const views = spawnFn.calls.filter((c) => c.args[1] === 'view');
  if (views.length === 2) ok();
  else fail(`prMerge ${strategy} should view the MR before and after glab: ${views.length} views`);
  const merge = spawnFn.calls.find((c) => c.args[1] === 'merge');
  if (!merge.args.includes('--sha')) ok();
  else fail(`prMerge ${strategy} passed --sha without a known SHA: ${merge.args.join(' ')}`);
}

// A view that reports the head SHA passes it as --sha — projects (or
// whole groups) can require the merge to name the exact head it expects.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr view 42 --repo ${PROJECT} --output json`]: mergingView({ sha: HEAD_SHA }),
    [`mr merge 42 --repo ${PROJECT} --yes --auto-merge=false --sha ${HEAD_SHA}`]: '',
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  const res = await forge.prMerge({ id: `${PROJECT}!42` });
  if (res.merged === true && res.url === `${MR_URL}/42`) ok();
  else fail(`prMerge with sha wrong: ${JSON.stringify(res)}`);
  const merge = spawnFn.calls.find((c) => c.args[1] === 'merge');
  if (merge.args.includes('--sha') && merge.args[merge.args.indexOf('--sha') + 1] === HEAD_SHA) ok();
  else fail(`--sha not passed with the view's SHA: ${merge.args.join(' ')}`);
}

// A queued merge fools glab (exit 0) but not the post-merge view: the MR
// still reads OPEN, so the merge did not happen.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr view 42 --repo ${PROJECT} --output json`]: mrEntity(), // still opened
    [`mr merge 42 --repo ${PROJECT} --yes --auto-merge=false`]: '',
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  let threw = null;
  try { await forge.prMerge({ id: '42' }); } catch (e) { threw = e; }
  if (threw instanceof MergeRejected && /queued/i.test(threw.reason)) ok();
  else fail(`queued merge wrong: ${threw?.message ?? 'no throw'}`);
}

// A draft MR is refused before glab merge is ever called.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr view 42 --repo ${PROJECT} --output json`]: mrEntity({ draft: true }),
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  let threw = null;
  try { await forge.prMerge({ id: '42' }); } catch (e) { threw = e; }
  if (threw instanceof MergeRejected && /draft/i.test(threw.reason)) ok();
  else fail(`draft refusal wrong: ${threw?.message ?? 'no throw'}`);
  if (!spawnFn.calls.some((c) => c.args[1] === 'merge')) ok();
  else fail('glab mr merge ran for a draft MR');
}

// deleteBranch adds --remove-source-branch.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr view 9 --repo ${PROJECT} --output json`]: mergingView({ iid: 9 }),
    [`mr merge 9 --repo ${PROJECT} --yes --auto-merge=false --squash --remove-source-branch`]: '',
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  await forge.prMerge({ id: '!9', strategy: 'squash', deleteBranch: true });
  const call = spawnFn.calls.find(c => c.args.includes('merge'));
  if (call.args.includes('--remove-source-branch')) ok();
  else fail(`deleteBranch not passed: ${call.args.join(' ')}`);
}

// Merge that glab rejects with a 404 → throws PrNotFound.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr view 99 --repo ${PROJECT} --output json`]: mrEntity({ iid: 99 }),
    [`mr merge 99 --repo ${PROJECT} --yes --auto-merge=false`]: () => ({
      status: 1, stdout: '', stderr: '404 Not Found',
    }),
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  let threw = null;
  try { await forge.prMerge({ id: `${PROJECT}!99` }); } catch (e) { threw = e; }
  if (threw instanceof PrNotFound) ok();
  else fail(`expected PrNotFound, got: ${threw?.message ?? 'no throw'}`);
}

// Merge rejected for other reasons (405: not mergeable) → MergeRejected.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr view 5 --repo ${PROJECT} --output json`]: mrEntity({ iid: 5 }),
    [`mr merge 5 --repo ${PROJECT} --yes --auto-merge=false`]: () => ({
      status: 1, stdout: '', stderr: '405 Method Not Allowed: Merge request is not yet ready to be merged',
    }),
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  let threw = null;
  try { await forge.prMerge({ id: '5' }); } catch (e) { threw = e; }
  if (threw instanceof MergeRejected && /not yet ready/i.test(threw.reason)) ok();
  else fail(`expected MergeRejected, got: ${threw?.message ?? 'no throw'}`);
}

// `base` is the branch the caller was given leave to merge into. It is held
// against the view made just before the merge, so an MR retargeted since is
// refused with nothing sent (gh:328). A merged MR is success wherever it went.
for (const [what, view, expected] of [
  ['the same base', mergingView({ target_branch: 'integration/x' }), 'merged'],
  ['another base', mergingView({ target_branch: 'main' }), 'BASE_CHANGED'],
  ['another base, already merged', mrEntity({ target_branch: 'main', state: 'merged', merged_at: MERGED_AT }), 'merged'],
]) {
  const spawnFn = buildSpawn({
    [`mr view 42 --repo ${PROJECT} --output json`]: view,
    [`mr merge 42 --repo ${PROJECT} --yes --auto-merge=false --squash`]: '',
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  let got;
  let message = '';
  try { got = (await forge.prMerge({ id: `${PROJECT}!42`, strategy: 'squash', base: 'integration/x' })).merged && 'merged'; } catch (e) { got = e.code; message = e.message; }
  const sent = spawnFn.calls.some((c) => c.args[1] === 'merge');
  if (got === expected && sent === (what === 'the same base')) ok();
  else fail(`prMerge with ${what}: ${got}, merge sent: ${sent} ${message}`);
  if (expected === 'merged' || (message.includes('integration/x') && message.includes('main'))) ok();
  else fail(`the refusal should name both bases: ${message}`);
}

console.log('# prMerge: a merge glab did not answer is settled by viewing the MR again (gh:310)');

const VIEW_KEY = `mr view 42 --repo ${PROJECT} --output json`;
const MERGE_KEY = `mr merge 42 --repo ${PROJECT} --yes --auto-merge=false --squash --remove-source-branch`;
const MR_URL_42 = `${MR_URL}/42`;
// What `glab mr merge` prints when GitLab's gateway fails — and what it
// prints for the resend its client makes by itself after a 5xx, which
// GitLab refuses because it merged the MR behind the 502. (`glab api` prints
// `glab: 502 Bad Gateway (HTTP 502)`, the shape the checks tests use.)
const MERGE_URL = 'https://gitlab.com/api/v4/projects/1/merge_requests/42/merge';
const VIEW_URL = 'https://gitlab.com/api/v4/projects/1/merge_requests/42';
const BAD_GATEWAY = `PUT ${MERGE_URL}: 502 {message: 502 Bad Gateway}`;
const RESEND_REFUSED = `PUT ${MERGE_URL}: 405 {message: 405 Method Not Allowed}`;
const VIEW_DOWN = `GET ${VIEW_URL}: 502 {message: 502 Bad Gateway}`;
const argvOf = (spawnFn) => spawnFn.calls.map((c) => c.args.join(' '));

// Runs one scenario: `views` scripts what `glab mr view` answered, `merge`
// is what `glab mr merge` answered. Returns what the adapter did — out or
// err, the sleeps it asked for and every argv it ran — after asserting, in
// every scenario, that the merge command was run at most once: a second
// merge is what re-runs used to send behind a 5xx. (What glab itself does
// inside that one command is glab's.)
async function attempt(views, merge) {
  const sleeps = [];
  const spawnFn = buildSpawn({ [VIEW_KEY]: answering(...views), [MERGE_KEY]: merge });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, {
    spawnFn,
    sleepFn: async (ms) => { sleeps.push(ms); },
  });
  let out = null;
  let err = null;
  try { out = await forge.prMerge({ id: `${PROJECT}!42`, strategy: 'squash', deleteBranch: true }); } catch (e) { err = e; }
  const merges = spawnFn.calls.filter((c) => c.args[1] === 'merge').length;
  check(merges <= 1, `the merge command ran ${merges} times — it is never run twice`);
  return { out, err, sleeps, argv: argvOf(spawnFn) };
}
const viewsOf = ({ argv }) => argv.filter((a) => a === VIEW_KEY).length;
const NEVER_SENT = refusing('a merge was sent that the scenario did not script');

{
  // GitLab's server merges the MR and then its gateway answers 502. The
  // view reads REST, so it says MERGED at once — and nothing else is sent:
  // --remove-source-branch was the server's to carry out.
  const run = await attempt([OPENED, MERGED], refusing(BAD_GATEWAY));
  check(run.out?.merged === true && run.out.url === MR_URL_42 && run.err === null,
    `a 502 behind which the MR merged is a merge: ${JSON.stringify(run.out)} ${run.err?.message ?? ''}`);
  check(JSON.stringify(run.argv) === JSON.stringify([VIEW_KEY, MERGE_KEY, VIEW_KEY]),
    `view, merge, view — and no deletion of the adapter's own: ${JSON.stringify(run.argv)}`);
  check(run.sleeps.length === 0, `the first re-read is at once: ${JSON.stringify(run.sleeps)}`);
}

{
  // A merge can land a few seconds after a 5xx, so "still open" is viewed
  // again: at once, then after 2 s and 4 s.
  const run = await attempt([OPENED, OPENED, OPENED, MERGED], refusing(BAD_GATEWAY));
  check(run.out?.merged === true && run.err === null, `a late merge is still a merge: ${JSON.stringify(run.out)} ${run.err?.message ?? ''}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000, 4000]), `the re-reads step up the backoff: ${JSON.stringify(run.sleeps)}`);
  check(viewsOf(run) === 4, `viewed once before and three times after: ${JSON.stringify(run.argv)}`);
}

{
  // A 502, and the MR never merges: a rejection carrying glab's own text.
  const run = await attempt([OPENED], refusing(BAD_GATEWAY));
  check(run.err instanceof MergeRejected && run.err.code === 'MERGE_REJECTED' && run.err.reason === BAD_GATEWAY,
    `an MR that stays open is MergeRejected with the 502 text: ${run.err?.message ?? 'no throw'}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000, 4000, 8000, 16000]) && viewsOf(run) === 6,
    `every backoff step was viewed through: ${JSON.stringify(run.sleeps)}`);
}

{
  // A 502, and every view fails too: nobody knows whether it merged, and
  // the error says so — with the 502 that started it.
  const run = await attempt([OPENED, refusing('HTTP 503: Service Unavailable')], refusing(BAD_GATEWAY));
  check(run.err instanceof MergeUnconfirmed && run.err.code === 'MERGE_UNCONFIRMED' && run.err.id === `${PROJECT}!42`
      && run.err.reason === BAD_GATEWAY,
    `an unviewable MR after a 502 is MergeUnconfirmed: ${run.err?.message ?? 'no throw'}`);
  check(/nobody knows whether it merged/.test(run.err?.message ?? '') && /Re-running is safe/.test(run.err?.message ?? ''),
    `and its message says what is unknown and that a re-run is safe: ${run.err?.message}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000, 4000, 8000, 16000]) && viewsOf(run) === 6,
    `it viewed through the backoff: ${JSON.stringify(run.sleeps)} ${JSON.stringify(run.argv)}`);
}

{
  // The forge answers "still open" once, then goes silent past the
  // backoff: a half-minute-old view is no verdict, so the outcome is unknown.
  const run = await attempt([OPENED, OPENED, refusing(VIEW_DOWN)], refusing(BAD_GATEWAY));
  check(run.err instanceof MergeUnconfirmed && !(run.err instanceof MergeRejected),
    `an outage after one good view is MergeUnconfirmed: ${run.err?.message ?? 'no throw'}`);
}

{
  // A network failure is no answer either, in any of the shapes glab has.
  for (const stderr of [
    'giving up after 2 attempt(s): Put "https://gitlab.com/api/v4/projects/group%2Fsub%2Fproj/merge_requests/42/merge": dial tcp 1.2.3.4:443: connect: connection refused',
    'Put "https://gitlab.com/api/v4/projects/group%2Fsub%2Fproj/merge_requests/42/merge": EOF',
    'time="2026-09-06T07:19:52Z" level=fatal msg="PUT https://gitlab.com/api/v4/projects/1/merge_requests/42/merge: 504 Gateway Time-out"',
  ]) {
    const run = await attempt([OPENED, MERGED], refusing(stderr));
    check(run.out?.merged === true && run.err === null && run.sleeps.length === 0,
      `a merge glab could not get an answer for is re-read — ${stderr.slice(0, 40)}…: ${run.err?.message ?? ''}`);
  }
}

{
  // A 5xx whose body happens to say "404" or "not found" is still no
  // answer: the unavailable check comes before the not-found one.
  const run = await attempt([OPENED, MERGED], refusing(`PUT ${MERGE_URL}: 502 {message: upstream returned 404 Not Found}`));
  check(run.out?.merged === true && run.err === null, `a 5xx is never read as a missing MR: ${run.err?.message ?? ''}`);
}

{
  // The MR is viewed before anything is sent. One already merged — by an
  // earlier run whose merge call got a 502 — is done: one view, no merge.
  const run = await attempt([MERGED], NEVER_SENT);
  check(run.out?.merged === true && run.out.url === MR_URL_42 && run.err === null,
    `an already-merged MR is a merge: ${JSON.stringify(run.out)} ${run.err?.message ?? ''}`);
  check(JSON.stringify(run.argv) === JSON.stringify([VIEW_KEY]), `one view, and no merge: ${JSON.stringify(run.argv)}`);
}

{
  // The view before the merge is unavailable throughout: nothing is sent,
  // and the error says so.
  const run = await attempt([refusing(VIEW_DOWN)], NEVER_SENT);
  check(run.err instanceof ForgeUnavailable && run.err.code === 'FORGE_UNAVAILABLE' && /no merge was sent/.test(run.err.message),
    `an unviewable MR sends no merge: ${run.err?.message ?? 'no throw'}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000, 4000, 8000, 16000]) && viewsOf(run) === 5,
    `the view was retried through the backoff: ${JSON.stringify(run.sleeps)}`);
}

{
  // The view before the merge fails once and then answers: the merge goes
  // ahead.
  const run = await attempt([refusing(VIEW_DOWN), OPENED, MERGED], EXIT_0);
  check(run.out?.merged === true && run.err === null, `a view that recovers lets the merge through: ${run.err?.message ?? ''}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000]) && JSON.stringify(run.argv) === JSON.stringify([VIEW_KEY, VIEW_KEY, MERGE_KEY, VIEW_KEY]),
    `one wait, then view, merge, view: ${JSON.stringify(run.sleeps)} ${JSON.stringify(run.argv)}`);
}

{
  // A 4xx is the forge answering, and its answer is final — but only once
  // the MR has been viewed, because glab's final stderr is not always the
  // story of the merge. Viewed not merged, the original error stands, with
  // nothing slept on.
  const gone = await attempt([OPENED, OPENED], refusing('404 Not Found'));
  check(gone.err instanceof PrNotFound && gone.sleeps.length === 0 && JSON.stringify(gone.argv) === JSON.stringify([VIEW_KEY, MERGE_KEY, VIEW_KEY]),
    `a 404 is PrNotFound, after one view: ${gone.err?.message ?? 'no throw'} ${JSON.stringify(gone.argv)}`);
  const notReady = await attempt([OPENED, OPENED], refusing('405 Method Not Allowed: Merge request is not yet ready to be merged'));
  check(notReady.err instanceof MergeRejected && /not yet ready/i.test(notReady.err.reason) && !(notReady.err instanceof MergeUnconfirmed)
      && notReady.sleeps.length === 0 && JSON.stringify(notReady.argv) === JSON.stringify([VIEW_KEY, MERGE_KEY, VIEW_KEY]),
    `a 405 is MergeRejected, after the same one view and no sleep: ${notReady.err?.message ?? 'no throw'} ${JSON.stringify(notReady.argv)}`);
}

{
  // glab's client resends the merge by itself after a 5xx. GitLab merged the
  // MR behind the 502, so the resend is refused, and glab's final stderr is
  // the resend's — a 405 that says nothing about the merge. Not
  // "unavailable", so there is no waiting; but the one view settles it.
  const run = await attempt([OPENED, MERGED], refusing(RESEND_REFUSED));
  check(run.out?.merged === true && run.out.url === MR_URL_42 && run.err === null,
    `an MR merged behind a resend glab reports as refused is a merge: ${JSON.stringify(run.out)} ${run.err?.message ?? ''}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([]) && JSON.stringify(run.argv) === JSON.stringify([VIEW_KEY, MERGE_KEY, VIEW_KEY]),
    `view, merge, view — once, at once: ${JSON.stringify(run.sleeps)} ${JSON.stringify(run.argv)}`);
}

{
  // The same 405 over an MR that is not merged: a rejection carrying glab's
  // own text, after that one view.
  const run = await attempt([OPENED], refusing(RESEND_REFUSED));
  check(run.err instanceof MergeRejected && !(run.err instanceof MergeUnconfirmed) && run.err.reason === RESEND_REFUSED,
    `an MR not merged behind a refused resend is MergeRejected with the 405 text: ${run.err?.message ?? 'no throw'}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([]) && JSON.stringify(run.argv) === JSON.stringify([VIEW_KEY, MERGE_KEY, VIEW_KEY]),
    `viewed once after the refusal, and not slept on: ${JSON.stringify(run.sleeps)} ${JSON.stringify(run.argv)}`);
}

{
  // A plain refusal whose view cannot be had: the call's "no" was not the
  // last word after all, so nothing is known — unconfirmed, not rejected.
  const run = await attempt([OPENED, refusing(VIEW_DOWN)], refusing(RESEND_REFUSED));
  check(run.err instanceof MergeUnconfirmed && !(run.err instanceof MergeRejected) && run.err.reason === RESEND_REFUSED,
    `an unviewable MR behind a refused call is MergeUnconfirmed: ${run.err?.message ?? 'no throw'}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000, 4000, 8000, 16000]),
    `viewed through the backoff: ${JSON.stringify(run.sleeps)}`);
}

{
  // A plain refusal whose view fails in any other way: the forge did answer
  // the merge call, so its answer stands — the original error.
  for (const [what, failedView] of [
    ['an MR that is gone', refusing('404 Not Found')],
    ['a refused view', refusing('HTTP 403: forbidden')],
    ['a body that is not JSON', 'not json'],
  ]) {
    const run = await attempt([OPENED, failedView], refusing(RESEND_REFUSED));
    check(run.err instanceof MergeRejected && !(run.err instanceof MergeUnconfirmed) && run.err.reason === RESEND_REFUSED
        && run.sleeps.length === 0,
      `a view failing otherwise leaves the refusal as it was — ${what}: ${run.err?.message}`);
  }
}

{
  // Behind the 502, a view that fails in any way but the MR being gone — a
  // 403, a body that is not JSON — is no proof that the merge failed. The
  // merge is unconfirmed, and the reason carries what the view said.
  for (const [what, failedView, said] of [
    ['a 403', refusing('HTTP 403: forbidden'), 'forbidden'],
    ['a body that is not JSON', 'not json', 'not json'],
  ]) {
    const run = await attempt([OPENED, failedView], refusing(BAD_GATEWAY));
    check(run.err instanceof MergeUnconfirmed && !(run.err instanceof MergeRejected),
      `a view failing otherwise behind a 502 is MergeUnconfirmed — ${what}: ${run.err?.message ?? 'no throw'}`);
    check((run.err?.reason ?? '').includes(BAD_GATEWAY) && (run.err?.reason ?? '').includes(said) && run.sleeps.length === 0,
      `its reason carries the 502 and what the view said — ${what}: ${run.err?.reason}`);
  }
}

{
  // glab exits 0 and the confirming view fails with a 502: the merge did
  // happen, and one more view — 2 s later — shows it. A 5xx there used to
  // turn a real merge into a failure.
  const run = await attempt([OPENED, refusing(VIEW_DOWN), MERGED], EXIT_0);
  check(run.out?.merged === true && run.err === null, `a view that recovers confirms the merge: ${JSON.stringify(run.out)} ${run.err?.message ?? ''}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000]) && JSON.stringify(run.argv) === JSON.stringify([VIEW_KEY, MERGE_KEY, VIEW_KEY, VIEW_KEY]),
    `the failed view is tried again after 2 s: ${JSON.stringify(run.sleeps)} ${JSON.stringify(run.argv)}`);
}

{
  // glab exits 0 and the confirming view never answers: the merge is not
  // confirmed, and it is no rejection either.
  const run = await attempt([OPENED, refusing(VIEW_DOWN)], EXIT_0);
  check(run.err instanceof MergeUnconfirmed && !(run.err instanceof MergeRejected) && /exited 0/.test(run.err.message),
    `a merge glab reported but that cannot be confirmed is MergeUnconfirmed: ${run.err?.message ?? 'no throw'}`);
  check(JSON.stringify(run.sleeps) === JSON.stringify([2000, 4000, 8000, 16000]) && viewsOf(run) === 6,
    `it viewed through the backoff: ${JSON.stringify(run.sleeps)} ${JSON.stringify(run.argv)}`);
}

{
  // glab exits 0 and the confirming view fails in any way but the MR being
  // gone: just as unknown, and just as little a rejection.
  for (const [what, failedView, said] of [
    ['a 403', refusing('HTTP 403: forbidden'), 'forbidden'],
    ['a body that is not JSON', 'not json', 'not json'],
  ]) {
    const run = await attempt([OPENED, failedView], EXIT_0);
    check(run.err instanceof MergeUnconfirmed && !(run.err instanceof MergeRejected),
      `a confirming view failing otherwise is MergeUnconfirmed — ${what}: ${run.err?.message ?? 'no throw'}`);
    check(/exited 0/.test(run.err?.message ?? '') && (run.err?.reason ?? '').includes(said) && run.sleeps.length === 0,
      `its reason carries what the view said — ${what}: ${run.err?.reason}`);
  }
}

{
  // glab exits 0 and the view answers "still open": the merge was queued,
  // not applied. That is an answer, and it is final at once.
  const run = await attempt([OPENED], EXIT_0);
  check(run.err instanceof MergeRejected && /queued, not applied/.test(run.err.reason),
    `a queued merge is MergeRejected: ${run.err?.message ?? 'no throw'}`);
  check(run.sleeps.length === 0 && JSON.stringify(run.argv) === JSON.stringify([VIEW_KEY, MERGE_KEY, VIEW_KEY]),
    `with no sleep and no further view: ${JSON.stringify(run.sleeps)} ${JSON.stringify(run.argv)}`);
}

{
  // A re-read that answers in any other way is that answer, at once: an MR
  // gone after the 502 is PrNotFound, with nothing slept on.
  const run = await attempt([OPENED, refusing('404 Not Found')], refusing(BAD_GATEWAY));
  check(run.err instanceof PrNotFound && run.sleeps.length === 0 && JSON.stringify(run.argv) === JSON.stringify([VIEW_KEY, MERGE_KEY, VIEW_KEY]),
    `an MR gone on the re-read is PrNotFound: ${run.err?.message ?? 'no throw'} ${JSON.stringify(run.argv)}`);
}

console.log('# prView');

// Returns normalized fields (upper-cased state, head SHA) plus a _raw
// escape hatch.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr view 42 --repo ${PROJECT} --output json`]: mrEntity({ sha: HEAD_SHA, created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-02T00:00:00Z' }),
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  const view = await forge.prView({ id: `${PROJECT}!42` });
  if (view.number === 42 && view.state === 'OPEN' && view.mergeStateStatus === 'not_approved'
      && view.headRefName === 'feature/x' && view.baseRefName === 'main'
      && view._raw.source_branch === 'feature/x') ok();
  else fail(`prView wrong: ${JSON.stringify(view)}`);
  if (view.headSha === HEAD_SHA) ok();
  else fail(`prView headSha wrong: ${view.headSha}`);
  if (view.mergeable === 'MERGEABLE') ok();
  else fail(`prView mergeable wrong: ${view.mergeable}`);
  if (view.createdAt === '2026-09-01T00:00:00Z') ok();
  else fail(`prView createdAt wrong: ${view.createdAt}`);
  if (view.updatedAt === '2026-09-02T00:00:00Z') ok();
  else fail(`prView updatedAt wrong: ${view.updatedAt}`);
}

// Conflicts and draft surface through the same fields; a view without a
// sha yields headSha null (the merge then runs without --sha).
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr view 8 --repo ${PROJECT} --output json`]: mrEntity({
      iid: 8, has_conflicts: true, draft: true, state: 'merged', merged_at: '2026-09-06T07:19:52Z',
    }),
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  const view = await forge.prView({ id: '!8' });
  if (view.mergeable === 'CONFLICTING' && view.isDraft === true && view.state === 'MERGED'
      && view.mergedAt === '2026-09-06T07:19:52Z') ok();
  else fail(`prView conflict/draft wrong: ${JSON.stringify(view)}`);
  if (view.headSha === null) ok();
  else fail(`prView headSha should be null without a sha: ${view.headSha}`);
}

// not-found surfaces as PrNotFound.
{
  const spawnFn = buildSpawn({
    'remote get-url origin': GL_ORIGIN,
    [`mr view 999 --repo ${PROJECT} --output json`]: () => ({ status: 1, stdout: '', stderr: '404 Not Found' }),
  });
  const forge = createForge({ type: 'gitlab' }, { spawnFn });
  let threw = null;
  try { await forge.prView({ id: '999' }); } catch (e) { threw = e; }
  if (threw instanceof PrNotFound) ok();
  else fail(`prView not-found wrong: ${threw?.message ?? 'no throw'}`);
}

// A forge that cannot answer — a 5xx, a network failure — leaves the MR's
// state unknown, which is ForgeUnavailable (gh:310): not a plain error, and
// never a missing MR, even when the failure text has a 404 in it.
for (const stderr of [
  'glab: 502 Bad Gateway (HTTP 502)',
  'time="2026-09-06T07:19:52Z" level=fatal msg="Get https://gitlab.com/api/v4/projects/group%2Fsub%2Fproj/merge_requests/42: dial tcp: lookup gitlab.com: no such host"',
  'HTTP 502: {message: 404 Not Found}',
]) {
  const spawnFn = buildSpawn({
    [`mr view 42 --repo ${PROJECT} --output json`]: refusing(stderr),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  let threw = null;
  try { await forge.prView({ id: `${PROJECT}!42` }); } catch (e) { threw = e; }
  if (threw instanceof ForgeUnavailable && threw.code === 'FORGE_UNAVAILABLE' && /glab mr view failed: /.test(threw.message)
      && threw.message.includes(stderr.trim())) ok();
  else fail(`an unanswered prView is ForgeUnavailable, got: ${threw?.message ?? 'no throw'}`);
}

// A 4xx is an answer, and stays a plain error carrying glab's text.
{
  const spawnFn = buildSpawn({
    [`mr view 42 --repo ${PROJECT} --output json`]: refusing('HTTP 403: forbidden'),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  let threw = null;
  try { await forge.prView({ id: `${PROJECT}!42` }); } catch (e) { threw = e; }
  if (threw && !(threw instanceof ForgeError) && /forbidden/.test(threw.message)) ok();
  else fail(`a 4xx on prView stays a plain error, got: ${threw?.message ?? 'no throw'}`);
}

console.log('# prList');

// Default state 'merged' maps to --merged; ids come from references.full.
{
  const listJson = JSON.stringify([
    { iid: 78, title: 'fix: three context bugs', web_url: 'https://x/-/merge_requests/78',
      source_branch: 'chore/framework-modernization', target_branch: 'main',
      merged_at: '2026-09-06T07:19:52Z', state: 'merged', sha: 'a1b2c3', references: { full: `${PROJECT}!78` } },
    { iid: 77, title: 'release: v0.17.0-beta.0', web_url: 'https://x/-/merge_requests/77',
      source_branch: 'release/v0.17.0-beta.0', target_branch: 'main',
      merged_at: '2026-08-01T00:00:00Z', state: 'merged', references: {} },
  ]);
  const spawnFn = buildSpawn({
    [`mr list --repo ${PROJECT} --output json --per-page 100 --merged --target-branch main`]: listJson,
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const prs = await forge.prList({ base: 'main' });
  if (prs.length === 2) ok(); else fail(`prList returned ${prs.length}`);
  if (prs[0]?.id === `${PROJECT}!78`) ok(); else fail(`prList id wrong: ${prs[0]?.id}`);
  if (prs[1]?.id === `${PROJECT}!77`) ok(); else fail(`prList id falls back to repo!iid: ${prs[1]?.id}`);
  if (prs[0]?.headSha === 'a1b2c3') ok(); else fail(`prList headSha wrong: ${prs[0]?.headSha}`);
  if (prs[0]?.mergedAt === '2026-09-06T07:19:52Z' && prs[0]?.state === 'MERGED') ok();
  else fail(`prList mergedAt/state wrong: ${JSON.stringify(prs[0])}`);
}

// `head` filters by source branch; open is glab's default listing (no flag).
{
  const spawnFn = buildSpawn({
    [`mr list --repo ${PROJECT} --output json --per-page 100 --source-branch feature/x`]:
      JSON.stringify([{ iid: 9, title: 'feat: x', web_url: 'u', source_branch: 'feature/x',
        target_branch: 'main', merged_at: null, state: 'opened' }]),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const prs = await forge.prList({ state: 'open', head: 'feature/x' });
  if (prs.length === 1 && prs[0]?.id === `${PROJECT}!9` && prs[0]?.state === 'OPEN') ok();
  else fail(`prList head filter wrong: ${JSON.stringify(prs)}`);
  const list = spawnFn.calls[0].args;
  if (!list.includes('--merged') && !list.includes('--all')) ok();
  else fail(`open state should add no state flag: ${list.join(' ')}`);
}

// GitHub-style `merged:>{timestamp}` search translates to a merged-at
// cutoff. The bound is a full timestamp — the release skill passes the
// previous tag's %cI, and a bare date would sweep in same-day MRs.
{
  const spawnFn = buildSpawn({
    [`mr list --repo ${PROJECT} --output json --per-page 100 --merged --order merged_at --sort desc`]:
      JSON.stringify([
        { iid: 78, title: 'recent', web_url: 'u', source_branch: 'b', target_branch: 'main',
          merged_at: '2026-09-06T07:19:52Z', state: 'merged' },
        { iid: 77, title: 'old', web_url: 'u', source_branch: 'b', target_branch: 'main',
          merged_at: '2026-06-01T00:00:00Z', state: 'merged' },
      ]),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const prs = await forge.prList({ search: 'merged:>2026-07-01T00:00:00Z' });
  if (prs.length === 1 && prs[0]?.number === 78) ok();
  else fail(`merged:> filter wrong: ${JSON.stringify(prs.map((p) => p.number))}`);
  const list = spawnFn.calls[0].args;
  if (list.includes('--order') && list.includes('merged_at')) ok();
  else fail(`merged search should order by merged_at: ${list.join(' ')}`);
}

// An unparseable merged:> bound throws — silently dropping the cutoff would
// hand back every MR ever merged, and the release notes built from that
// list would quietly cover the project's whole history. Validated before
// glab even runs.
{
  const spawnFn = buildSpawn({});
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  let threw = null;
  try { await forge.prList({ search: 'merged:>whenever' }); } catch (e) { threw = e; }
  if (threw && /parseable timestamp/.test(threw.message)) ok();
  else fail(`unparseable merged:> wrong: ${threw?.message ?? 'no throw'}`);
  if (spawnFn.calls.length === 0) ok();
  else fail(`the bound should be validated before glab runs: ${JSON.stringify(spawnFn.calls.map((c) => c.args))}`);
}

// A full page whose every row survives the cutoff is flagged truncated —
// older in-window MRs may sit on a page never fetched. A row the cutoff
// dropped, or a partial page, proves the window's far edge was reached.
{
  const mr = (iid, mergedAt) => ({ iid, title: `mr ${iid}`, web_url: 'u', source_branch: 'b',
    target_branch: 'main', merged_at: mergedAt, state: 'merged' });
  const listKey = (limit) =>
    `mr list --repo ${PROJECT} --output json --per-page ${limit} --merged --order merged_at --sort desc`;

  const full = buildSpawn({ [listKey(2)]: JSON.stringify([
    mr(78, '2026-09-06T07:19:52Z'), mr(77, '2026-09-05T07:19:52Z')]) });
  const a = await createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn: full })
    .prList({ search: 'merged:>2026-09-01T00:00:00Z', limit: 2 });
  if (a.truncated === true && a.length === 2) ok();
  else fail(`full surviving page should be truncated: len=${a.length} truncated=${a.truncated}`);

  const dropped = buildSpawn({ [listKey(2)]: JSON.stringify([
    mr(78, '2026-09-06T07:19:52Z'), mr(77, '2026-06-01T00:00:00Z')]) });
  const b = await createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn: dropped })
    .prList({ search: 'merged:>2026-09-01T00:00:00Z', limit: 2 });
  if (b.truncated === undefined && b.length === 1) ok();
  else fail(`a dropped row proves completeness: len=${b.length} truncated=${b.truncated}`);

  const partial = buildSpawn({ [listKey(2)]: JSON.stringify([mr(78, '2026-09-06T07:19:52Z')]) });
  const c = await createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn: partial })
    .prList({ search: 'merged:>2026-09-01T00:00:00Z', limit: 2 });
  if (c.truncated === undefined && c.length === 1) ok();
  else fail(`a partial page is complete: len=${c.length} truncated=${c.truncated}`);
}

// GitLab serves at most 100 rows a page, whatever --per-page asks for, so a
// larger limit is read page by page — and a full last page still says that
// more may follow.
{
  const rows = (from, n) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ iid: from + i, title: 't', web_url: 'u',
    source_branch: `b${from + i}`, target_branch: 'main', merged_at: null, state: 'closed' })));
  const key = (page) => `mr list --repo ${PROJECT} --output json --per-page 100${page > 1 ? ` --page ${page}` : ''} --all`;

  const short = buildSpawn({ [key(1)]: rows(1, 100), [key(2)]: rows(101, 30) });
  const a = await createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn: short }).prList({ state: 'all', limit: 1000 });
  if (a.length === 130 && a.truncated === undefined && short.calls.length === 2) ok();
  else fail(`a partial second page ends the list: len=${a.length} truncated=${a.truncated} calls=${short.calls.length}`);

  const full = buildSpawn({ [key(1)]: rows(1, 100), [key(2)]: rows(101, 100) });
  const b = await createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn: full }).prList({ state: 'all', limit: 200 });
  if (b.length === 200 && b.truncated === true && full.calls.length === 2) ok();
  else fail(`a limit reached exactly is truncated: len=${b.length} truncated=${b.truncated} calls=${full.calls.length}`);
}

// Any other search passes to glab's own --search verbatim.
{
  const spawnFn = buildSpawn({
    [`mr list --repo ${PROJECT} --output json --per-page 100 --merged --search fix auth`]: '[]',
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const prs = await forge.prList({ search: 'fix auth' });
  if (Array.isArray(prs) && prs.length === 0) ok();
  else fail(`plain search wrong: ${JSON.stringify(prs)}`);
}

// An unknown state is an error, not a silent wrong listing.
{
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn: buildSpawn({}) });
  let threw = null;
  try { await forge.prList({ state: 'locked' }); } catch (e) { threw = e; }
  if (threw && /unknown state/.test(threw.message)) ok();
  else fail(`unknown state wrong: ${threw?.message ?? 'no throw'}`);
}

// Empty stdout is a legitimate answer (github.test.mjs tolerates the same).
{
  const spawnFn = buildSpawn({
    [`mr list --repo ${PROJECT} --output json --per-page 100 --merged`]: '',
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const prs = await forge.prList({});
  if (Array.isArray(prs) && prs.length === 0) ok();
  else fail(`prList on empty stdout should be [], got ${JSON.stringify(prs)}`);
}

console.log('# prChecks');

// prChecks reads the MR's head_pipeline through `glab api` — there is no
// `glab mr checks` (it prints help and exits 0, which would read as "no
// checks"), and commit statuses would mix external CI with pipeline jobs.
// Every test below therefore also asserts the glab surface used: api calls
// against the MR entity and, on failure, the pipeline's failed jobs.
const MR_API = `api projects/${encodeURIComponent(PROJECT)}/merge_requests/42 --hostname gitlab.com`;
const mrWithPipeline = (pipeline) => mrEntity(pipeline ? { head_pipeline: pipeline } : {});
const PIPE_URL = 'https://gitlab.com/group/sub/proj/-/pipelines/9';

// A successful head pipeline → success, url the pipeline's.
{
  const spawnFn = buildSpawn({
    [MR_API]: mrWithPipeline({ id: 9, status: 'success', web_url: PIPE_URL }),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const checks = await forge.prChecks({ id: `${PROJECT}!42` });
  if (checks.state === 'success' && checks.url === PIPE_URL && checks.failing.length === 0) ok();
  else fail(`prChecks success wrong: ${JSON.stringify(checks)}`);
  if (spawnFn.calls.length === 1 && spawnFn.calls[0].args[0] === 'api') ok();
  else fail(`prChecks must use glab api, got: ${JSON.stringify(spawnFn.calls.map((c) => c.args))}`);
}

// A failed pipeline → failure, with the failed jobs named from the
// pipeline jobs API filtered to scope[]=failed, a full page at a time.
{
  const jobsApi = `api projects/${encodeURIComponent(PROJECT)}/pipelines/9/jobs?scope[]=failed&per_page=100 --hostname gitlab.com`;
  const spawnFn = buildSpawn({
    [MR_API]: mrWithPipeline({ id: 9, status: 'failed', web_url: PIPE_URL }),
    [jobsApi]: JSON.stringify([
      { name: 'rspec', web_url: `${PIPE_URL}/rspec` },
      { name: 'audit', web_url: `${PIPE_URL}/audit` },
    ]),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const checks = await forge.prChecks({ id: `${PROJECT}!42` });
  if (checks.state === 'failure' && checks.url === PIPE_URL
      && checks.failing.length === 2 && checks.failing[0].name === 'rspec') ok();
  else fail(`prChecks failure wrong: ${JSON.stringify(checks)}`);
  if (spawnFn.calls.every((c) => c.args[0] === 'api') && spawnFn.calls.length === 2) ok();
  else fail(`prChecks failure surface wrong: ${JSON.stringify(spawnFn.calls.map((c) => c.args))}`);
}

// allow_failure jobs are allowed to fail — they did not break the
// pipeline, so they are not what the failure names.
{
  const jobsApi = `api projects/${encodeURIComponent(PROJECT)}/pipelines/9/jobs?scope[]=failed&per_page=100 --hostname gitlab.com`;
  const spawnFn = buildSpawn({
    [MR_API]: mrWithPipeline({ id: 9, status: 'failed', web_url: PIPE_URL }),
    [jobsApi]: JSON.stringify([
      { name: 'rspec', web_url: `${PIPE_URL}/rspec` },
      { name: 'audit', web_url: `${PIPE_URL}/audit`, allow_failure: true },
    ]),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const checks = await forge.prChecks({ id: `${PROJECT}!42` });
  if (checks.state === 'failure' && checks.failing.length === 1 && checks.failing[0].name === 'rspec') ok();
  else fail(`prChecks allow_failure wrong: ${JSON.stringify(checks)}`);
}

// canceled reads as failure too, on the same two-call path.
{
  const jobsApi = `api projects/${encodeURIComponent(PROJECT)}/pipelines/9/jobs?scope[]=failed&per_page=100 --hostname gitlab.com`;
  const spawnFn = buildSpawn({
    [MR_API]: mrWithPipeline({ id: 9, status: 'canceled', web_url: PIPE_URL }),
    [jobsApi]: '[]',
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const checks = await forge.prChecks({ id: `${PROJECT}!42` });
  if (checks.state === 'failure' && checks.failing.length === 0) ok();
  else fail(`prChecks canceled wrong: ${JSON.stringify(checks)}`);
}

// Every still-moving status is pending — running, and the queued forms.
for (const status of ['running', 'created', 'pending', 'preparing', 'waiting_for_resource', 'scheduled']) {
  const spawnFn = buildSpawn({
    [MR_API]: mrWithPipeline({ id: 9, status, web_url: PIPE_URL }),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const checks = await forge.prChecks({ id: `${PROJECT}!42` });
  if (checks.state === 'pending' && !checks.note) ok();
  else fail(`prChecks ${status} wrong: ${JSON.stringify(checks)}`);
}

// manual is pending with a note — approving the manual job resumes the
// pipeline, so it is not done, and the reader needs to know why it waits.
{
  const spawnFn = buildSpawn({
    [MR_API]: mrWithPipeline({ id: 9, status: 'manual', web_url: PIPE_URL }),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const checks = await forge.prChecks({ id: `${PROJECT}!42` });
  if (checks.state === 'pending' && /manual job/.test(checks.note ?? '')) ok();
  else fail(`prChecks manual wrong: ${JSON.stringify(checks)}`);
}

// skipped counts as success — an expected skip satisfies CI, like
// GitHub's skipping bucket.
{
  const spawnFn = buildSpawn({
    [MR_API]: mrWithPipeline({ id: 9, status: 'skipped', web_url: PIPE_URL }),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const checks = await forge.prChecks({ id: `${PROJECT}!42` });
  if (checks.state === 'success') ok();
  else fail(`prChecks skipped wrong: ${JSON.stringify(checks)}`);
}

// No head pipeline → 'none' (no CI on the MR), url the MR's own page.
{
  const spawnFn = buildSpawn({ [MR_API]: mrEntity() });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const checks = await forge.prChecks({ id: `${PROJECT}!42` });
  if (checks.state === 'none' && checks.url === `${MR_URL}/42`) ok();
  else fail(`prChecks none wrong: ${JSON.stringify(checks)}`);
}

// An api failure on the MR read surfaces its stderr; a 404 is PrNotFound.
{
  const spawnFn = buildSpawn({
    [MR_API]: () => ({ status: 1, stdout: '', stderr: '404 Not Found' }),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  let threw = null;
  try { await forge.prChecks({ id: `${PROJECT}!42` }); } catch (e) { threw = e; }
  if (threw instanceof PrNotFound) ok();
  else fail(`prChecks not-found wrong: ${threw?.message ?? 'no throw'}`);
}

// A forge that cannot answer — a 5xx, a network failure — leaves the MR's
// CI unknown, and that is ForgeUnavailable, from either call prChecks makes:
// the MR entity, or the failed-jobs list behind a failed pipeline. Never a
// plain error (gh:310), and never retried here — the caller decides whether
// to read again, so each call is made exactly once.
{
  // `glab api` words a 5xx this way; `glab mr merge` words it another, which
  // the merge tests above use.
  const spawnFn = buildSpawn({ [MR_API]: refusing('glab: 502 Bad Gateway (HTTP 502)') });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  let threw = null;
  try { await forge.prChecks({ id: `${PROJECT}!42` }); } catch (e) { threw = e; }
  if (threw instanceof ForgeUnavailable && threw.code === 'FORGE_UNAVAILABLE' && /glab api .*merge_requests\/42 failed: glab: 502 Bad Gateway \(HTTP 502\)/.test(threw.message)) ok();
  else fail(`an unanswered MR read in prChecks is ForgeUnavailable, got: ${threw?.message ?? 'no throw'}`);
  if (spawnFn.calls.length === 1) ok();
  else fail(`prChecks retried the MR read on its own: ${spawnFn.calls.length} calls`);
}
{
  const jobsApi = `api projects/${encodeURIComponent(PROJECT)}/pipelines/9/jobs?scope[]=failed&per_page=100 --hostname gitlab.com`;
  const spawnFn = buildSpawn({
    [MR_API]: mrWithPipeline({ id: 9, status: 'failed', web_url: PIPE_URL }),
    [jobsApi]: refusing('HTTP 503: Service Unavailable'),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  let threw = null;
  try { await forge.prChecks({ id: `${PROJECT}!42` }); } catch (e) { threw = e; }
  if (threw instanceof ForgeUnavailable && threw.code === 'FORGE_UNAVAILABLE' && /pipelines\/9\/jobs/.test(threw.message) && /503/.test(threw.message)) ok();
  else fail(`an unanswered failed-jobs read in prChecks is ForgeUnavailable, got: ${threw?.message ?? 'no throw'}`);
  if (spawnFn.calls.length === 2) ok();
  else fail(`prChecks retried the failed-jobs read on its own: ${spawnFn.calls.length} calls`);
}

// A 4xx on either call is an answer: a plain error carrying glab's text,
// neither retried nor unavailable.
{
  const spawnFn = buildSpawn({ [MR_API]: refusing('HTTP 403: forbidden') });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  let threw = null;
  try { await forge.prChecks({ id: `${PROJECT}!42` }); } catch (e) { threw = e; }
  if (threw && !(threw instanceof ForgeError) && /forbidden/.test(threw.message)) ok();
  else fail(`a 4xx on the MR read stays a plain error, got: ${threw?.message ?? 'no throw'}`);

  const jobsApi = `api projects/${encodeURIComponent(PROJECT)}/pipelines/9/jobs?scope[]=failed&per_page=100 --hostname gitlab.com`;
  const jobsSpawn = buildSpawn({
    [MR_API]: mrWithPipeline({ id: 9, status: 'failed', web_url: PIPE_URL }),
    [jobsApi]: refusing('HTTP 404 Not Found'),
  });
  const jobsForge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn: jobsSpawn });
  threw = null;
  try { await jobsForge.prChecks({ id: `${PROJECT}!42` }); } catch (e) { threw = e; }
  if (threw && !(threw instanceof ForgeError) && /404 Not Found/.test(threw.message)) ok();
  else fail(`a 4xx on the failed-jobs read stays a plain error, got: ${threw?.message ?? 'no throw'}`);
}

console.log('# releaseView');

// Normalizes the GitLab release entity.
{
  const spawnFn = buildSpawn({
    [`release view v1.2.3 --repo ${PROJECT} --output json`]: JSON.stringify({
      tag_name: 'v1.2.3', name: 'Release 1.2.3', description: 'notes',
      released_at: '2026-05-01T00:00:00Z', created_at: '2026-05-01T00:00:00Z',
    }),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const rel = await forge.releaseView({ tag: 'v1.2.3' });
  if (rel.tag === 'v1.2.3' && rel.name === 'Release 1.2.3' && rel.publishedAt === '2026-05-01T00:00:00Z'
      && rel.url === `https://gitlab.com/${PROJECT}/-/releases/v1.2.3`) ok();
  else fail(`releaseView wrong: ${JSON.stringify(rel)}`);
}

// not-found surfaces as ReleaseNotFound.
{
  const spawnFn = buildSpawn({
    [`release view v9.9.9 --repo ${PROJECT} --output json`]: () => ({
      status: 1, stdout: '', stderr: '404 Not Found release not found',
    }),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  let threw = null;
  try { await forge.releaseView({ tag: 'v9.9.9' }); } catch (e) { threw = e; }
  if (threw instanceof ReleaseNotFound) ok();
  else fail(`releaseView not-found wrong: ${threw?.message ?? 'no throw'}`);
}

console.log('# releaseCreate');

// GitLab cannot generate notes — generateNotes: true is a typed NOT_SUPPORTED.
{
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn: buildSpawn({}) });
  let threw = null;
  try { await forge.releaseCreate({ tag: 'v1.0.0' }); } catch (e) { threw = e; }
  if (threw instanceof ForgeError && threw.code === 'NOT_SUPPORTED' && /generateNotes/.test(threw.message)) ok();
  else fail(`generateNotes wrong: ${threw?.message ?? 'no throw'}`);
}

// generateNotes: false builds the argv and returns the release URL.
{
  const spawnFn = buildSpawn({
    [`release create v1.2.3 --repo ${PROJECT} --ref abc123 --name Release 1.2.3 --notes the notes`]: '',
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const rel = await forge.releaseCreate({
    tag: 'v1.2.3', target: 'abc123', title: 'Release 1.2.3', generateNotes: false, notes: 'the notes',
  });
  if (rel.tag === 'v1.2.3' && rel.url === `https://gitlab.com/${PROJECT}/-/releases/v1.2.3`) ok();
  else fail(`releaseCreate wrong: ${JSON.stringify(rel)}`);
}

// Without target/title/notes the argv is minimal: repo + tag only.
{
  const spawnFn = buildSpawn({
    [`release create v0.1.0 --repo ${PROJECT}`]: '',
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const rel = await forge.releaseCreate({ tag: 'v0.1.0', generateNotes: false });
  if (rel.url === `https://gitlab.com/${PROJECT}/-/releases/v0.1.0`) ok();
  else fail(`releaseCreate minimal wrong: ${JSON.stringify(rel)}`);
  const call = spawnFn.calls.find(c => c.args.includes('create'));
  if (call.args.includes('--ref') || call.args.includes('--name') || call.args.includes('--notes')) {
    fail(`releaseCreate passed unset flags: ${call.args.join(' ')}`);
  } else ok();
}

console.log('# workflowRunFind');

// Pipelines are the workflow-run equivalent; statuses map to gh's vocabulary.
{
  const spawnFn = buildSpawn({
    [`ci list --repo ${PROJECT} --output json --per-page 1 --ref v1.2.3`]: JSON.stringify([{
      id: 12345, status: 'running', web_url: `https://gitlab.com/${PROJECT}/-/pipelines/12345`,
      ref: 'v1.2.3', created_at: '2026-05-01T00:00:00Z',
    }]),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const run = await forge.workflowRunFind({ workflow: 'publish.yml', branch: 'v1.2.3' });
  if (run.runId === '12345' && run.status === 'in_progress' && run.conclusion === null
      && run.branch === 'v1.2.3') ok();
  else fail(`workflowRunFind wrong: ${JSON.stringify(run)}`);
}

// Terminal pipeline statuses split into status + conclusion.
for (const [gl, status, conclusion] of [
  ['success', 'completed', 'success'],
  ['failed', 'completed', 'failure'],
  ['canceled', 'completed', 'cancelled'],
  ['manual', 'completed', 'action_required'],
  ['pending', 'queued', null],
]) {
  const spawnFn = buildSpawn({
    [`ci list --repo ${PROJECT} --output json --per-page 1 --ref main`]:
      JSON.stringify([{ id: 1, status: gl, web_url: 'u', ref: 'main', created_at: 'd' }]),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const run = await forge.workflowRunFind({ workflow: 'ci.yml', branch: 'main' });
  if (run.status === status && run.conclusion === conclusion) ok();
  else fail(`pipeline mapping ${gl} wrong: ${JSON.stringify(run)}`);
}

// No pipelines for the ref → null.
{
  const spawnFn = buildSpawn({
    [`ci list --repo ${PROJECT} --output json --per-page 1 --ref v0.0.0`]: '[]',
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const run = await forge.workflowRunFind({ workflow: 'publish.yml', branch: 'v0.0.0' });
  if (run === null) ok();
  else fail(`workflowRunFind no-results wrong: ${JSON.stringify(run)}`);
}

console.log('# workflowRunWatch');

// The pipeline poll always names the host (--hostname) — even gitlab.com.
const pipelineApi = (id) => `api projects/${encodeURIComponent(PROJECT)}/pipelines/${id} --hostname gitlab.com`;

// Success after one running poll: exit 0. pollMs is shrunk so the test
// never actually waits.
{
  let polls = 0;
  const spawnFn = buildSpawn({
    [pipelineApi(999)]: () => {
      polls += 1;
      return { status: 0, stdout: JSON.stringify({ id: 999, status: polls === 1 ? 'running' : 'success', web_url: 'u' }), stderr: '' };
    },
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn, pollMs: 1 });
  const res = await forge.workflowRunWatch({ runId: '999', exitStatus: true });
  if (res.exitCode === 0 && polls === 2) ok();
  else fail(`workflowRunWatch success wrong: ${JSON.stringify(res)} polls=${polls}`);
}

// A failed pipeline with exitStatus → exitCode 1 plus the failure URL.
{
  const spawnFn = buildSpawn({
    [pipelineApi(999)]: JSON.stringify({ id: 999, status: 'failed', web_url: 'https://x/-/pipelines/999' }),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn, pollMs: 1 });
  const res = await forge.workflowRunWatch({ runId: '999', exitStatus: true });
  if (res.exitCode === 1 && /pipelines\/999/.test(res.stderr)) ok();
  else fail(`workflowRunWatch failure wrong: ${JSON.stringify(res)}`);
}

// Without exitStatus a failed run still reports 0 (gh watch's default).
{
  const spawnFn = buildSpawn({
    [pipelineApi(999)]: JSON.stringify({ id: 999, status: 'failed', web_url: 'u' }),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn, pollMs: 1 });
  const res = await forge.workflowRunWatch({ runId: '999' });
  if (res.exitCode === 0) ok();
  else fail(`workflowRunWatch no-exitStatus wrong: ${JSON.stringify(res)}`);
}

// `manual` is not terminal for a watch — approving the manual job resumes
// the pipeline, so polling continues past it.
{
  let polls = 0;
  const spawnFn = buildSpawn({
    [pipelineApi(11)]: () => {
      polls += 1;
      return { status: 0, stdout: JSON.stringify({ id: 11, status: polls === 1 ? 'manual' : 'success', web_url: 'u' }), stderr: '' };
    },
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn, pollMs: 1 });
  const res = await forge.workflowRunWatch({ runId: '11', exitStatus: true });
  if (res.exitCode === 0 && polls === 2) ok();
  else fail(`workflowRunWatch manual-through wrong: ${JSON.stringify(res)} polls=${polls}`);
}

// A pipeline stuck on manual until the bound: the timeout names what it
// waited on.
{
  const spawnFn = buildSpawn({
    [pipelineApi(12)]: JSON.stringify({ id: 12, status: 'manual', web_url: 'u' }),
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn, pollMs: 1, maxPolls: 2 });
  let threw = null;
  try { await forge.workflowRunWatch({ runId: '12' }); } catch (e) { threw = e; }
  if (threw && /manual job/.test(threw.message)) ok();
  else fail(`workflowRunWatch manual timeout wrong: ${threw?.message ?? 'no throw'}`);
}

console.log('# repo resolution and self-managed hosts');

// Explicit config.repo wins over the git remote; no git call happens.
{
  const spawnFn = buildSpawn({});
  const forge = createForge({ type: 'gitlab', repo: 'explicit/sub/repo' }, { spawnFn });
  if (forge.identity === 'gitlab:explicit/sub/repo' && spawnFn.calls.length === 0) ok();
  else fail(`explicit repo failed: identity=${forge.identity} calls=${spawnFn.calls.length}`);
}

// 'auto' parses nested groups from any URL shape.
for (const [url, expected] of [
  ['git@gitlab.com:group/sub/proj.git\n', PROJECT],
  ['https://gitlab.com/group/sub/proj.git\n', PROJECT],
  ['ssh://git@gitlab.com/group/sub/proj.git\n', PROJECT],
  ['https://gitlab.com/group/proj\n', 'group/proj'],
]) {
  const spawnFn = buildSpawn({ 'remote get-url origin': url });
  const forge = createForge({ type: 'gitlab', repo: 'auto' }, { spawnFn });
  if (forge.identity === `gitlab:${expected}`) ok();
  else fail(`auto-resolve ${url.trim()} wrong: identity=${forge.identity}`);
}

// A self-managed host: GITLAB_HOST is set for -R commands, --hostname for
// glab api, and URLs build against the host.
{
  const host = 'gitlab.example.com';
  const spawnFn = buildSpawn({
    'remote get-url origin': `git@${host}:acme/team/app.git\n`,
    [`mr list --repo acme/team/app --output json --per-page 100 --merged`]: '[]',
    [`api projects/${encodeURIComponent('acme/team/app')}/pipelines/7 --hostname ${host}`]:
      JSON.stringify({ id: 7, status: 'success', web_url: 'u' }),
  });
  const forge = createForge({ type: 'gitlab', host, repo: 'auto' }, { spawnFn, pollMs: 1 });
  if (forge.identity === 'gitlab:acme/team/app') ok();
  else fail(`self-managed identity wrong: ${forge.identity}`);
  await forge.prList({});
  const list = spawnFn.calls.find(c => c.args.includes('list'));
  if (list?.env?.GITLAB_HOST === host) ok();
  else fail(`GITLAB_HOST not set for -R command: ${JSON.stringify(list?.env)}`);
  const res = await forge.workflowRunWatch({ runId: '7', exitStatus: true });
  if (res.exitCode === 0) ok();
  else fail(`self-managed watch wrong: ${JSON.stringify(res)}`);
  const api = spawnFn.calls.find(c => c.args[0] === 'api');
  if (api?.args.includes('--hostname') && api?.args[api?.args.indexOf('--hostname') + 1] === host) ok();
  else fail(`--hostname not passed to glab api: ${api?.args.join(' ')}`);
}

// A self-managed origin on a non-default port: the port stays in the
// host, so config.host carries it too (and GITLAB_HOST names it).
{
  const host = 'gitlab.example.com:8443';
  const spawnFn = buildSpawn({
    'remote get-url origin': `https://${host}/acme/team/app.git\n`,
    [`mr list --repo acme/team/app --output json --per-page 100 --merged`]: '[]',
  });
  const forge = createForge({ type: 'gitlab', host, repo: 'auto' }, { spawnFn });
  if (forge.identity === 'gitlab:acme/team/app') ok();
  else fail(`port host identity wrong: ${forge.identity}`);
  await forge.prList({});
  const list = spawnFn.calls.find((c) => c.args.includes('list'));
  if (list?.env?.GITLAB_HOST === host) ok();
  else fail(`port not kept in GITLAB_HOST: ${JSON.stringify(list?.env?.GITLAB_HOST)}`);
}

// An exported GITLAB_HOST for some other instance never leaks into a
// gitlab.com run — the adapter always names its own host.
{
  const spawnFn = buildSpawn({
    [`mr list --repo ${PROJECT} --output json --per-page 100 --merged`]: '[]',
  });
  const forge = createForge({ type: 'gitlab', repo: PROJECT }, { spawnFn });
  const prev = process.env.GITLAB_HOST;
  process.env.GITLAB_HOST = 'elsewhere.example.com';
  try {
    await forge.prList({});
    const list = spawnFn.calls.find((c) => c.args.includes('list'));
    if (list?.env?.GITLAB_HOST === 'gitlab.com') ok();
    else fail(`foreign GITLAB_HOST leaked: ${JSON.stringify(list?.env?.GITLAB_HOST)}`);
  } finally {
    if (prev === undefined) delete process.env.GITLAB_HOST;
    else process.env.GITLAB_HOST = prev;
  }
}

// An origin that is not a GitLab host is a construction error, not a
// silent github.com fallback.
{
  const spawnFn = buildSpawn({ 'remote get-url origin': 'git@github.com:foo/bar.git\n' });
  let threw = null;
  try { createForge({ type: 'gitlab' }, { spawnFn }); } catch (e) { threw = e; }
  if (threw && /Cannot parse GitLab remote/.test(threw.message)) ok();
  else fail(`non-gitlab origin wrong: ${threw?.message ?? 'no throw'}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
