#!/usr/bin/env node
// Tests for writeIdentity (gh:254, gh:281): forge and tracker operations
// under a configured token — the writes a list names, or "all" of them —
// failing closed. An injected spawnFn stands in for the token command, gh
// and glab — no subprocess runs.
// Run: node template/_claude/skills/ulysses/scripts/write-identity.test.mjs
import {
  parseWriteIdentity, applyWriteIdentity, mintToken, preflightWriteIdentity, workspaceRootFrom, IdentityError,
} from './write-identity.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createForge } from './forges/interface.mjs';
import { createTracker } from './trackers/interface.mjs';

let failed = 0, passed = 0;
function assert(cond, msg) { if (cond) passed++; else { failed++; console.error(`  FAIL: ${msg}`); } }
async function rejects(fn, check, msg) {
  try { await fn(); failed++; console.error(`  FAIL: ${msg} (did not throw)`); }
  catch (e) { assert(check(e), `${msg} (got ${e.name}: ${e.message})`); }
}
function throws(fn, check, msg) {
  try { fn(); failed++; console.error(`  FAIL: ${msg} (did not throw)`); }
  catch (e) { assert(check(e), `${msg} (got ${e.name}: ${e.message})`); }
}

const TOKEN_CMD = ['mint-token'];
// A fake spawnFn. The token command prints a numbered token (or whatever
// `token` returns); gh/glab calls answer from `responses` by argv prefix.
function fakeSpawn({ token = (n) => ({ status: 0, stdout: `tok-${n}\n`, stderr: '' }), responses = {} } = {}) {
  let minted = 0;
  const calls = [];
  const fn = (cmd, args, opts = {}) => {
    calls.push({ cmd, args: [...args], env: opts.env, cwd: opts.cwd });
    if (cmd === 'mint-token') { minted += 1; return token(minted); }
    const key = Object.keys(responses).find((k) => `${cmd} ${args.join(' ')}`.startsWith(k));
    return key ? { status: 0, stdout: responses[key], stderr: '' } : { status: 0, stdout: '', stderr: '' };
  };
  fn.calls = calls;
  fn.minted = () => minted;
  return fn;
}
const writes = (spawn, cmd) => spawn.calls.filter((c) => c.cmd === cmd);
// No minted token (tok-N) in a call's environment.
const noToken = (c) => !Object.values(c.env ?? {}).some((v) => String(v).startsWith('tok-'));

console.log('# parseWriteIdentity');
{
  assert(parseWriteIdentity(undefined, 'forge') === null, 'absent block is null — no change');
  const f = parseWriteIdentity({ tokenCommand: TOKEN_CMD }, 'forge');
  assert(JSON.stringify(f.operations) === '["prCreate"]', 'forge default operations are prCreate');
  const t = parseWriteIdentity({ tokenCommand: TOKEN_CMD }, 'tracker');
  assert(JSON.stringify(t.operations) === '["createIssue","comment","closeIssue"]', 'tracker defaults author content');
  throws(() => parseWriteIdentity({ tokenCommand: 'node x.mjs' }, 'forge'),
    (e) => e instanceof IdentityError && /array of strings/.test(e.message), 'a string tokenCommand is refused (no shell)');
  throws(() => parseWriteIdentity({ tokenCommand: TOKEN_CMD, operations: ['prCreat'] }, 'forge'),
    (e) => e instanceof IdentityError && /unknown operation\(s\) prCreat/.test(e.message), 'a misspelled operation is refused');
  throws(() => parseWriteIdentity({ tokenCommand: TOKEN_CMD, operations: ['claim'] }, 'tracker'),
    (e) => e instanceof IdentityError && /claim/.test(e.message), 'claim is never allowed in a list');
  throws(() => parseWriteIdentity({ tokenCommand: TOKEN_CMD, operations: [] }, 'forge'),
    (e) => e instanceof IdentityError, 'an empty operations list is refused');
  const all = parseWriteIdentity({ tokenCommand: TOKEN_CMD, operations: 'all' }, 'forge');
  assert(JSON.stringify(all.operations) === '"all"' && JSON.stringify(all.tokenCommand) === '["mint-token"]',
    'operations "all" parses to the string itself beside a copy of tokenCommand');
  throws(() => parseWriteIdentity({ tokenCommand: TOKEN_CMD, operations: 'writes' }, 'forge'),
    (e) => e instanceof IdentityError && /workspace\.forge\.writeIdentity\.operations/.test(e.message)
      && /array of operation names/.test(e.message) && /"all"/.test(e.message),
    'any other string is refused, naming the field and the two shapes it takes');
  throws(() => parseWriteIdentity({ tokenCommand: TOKEN_CMD, operations: ['all'] }, 'forge'),
    (e) => e instanceof IdentityError && /unknown operation\(s\) all/.test(e.message),
    'only the exact string is the whole surface: "all" inside a list is an unknown name');
  throws(() => parseWriteIdentity({ tokenCommand: TOKEN_CMD, operations: ['comment', 'claim'] }, 'tracker'),
    (e) => e instanceof IdentityError && /cannot include claim/.test(e.message), 'an explicit list holding claim is still refused');
}

console.log('# mintToken fails closed without leaking the token');
{
  const ok = fakeSpawn();
  assert(mintToken(TOKEN_CMD, { spawnFn: ok, cwd: '/ws' }) === 'tok-1', 'stdout is trimmed into the token');
  assert(ok.calls[0].cwd === '/ws', 'the command runs from the given directory');
  throws(() => mintToken(TOKEN_CMD, { spawnFn: fakeSpawn({ token: () => ({ status: 2, stdout: 'secret-xyz', stderr: 'key missing' }) }) }),
    (e) => e.code === 'IDENTITY_FAILED' && /exit 2/.test(e.message) && /key missing/.test(e.message) && !e.message.includes('secret-xyz'),
    'a failing command names its exit and stderr, never its stdout');
  throws(() => mintToken(TOKEN_CMD, { spawnFn: fakeSpawn({ token: () => ({ status: 0, stdout: '  \n', stderr: '' }) }) }),
    (e) => e.code === 'IDENTITY_FAILED' && /no token/.test(e.message), 'empty output is a failure');
  throws(() => mintToken(TOKEN_CMD, { spawnFn: fakeSpawn({ token: () => ({ error: new Error('ENOENT'), status: null }) }) }),
    (e) => e.code === 'IDENTITY_FAILED' && /could not start/.test(e.message), 'a command that cannot start is a failure');
  const timedOut = Object.assign(new Error('spawnSync mint-token ETIMEDOUT'), { code: 'ETIMEDOUT' });
  throws(() => mintToken(TOKEN_CMD, { spawnFn: fakeSpawn({ token: () => ({ error: timedOut, status: null }) }) }),
    (e) => e.code === 'IDENTITY_FAILED' && /did not finish within 30s/.test(e.message), 'a hung command times out as a failure');
  throws(() => mintToken(TOKEN_CMD, { spawnFn: fakeSpawn({ token: () => ({ status: 0, stdout: 'warning: cache stale\ntok-x\n', stderr: '' }) }) }),
    (e) => e.code === 'IDENTITY_FAILED' && /more than one line/.test(e.message) && !e.message.includes('tok-x'),
    'a token with a warning line above it is refused, without echoing it');
  throws(() => mintToken(['mint-token', '--client-secret', 's3cr3t'], { spawnFn: fakeSpawn({ token: () => ({ status: 1, stdout: '', stderr: '' }) }) }),
    (e) => e.code === 'IDENTITY_FAILED' && e.message.includes("'mint-token'") && !e.message.includes('s3cr3t'),
    'errors name the command, never its arguments');
  const spy = fakeSpawn();
  mintToken(TOKEN_CMD, { spawnFn: spy });
  assert(spy.calls[0].cwd === workspaceRootFrom(), 'with no cwd given, the command runs from the workspace root');
}

console.log('# workspaceRootFrom and preflightWriteIdentity');
{
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'write-identity-')));
  try {
    writeFileSync(join(root, 'workspace.json'), '{}\n');
    mkdirSync(join(root, 'repos', 'app'), { recursive: true });
    assert(workspaceRootFrom(join(root, 'repos', 'app')) === root, 'the nearest workspace.json above names the root');
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  const identity = parseWriteIdentity({ tokenCommand: TOKEN_CMD }, 'forge');
  const quiet = fakeSpawn();
  preflightWriteIdentity(identity, ['prMerge'], { spawnFn: quiet });
  preflightWriteIdentity(null, ['prCreate'], { spawnFn: quiet });
  assert(quiet.minted() === 0, 'a preflight for operations the identity does not cover mints nothing');
  preflightWriteIdentity(identity, ['prCreate'], { spawnFn: quiet });
  assert(quiet.minted() === 1, 'a covered operation mints once');
  preflightWriteIdentity(parseWriteIdentity({ tokenCommand: TOKEN_CMD, operations: 'all' }, 'forge'), [], { spawnFn: quiet });
  assert(quiet.minted() === 2, 'under "all" the preflight mints whatever ops holds, an empty list included');
}

console.log('# GitHub forge: listed operations carry the token, others do not');
{
  const spawn = fakeSpawn({ responses: {
    'gh pr create': 'https://github.com/foo/bar/pull/7\n',
    'gh pr view': JSON.stringify({ number: 7, url: 'u', state: 'OPEN' }),
  } });
  const forge = createForge({ type: 'github', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD } },
    { spawnFn: spawn, cwd: '/ws' });
  const pr = await forge.prCreate({ title: 't', head: 'h', base: 'main' });
  assert(pr.number === 7, 'prCreate still returns the PR');
  const create = writes(spawn, 'gh').find((c) => c.args[1] === 'create');
  assert(create.env?.GH_TOKEN === 'tok-1' && create.env?.GH_ENTERPRISE_TOKEN === 'tok-1', 'gh pr create runs with GH_TOKEN and GH_ENTERPRISE_TOKEN');
  await forge.prView({ id: 'foo/bar#7' });
  const view = writes(spawn, 'gh').find((c) => c.args[1] === 'view');
  assert(noToken(view), 'an unlisted read runs as the logged-in account');
  await forge.prCreate({ title: 't2', head: 'h2', base: 'main' });
  assert(spawn.minted() === 2, 'a fresh token is minted per operation');
  assert(!spawn.calls.some((c) => c.args.some((a) => String(a).startsWith('tok-'))), 'the token never appears in argv');
  assert(typeof forge.identity === 'string' && forge.identity === 'github:foo/bar', 'the adapter\'s own identity getter survives the wrap');
}

console.log('# a failing token command stops the write before gh runs');
{
  const spawn = fakeSpawn({ token: () => ({ status: 1, stdout: '', stderr: 'AWS session expired' }) });
  const forge = createForge({ type: 'github', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD } }, { spawnFn: spawn });
  await rejects(() => forge.prCreate({ title: 't', head: 'h', base: 'main' }),
    (e) => e.code === 'IDENTITY_FAILED' && /AWS session expired/.test(e.message), 'prCreate fails closed with the command\'s error');
  assert(writes(spawn, 'gh').length === 0, 'no gh call ran — nothing fell back to the logged-in account');
}

console.log('# GitHub forge under operations "all": every method runs as the identity, one token per adapter');
{
  const spawn = fakeSpawn({ responses: {
    'gh pr view': JSON.stringify({ number: 7, url: 'u', state: 'OPEN' }),
    'gh pr create': 'https://github.com/foo/bar/pull/7\n',
  } });
  const config = { type: 'github', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD, operations: 'all' } };
  const forge = createForge(config, { spawnFn: spawn, cwd: '/ws' });
  assert(spawn.minted() === 0, 'nothing is minted until the first call');
  await forge.prView({ id: 'foo/bar#7' });
  const view = writes(spawn, 'gh').find((c) => c.args[1] === 'view');
  assert(view.env?.GH_TOKEN === 'tok-1' && view.env?.GH_ENTERPRISE_TOKEN === 'tok-1', 'a read runs with the token');
  await forge.prCreate({ title: 't', head: 'h', base: 'main' });
  const create = writes(spawn, 'gh').find((c) => c.args[1] === 'create');
  assert(create.env?.GH_TOKEN === 'tok-1', 'the next call on the adapter reuses that token');
  assert(spawn.minted() === 1, 'two calls on one adapter mint once');
  assert(!spawn.calls.some((c) => c.args.some((a) => String(a).startsWith('tok-'))), 'the token never appears in argv');
  assert(typeof forge.identity === 'string' && forge.identity === 'github:foo/bar', 'the adapter\'s own identity getter survives the wrap');
  const second = createForge(config, { spawnFn: spawn, cwd: '/ws' });
  await second.prView({ id: 'foo/bar#7' });
  assert(spawn.minted() === 2 && writes(spawn, 'gh').at(-1).env?.GH_TOKEN === 'tok-2', 'a second adapter mints a token of its own');
}

console.log('# under operations "all" a failed mint caches nothing: the next call mints again');
{
  let broken = true;
  const spawn = fakeSpawn({
    responses: { 'gh pr view': JSON.stringify({ number: 7, url: 'u', state: 'OPEN' }) },
    token: (n) => (broken
      ? { status: 1, stdout: '', stderr: 'AWS session expired' }
      : { status: 0, stdout: `tok-${n}\n`, stderr: '' }),
  });
  const forge = createForge({ type: 'github', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD, operations: 'all' } },
    { spawnFn: spawn });
  await rejects(() => forge.prView({ id: 'foo/bar#7' }),
    (e) => e.code === 'IDENTITY_FAILED' && /AWS session expired/.test(e.message), 'the call fails with the mint\'s error');
  assert(writes(spawn, 'gh').length === 0, 'gh never ran — nothing fell back to the logged-in account');
  broken = false;
  await forge.prView({ id: 'foo/bar#7' });
  await forge.prView({ id: 'foo/bar#7' });
  const views = writes(spawn, 'gh');
  assert(views.length === 2 && views.every((c) => c.env?.GH_TOKEN === 'tok-2'), 'the next call mints again, and the one after it reuses that token');
  assert(spawn.minted() === 2, 'the failed mint left nothing to reuse');
}

console.log('# an explicit list still mints a token per call');
{
  const spawn = fakeSpawn({ responses: {
    'gh pr create': 'https://github.com/foo/bar/pull/7\n',
    'gh pr merge': '',
  } });
  const forge = createForge({ type: 'github', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD, operations: ['prCreate', 'prMerge'] } },
    { spawnFn: spawn });
  await forge.prCreate({ title: 't', head: 'h', base: 'main' });
  await forge.prMerge({ id: 'foo/bar#7', strategy: 'squash' });
  const create = writes(spawn, 'gh').find((c) => c.args[1] === 'create');
  const merge = writes(spawn, 'gh').find((c) => c.args[1] === 'merge');
  assert(spawn.minted() === 2 && create.env?.GH_TOKEN === 'tok-1' && merge.env?.GH_TOKEN === 'tok-2', 'each listed call mints a token of its own');
}

console.log('# malformed writeIdentity stops the adapter outright');
throws(() => createForge({ type: 'github', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD, operations: ['prMerj'] } }, { spawnFn: fakeSpawn() }),
  (e) => e.code === 'IDENTITY_FAILED', 'a typo in operations is not silently ignored');

console.log('# GitLab forge: GITLAB_TOKEN joins the adapter\'s own GITLAB_HOST');
{
  const spawn = fakeSpawn({ responses: { 'glab mr create': 'https://gitlab.example.com/grp/app/-/merge_requests/3\n' } });
  const forge = createForge({ type: 'gitlab', host: 'gitlab.example.com', repo: 'grp/app', writeIdentity: { tokenCommand: TOKEN_CMD } },
    { spawnFn: spawn });
  await forge.prCreate({ title: 't', head: 'h', base: 'main' });
  const create = writes(spawn, 'glab').find((c) => c.args[0] === 'mr');
  assert(create.env?.GITLAB_TOKEN === 'tok-1', 'glab mr create runs with GITLAB_TOKEN');
  assert(create.env?.GITLAB_HOST === 'gitlab.example.com', 'the adapter\'s GITLAB_HOST is kept');
}

console.log('# GitHub tracker: closeIssue comments and closes under the identity; an unlisted claim stays the person');
{
  const spawn = fakeSpawn();
  const tracker = createTracker({ type: 'github-issues', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD } },
    { spawnFn: spawn });
  await tracker.closeIssue('gh:5', { comment: 'Merged' });
  const gh = writes(spawn, 'gh');
  assert(gh.length === 2 && gh.every((c) => c.env?.GH_TOKEN === 'tok-1'), 'the close comment and the close both carry the token');
  await tracker.claim('gh:5').catch(() => {});
  const claim = writes(spawn, 'gh').slice(2);
  assert(claim.length > 0 && claim.every(noToken), 'claim runs as the logged-in account');
}

console.log('# GitHub tracker under operations "all": claim assigns the issue to the identity');
{
  const issue = JSON.stringify({ number: 5, title: 't', state: 'open', assignees: [], labels: [], url: 'u' });
  const spawn = fakeSpawn({ responses: { 'gh api user': 'bot-login\n', 'gh issue view': issue } });
  const tracker = createTracker({ type: 'github-issues', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD, operations: 'all' } },
    { spawnFn: spawn });
  await tracker.claim('gh:5');
  const edit = writes(spawn, 'gh').find((c) => c.args[1] === 'edit');
  assert(edit?.args.includes('bot-login'), 'claim resolves the login as the identity and assigns the issue to it');
  await tracker.closeIssue('gh:5', { comment: 'Merged' });
  const gh = writes(spawn, 'gh');
  assert(gh.length > 0 && gh.every((c) => c.env?.GH_TOKEN === 'tok-1'), 'every call, claim and close alike, carries the one token');
  assert(spawn.minted() === 1, 'one token serves the whole adapter');
}

console.log('# under operations "all" a synchronous method stays the original\'s: no Promise, no token');
{
  // task-pr.mjs uses a formatter's result on the spot, in a PR body's
  // closing line (`Closes ${tracker.issueRef(..)}`), so under "all" it must
  // still answer with a string — and it has no use for a token.
  const spawn = fakeSpawn();
  const makeAdapter = (spawnFn) => ({
    async getIssue(id) { spawnFn('gh', ['issue', 'view', id]); return { id, title: 't' }; },
    issueRef(id) { return `#${id.split(':')[1]}`; },
    get identity() { return 'fake-issues:foo/bar'; },
  });
  const original = makeAdapter(spawn);
  const tracker = applyWriteIdentity(original, makeAdapter, { tokenCommand: TOKEN_CMD, operations: 'all' }, { spawnFn: spawn });
  const ref = tracker.issueRef('gh:5');
  assert(ref === '#5', 'a synchronous method still returns its string');
  assert(typeof ref?.then !== 'function', 'synchronously, not in a Promise');
  assert(tracker.issueRef === original.issueRef, 'it is the original adapter\'s own method, not a wrapper');
  assert(spawn.minted() === 0, 'a method that never reaches a CLI mints no token');
  await tracker.getIssue('gh:5');
  const view = writes(spawn, 'gh')[0];
  assert(view.env?.GH_TOKEN === 'tok-1' && spawn.minted() === 1, 'an async method beside it still runs under the identity');

  // The real adapters: their formatters answer with strings, and every
  // other method is an async function — which is what tells the two apart.
  const all = { tokenCommand: TOKEN_CMD, operations: 'all' };
  const github = createTracker({ type: 'github-issues', repo: 'foo/bar', writeIdentity: all }, { spawnFn: spawn });
  const gitlab = createTracker({ type: 'gitlab-issues', host: 'gitlab.example.com', repo: 'grp/app', writeIdentity: all },
    { spawnFn: spawn });
  assert(github.issueRef('gh:5', { fromRepo: 'other/repo' }) === 'foo/bar#5', 'a GitHub tracker\'s issueRef still answers with its reference');
  assert(gitlab.issueRef('gl:3', { fromRepo: 'other/repo' }) === 'grp/app#3'
    && gitlab.issueUrl('gl:3') === 'https://gitlab.example.com/grp/app/-/issues/3',
    'a GitLab tracker\'s issueRef and issueUrl still answer with their strings');
  assert(spawn.minted() === 1, 'no formatter minted a token');
  const adapters = [
    createForge({ type: 'github', repo: 'foo/bar', writeIdentity: all }, { spawnFn: spawn }),
    createForge({ type: 'gitlab', host: 'gitlab.example.com', repo: 'grp/app', writeIdentity: all }, { spawnFn: spawn }),
    github, gitlab,
  ];
  for (const adapter of adapters) {
    const sync = Object.getOwnPropertyNames(adapter)
      .filter((op) => typeof adapter[op] === 'function' && adapter[op].constructor.name !== 'AsyncFunction');
    assert(sync.every((op) => ['issueRef', 'issueUrl'].includes(op)),
      `only the formatters are synchronous on ${adapter.identity}: ${JSON.stringify(sync)}`);
  }
}

console.log('# the minted token replaces a token already in the environment');
{
  const saved = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'person-token';
  try {
    const spawn = fakeSpawn({ responses: { 'gh pr create': 'https://github.com/foo/bar/pull/8\n' } });
    const forge = createForge({ type: 'github', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD } }, { spawnFn: spawn });
    await forge.prCreate({ title: 't', head: 'h', base: 'main' });
    assert(writes(spawn, 'gh')[0].env.GH_TOKEN === 'tok-1', 'the person\'s own GH_TOKEN is overridden, not kept');
  } finally {
    if (saved === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = saved;
  }
}

console.log('# a listed prMerge runs under the identity, an unlisted prCreate does not');
{
  const spawn = fakeSpawn({ responses: {
    'gh pr create': 'https://github.com/foo/bar/pull/4\n',
    'gh pr merge': '',
    'gh pr view': JSON.stringify({ number: 4, url: 'u', state: 'MERGED' }),
  } });
  const forge = createForge({ type: 'github', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD, operations: ['prMerge'] } },
    { spawnFn: spawn });
  await forge.prCreate({ title: 't', head: 'h', base: 'main' });
  await forge.prMerge({ id: 'foo/bar#4', strategy: 'squash' }).catch(() => {});
  const gh = writes(spawn, 'gh');
  assert(noToken(gh.find((c) => c.args[1] === 'create')), 'prCreate, unlisted here, runs as the person');
  const merge = gh.find((c) => c.args[1] === 'merge');
  assert(merge && merge.env?.GH_TOKEN?.startsWith('tok-'), 'prMerge carries the token');
}

console.log('# GitLab tracker: comment carries GITLAB_TOKEN');
{
  const spawn = fakeSpawn();
  const tracker = createTracker({ type: 'gitlab-issues', repo: 'grp/app', writeIdentity: { tokenCommand: TOKEN_CMD } },
    { spawnFn: spawn });
  await tracker.comment('gl:3', 'hello').catch(() => {});
  const glab = writes(spawn, 'glab');
  assert(glab.length > 0 && glab.every((c) => c.env?.GITLAB_TOKEN?.startsWith('tok-')), 'every glab call of the comment carries the token');
}

console.log('# no writeIdentity: nothing changes');
{
  const spawn = fakeSpawn({ responses: { 'gh pr create': 'https://github.com/foo/bar/pull/9\n' } });
  const forge = createForge({ type: 'github', repo: 'foo/bar' }, { spawnFn: spawn });
  await forge.prCreate({ title: 't', head: 'h', base: 'main' });
  assert(spawn.minted() === 0 && !writes(spawn, 'gh')[0].env, 'no token command runs and gh inherits the environment');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
