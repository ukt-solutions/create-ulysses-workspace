#!/usr/bin/env node
// Tests for writeIdentity (gh:254, gh:281): forge and tracker operations
// under a configured token — the writes a list names, or "all" of them —
// failing closed; and for `account` (gh:278), the shorthand that names one
// of the operator's own gh accounts and stands for such a block. An injected
// spawnFn stands in for the token command, gh and glab, so no subprocess
// runs — except in the last case, where a real gh, when one is installed,
// is asked through a fixture config for the account the shorthand names.
// Run: node template/_claude/skills/ulysses/scripts/write-identity.test.mjs
import {
  parseWriteIdentity, identityFor, applyWriteIdentity, SYNC_FORMATTERS, mintToken, preflightWriteIdentity, workspaceRootFrom, IdentityError,
} from './write-identity.mjs';
import { spawnSync } from 'node:child_process';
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

console.log('# identityFor: account is shorthand for a writeIdentity that covers everything');
{
  const ACCOUNT_BLOCK = { tokenCommand: ['gh', 'auth', 'token', '--user', 'octo-work'], operations: 'all' };
  const shape = ({ tokenCommand, operations }) => JSON.stringify({ tokenCommand, operations });
  assert(identityFor({}, 'forge') === null && identityFor(undefined, 'tracker') === null,
    'no account and no writeIdentity is null — the adapter runs as the logged-in account');
  const fromAccount = identityFor({ account: 'octo-work' }, 'forge');
  assert(shape(fromAccount) === JSON.stringify(ACCOUNT_BLOCK),
    'an account is the gh command for its stored token, covering every operation');
  assert(shape(fromAccount) === shape(parseWriteIdentity(ACCOUNT_BLOCK, 'forge')),
    'and nothing more as far as the adapter is told: the command and operations the block it stands for parses to');
  assert(shape(identityFor({ type: 'github-issues', account: 'octo-work' }, 'tracker')) === shape(fromAccount),
    'a tracker takes an account the same way');
  assert(shape(identityFor({ account: 'alice_acme' }, 'forge')) === shape(identityFor({ account: 'octo-work' }, 'forge')).replace('octo-work', 'alice_acme'),
    'the login of a managed user, underscore and all, is an account');
  assert(identityFor({ account: 'octo-work', writeIdentity: null }, 'forge')?.operations === 'all',
    'a null writeIdentity is no block, so the account alone stands');
  assert(identityFor({ writeIdentity: { tokenCommand: TOKEN_CMD } }, 'forge')?.operations?.length === 1,
    'a writeIdentity alone is still read as itself, list and all');
  throws(() => identityFor({ account: 'octo-work', writeIdentity: { tokenCommand: TOKEN_CMD } }, 'forge'),
    (e) => e instanceof IdentityError && /workspace\.forge\.account/.test(e.message) && /writeIdentity/.test(e.message),
    'an account beside a writeIdentity is refused: two answers to one question');
  throws(() => identityFor({ type: 'github-issues', account: 'octo-work', writeIdentity: { tokenCommand: TOKEN_CMD } }, 'tracker'),
    (e) => e instanceof IdentityError && /workspace\.tracker\.account/.test(e.message),
    'on a tracker alike, naming its own field');
  // Not a GitHub login: empty, whitespace, a leading or trailing hyphen (a
  // leading one could read as a flag), two in a row, an underscore first, a
  // space, and anything that is not a string at all. Nor a GitHub token,
  // which is what a login is most likely to be mistaken for.
  for (const bad of [
    '', '   ', '-x', 'x-', 'a--b', '_octo', 'octo cat', '/octo', 'a'.repeat(101), false, 42, true, ['octo-work'], { login: 'octo-work' },
    '0123456789abcdef0123456789abcdef01234567', 'ghp_'.padEnd(40, 'aB9'), 'github_pat_'.padEnd(93, 'aB9_'),
  ]) {
    throws(() => identityFor({ account: bad }, 'forge'),
      (e) => e instanceof IdentityError && e.code === 'IDENTITY_FAILED'
        && /^workspace\.forge\.account must be a GitHub login/.test(e.message)
        && /alice_acme/.test(e.message)
        && (typeof bad !== 'string' || bad.trim() === '' || !e.message.includes(bad.trim().slice(0, 12))),
      `account ${JSON.stringify(bad).slice(0, 24)} is refused as not a GitHub login, without being echoed`);
  }
  throws(() => identityFor({ type: 'gitlab', account: 'octo-work' }, 'forge'),
    (e) => e instanceof IdentityError && /workspace\.forge\.account/.test(e.message) && /GitHub-only/.test(e.message)
      && /writeIdentity/.test(e.message) && /tokenCommand/.test(e.message),
    'an account on a GitLab forge is refused, naming the way on GitLab');
  throws(() => identityFor({ type: 'gitlab-issues', account: 'octo-work' }, 'tracker'),
    (e) => e instanceof IdentityError && /workspace\.tracker\.account/.test(e.message) && /GitHub-only/.test(e.message),
    'and so is one on a GitLab tracker');
  throws(() => identityFor({ writeIdentity: { tokenCommand: TOKEN_CMD, operations: ['prMerj'] } }, 'forge'),
    (e) => e.code === 'IDENTITY_FAILED' && /unknown operation\(s\) prMerj/.test(e.message),
    'a writeIdentity is validated through identityFor as it was by itself');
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

console.log('# an identity names the setting it was read from, and every mint error begins with it');
{
  assert(identityFor({ account: 'octo-work' }, 'forge').label === 'workspace.forge.account', 'an account carries its own field');
  assert(identityFor({ type: 'github-issues', account: 'octo-work' }, 'tracker').label === 'workspace.tracker.account',
    'on its own block');
  assert(parseWriteIdentity({ tokenCommand: TOKEN_CMD }, 'forge').label === 'workspace.forge.writeIdentity',
    'and a writeIdentity carries its field');
  assert(parseWriteIdentity({ tokenCommand: TOKEN_CMD }, 'tracker').label === 'workspace.tracker.writeIdentity',
    'on its own block');
}

console.log('# mintToken names the setting a command comes from, and what an account needs from gh');
{
  const ACCOUNT_CMD = ['gh', 'auth', 'token', '--user', 'octo-work'];
  const NEEDS_GH = 'the gh CLI must be installed, be version 2.40 or later, and be logged in to octo-work';
  const SHIM_HINT = ' (it runs without a shell, so a .cmd or .bat shim on Windows needs its interpreter, e.g. ["node", "script.mjs"])';
  // A spawn that answers every command, whatever it is, with what `answer` returns.
  const answering = (answer) => () => answer;
  const cannotStart = (cmd) => ({ error: new Error(`spawnSync ${cmd} ENOENT`), status: null });
  const exits = (status, stderr) => ({ status, stdout: '', stderr });
  const hung = () => ({ error: Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null });
  const nothing = () => ({ status: 0, stdout: '  \n', stderr: '' });
  const at = (label, text) => `${label}: ${text}`;

  throws(() => mintToken(ACCOUNT_CMD, { spawnFn: answering(cannotStart('gh')), label: 'workspace.forge.account' }),
    (e) => e.message === at('workspace.forge.account', `token command 'gh' could not start: spawnSync gh ENOENT — ${NEEDS_GH}`),
    'an account command that cannot start names the setting and says what gh has to be — no Windows shim hint, which gh does not need');
  throws(() => mintToken(ACCOUNT_CMD, { spawnFn: answering(exits(1, 'not logged in to github.com as octo-work')), label: 'workspace.tracker.account' }),
    (e) => e.message === at('workspace.tracker.account', `token command 'gh' failed with exit 1: not logged in to github.com as octo-work — ${NEEDS_GH}`),
    'one that fails keeps gh\'s own message, after the setting and before the guidance');
  throws(() => mintToken(ACCOUNT_CMD, { spawnFn: answering(hung()), label: 'workspace.forge.account' }),
    (e) => e.message === at('workspace.forge.account', "token command 'gh' did not finish within 30s") && /did not finish within 30s/.test(e.message),
    'a hung account command keeps its wording, under the setting');
  throws(() => mintToken(ACCOUNT_CMD, { spawnFn: answering(nothing()), label: 'workspace.forge.account' }),
    (e) => e.message === at('workspace.forge.account', "token command 'gh' printed no token"),
    'and one that prints nothing is named the same way');

  throws(() => mintToken(['some-tool'], { spawnFn: answering(cannotStart('some-tool')), label: 'workspace.forge.writeIdentity' }),
    (e) => e.message === at('workspace.forge.writeIdentity', `token command 'some-tool' could not start: spawnSync some-tool ENOENT${SHIM_HINT}`),
    'a writeIdentity command that cannot start names the setting and keeps the shim hint, which a node tool may need');
  throws(() => mintToken(TOKEN_CMD, { spawnFn: answering(exits(2, 'key missing')), label: 'workspace.tracker.writeIdentity' }),
    (e) => e.message === at('workspace.tracker.writeIdentity', "token command 'mint-token' failed with exit 2: key missing"),
    'and one that fails carries no gh guidance');
  throws(() => mintToken(TOKEN_CMD, { spawnFn: answering(exits(2, 'key missing')) }),
    (e) => e.message === "token command 'mint-token' failed with exit 2: key missing",
    'with no label given there is no prefix');
  throws(() => mintToken(ACCOUNT_CMD, { spawnFn: answering(exits(2, 'key missing')), label: 'workspace.forge.writeIdentity' }),
    (e) => e.message === at('workspace.forge.writeIdentity', `token command 'gh' failed with exit 2: key missing — ${NEEDS_GH}`),
    'a writeIdentity written as the command an account stands for is the same command, and is told the same');

  // Never the token, the stdout or the arguments — under a label as without.
  throws(() => mintToken(ACCOUNT_CMD, { spawnFn: answering({ status: 1, stdout: 'secret-xyz', stderr: 'key missing' }), label: 'workspace.forge.account' }),
    (e) => e.message.startsWith('workspace.forge.account: ') && /key missing/.test(e.message) && !e.message.includes('secret-xyz'),
    'a failing account command names its setting and stderr, never its stdout');
  throws(() => mintToken(['gh', 'auth', 'token', '--user', 'octo-work', '--client-secret', 's3cr3t'],
    { spawnFn: answering(exits(1, 'refused')), label: 'workspace.forge.account' }),
    (e) => e.message === at('workspace.forge.account', "token command 'gh' failed with exit 1: refused"),
    'nor other arguments, which make it no account command and so earn no guidance');
}

console.log('# the label reaches a mint through every path that mints');
{
  // Every command is refused as gh refuses an account it is not logged in
  // as: the first mint of each path fails, before any CLI call is made.
  const spawn = () => () => ({ status: 1, stdout: '', stderr: 'not logged in to github.com as octo-work' });
  await rejects(() => createForge({ type: 'github', repo: 'foo/bar', account: 'octo-work' }, { spawnFn: spawn() }).prView({ id: 'foo/bar#7' }),
    (e) => /^workspace\.forge\.account: token command 'gh' failed with exit 1: not logged in to github\.com as octo-work — the gh CLI must be installed/.test(e.message),
    'an adapter under "all" with an account');
  await rejects(() => createTracker({ type: 'github-issues', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD } }, { spawnFn: spawn() }).comment('gh:5', 'x'),
    (e) => /^workspace\.tracker\.writeIdentity: token command 'mint-token' failed with exit 1/.test(e.message),
    'an adapter under a list, which mints per call');
  throws(() => preflightWriteIdentity(identityFor({ account: 'octo-work' }, 'forge'), ['prCreate'], { spawnFn: spawn() }),
    (e) => /^workspace\.forge\.account: token command 'gh' failed with exit 1/.test(e.message),
    'the preflight before a push or a merge');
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

// The PR as `gh api repos/foo/bar/pulls/N` prints it: unmerged, with its
// head branch on this repository. prMerge reads it before it sends a merge
// (gh:310), so a merge test answers that read too.
const pullUnmerged = (number, ref = 'h') => JSON.stringify({
  number, merged: false, head: { ref, repo: { full_name: 'foo/bar' } },
});

console.log('# an explicit list still mints a token per call');
{
  const spawn = fakeSpawn({ responses: {
    'gh pr create': 'https://github.com/foo/bar/pull/7\n',
    'gh api repos/foo/bar/pulls/7': pullUnmerged(7),
    'gh pr merge': '',
  } });
  const forge = createForge({ type: 'github', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD, operations: ['prCreate', 'prMerge'] } },
    { spawnFn: spawn });
  await forge.prCreate({ title: 't', head: 'h', base: 'main' });
  const merged = await forge.prMerge({ id: 'foo/bar#7', strategy: 'squash' });
  assert(merged.merged === true, 'the PR was read unmerged, and the merge went through');
  const gh = writes(spawn, 'gh');
  const create = gh.find((c) => c.args[1] === 'create');
  const merge = gh.find((c) => c.args[1] === 'merge');
  assert(spawn.minted() === 2 && create.env?.GH_TOKEN === 'tok-1' && merge.env?.GH_TOKEN === 'tok-2', 'each listed call mints a token of its own');
  // The read that prMerge makes before it sends the merge belongs to that
  // one listed call: it runs on the merge's own token — never as the person,
  // who may have no access — and mints nothing extra.
  const read = gh.find((c) => c.args[0] === 'api' && c.args[1] === 'repos/foo/bar/pulls/7');
  assert(read && read.env?.GH_TOKEN === 'tok-2' && gh.indexOf(read) < gh.indexOf(merge),
    'the read before the merge runs under the merge\'s token, and before it');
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

console.log('# under operations "all" a token that cannot name its user stops claim before it assigns');
{
  // claim and listAssignedToMe ask gh who the token belongs to. A GitHub App
  // installation token cannot read that endpoint, and then nothing may be
  // assigned or listed as the person instead.
  const calls = [];
  const spawn = (cmd, args, opts = {}) => {
    calls.push({ cmd, args: [...args], env: opts.env });
    if (cmd === 'mint-token') return { status: 0, stdout: 'tok-1\n', stderr: '' };
    if (args[0] === 'api' && args[1] === 'user') {
      return { status: 1, stdout: '', stderr: 'HTTP 403: Resource not accessible by integration (https://api.github.com/user)' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const tracker = createTracker({ type: 'github-issues', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD, operations: 'all' } },
    { spawnFn: spawn });
  await rejects(() => tracker.claim('gh:5'), (e) => /gh api user/.test(e.message), 'claim stops with the user lookup\'s error');
  await rejects(() => tracker.listAssignedToMe(), (e) => /gh api user/.test(e.message), 'and so does listAssignedToMe');
  assert(!calls.some((c) => c.args[1] === 'edit'), 'no issue was assigned, by anyone');
  const gh = calls.filter((c) => c.cmd === 'gh');
  assert(gh.length === 2 && gh.every((c) => c.env?.GH_TOKEN === 'tok-1'), 'each made its one gh call as the identity — neither fell back to the person');
}

console.log('# under operations "all" the formatters stay the original\'s: no Promise, no token, no CLI call');
{
  // SYNC_FORMATTERS are the adapter methods that only build a string from an
  // id, and the only ones "all" leaves unwrapped. task-pr.mjs uses one on
  // the spot, in a PR body's closing line (`Closes ${tracker.issueRef(..)}`),
  // so it must still answer with a string — and a formatter has no use for
  // a token.
  assert(JSON.stringify(SYNC_FORMATTERS) === '["issueRef","issueUrl"]', 'issueRef and issueUrl are the formatters, and nothing else is exempt');
  const spawn = fakeSpawn();
  const makeAdapter = (spawnFn) => ({
    async getIssue(id) { spawnFn('gh', ['issue', 'view', id]); return { id, title: 't' }; },
    issueRef(id) { return `#${id.split(':')[1]}`; },
    issueUrl(id) { return `https://gitlab.example.com/grp/app/-/issues/${id.split(':')[1]}`; },
    get identity() { return 'fake-issues:grp/app'; },
  });
  const original = makeAdapter(spawn);
  const all = { tokenCommand: TOKEN_CMD, operations: 'all' };
  const tracker = applyWriteIdentity(original, makeAdapter, all, { spawnFn: spawn });
  const ref = tracker.issueRef('gh:5');
  assert(ref === '#5' && tracker.issueUrl('gl:3') === 'https://gitlab.example.com/grp/app/-/issues/3',
    'issueRef and issueUrl still return their strings');
  assert(typeof ref?.then !== 'function', 'synchronously, not in a Promise');
  assert(tracker.issueRef === original.issueRef && tracker.issueUrl === original.issueUrl,
    'both are the original adapter\'s own methods, not wrappers');
  assert(spawn.minted() === 0, 'a method that never reaches a CLI mints no token');
  await tracker.getIssue('gh:5');
  const view = writes(spawn, 'gh')[0];
  assert(view.env?.GH_TOKEN === 'tok-1' && spawn.minted() === 1, 'an async method beside them still runs under the identity');

  // The exemption rests on what the real formatters are: methods of the
  // adapters that stay synchronous and never reach a CLI. Read through the
  // real adapters, so one that stopped being a formatter is caught here.
  const github = createTracker({ type: 'github-issues', repo: 'foo/bar', writeIdentity: all }, { spawnFn: spawn });
  const gitlab = createTracker({ type: 'gitlab-issues', host: 'gitlab.example.com', repo: 'grp/app', writeIdentity: all },
    { spawnFn: spawn });
  const adapters = [
    createForge({ type: 'github', repo: 'foo/bar', writeIdentity: all }, { spawnFn: spawn }),
    createForge({ type: 'gitlab', host: 'gitlab.example.com', repo: 'grp/app', writeIdentity: all }, { spawnFn: spawn }),
    github, gitlab,
  ];
  assert(SYNC_FORMATTERS.every((op) => adapters.some((a) => typeof a[op] === 'function')),
    'every name on the list is a method of some adapter');
  for (const [adapter, id] of [[github, 'gh:5'], [gitlab, 'gl:3']]) {
    for (const op of SYNC_FORMATTERS) {
      if (typeof adapter[op] !== 'function') continue;
      const callsBefore = spawn.calls.length;
      const value = adapter[op](id);
      assert(typeof value === 'string' && adapter[op].constructor.name !== 'AsyncFunction',
        `${op} on ${adapter.identity} is still synchronous and answers with a string: ${JSON.stringify(value)}`);
      assert(spawn.calls.length === callsBefore, `${op} on ${adapter.identity} reached no CLI`);
    }
  }
  assert(github.issueRef('gh:5', { fromRepo: 'other/repo' }) === 'foo/bar#5', 'a GitHub tracker\'s issueRef still answers with its reference');
  assert(gitlab.issueRef('gl:3', { fromRepo: 'other/repo' }) === 'grp/app#3'
    && gitlab.issueUrl('gl:3') === 'https://gitlab.example.com/grp/app/-/issues/3',
    'a GitLab tracker\'s issueRef and issueUrl still answer with their strings');
  assert(spawn.minted() === 1, 'no formatter minted a token');
}

console.log('# under operations "all" a method is wrapped however it is written, a plain function returning a Promise included');
{
  const spawn = fakeSpawn();
  // A stand-in adapter whose listEpics reaches gh the other way round: a
  // plain function that returns a Promise rather than an async one. Left
  // unwrapped it would run as the logged-in account, so "all" has to wrap
  // it like any other method.
  const makeAdapter = (spawnFn) => ({
    listEpics() { return Promise.resolve().then(() => spawnFn('gh', ['label', 'list', '--json', 'name'])); },
    get identity() { return 'fake-issues:foo/bar'; },
  });
  const original = makeAdapter(spawn);
  const tracker = applyWriteIdentity(original, makeAdapter, { tokenCommand: TOKEN_CMD, operations: 'all' }, { spawnFn: spawn });
  assert(tracker.listEpics !== original.listEpics, 'a plain function returning a Promise is wrapped, not passed through');
  await tracker.listEpics();
  const list = writes(spawn, 'gh')[0];
  assert(list?.env?.GH_TOKEN === 'tok-1', 'so its gh call runs with the token, not as the logged-in account');
  assert(spawn.minted() === 1, 'minted once, on that first call');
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
    'gh api repos/foo/bar/pulls/4': pullUnmerged(4),
  } });
  const forge = createForge({ type: 'github', repo: 'foo/bar', writeIdentity: { tokenCommand: TOKEN_CMD, operations: ['prMerge'] } },
    { spawnFn: spawn });
  await forge.prCreate({ title: 't', head: 'h', base: 'main' });
  // Nothing is caught here: the merge has to be sent and to go through for
  // what this test reads off it to mean anything.
  const merged = await forge.prMerge({ id: 'foo/bar#4', strategy: 'squash' });
  assert(merged.merged === true, 'the PR was read unmerged, and the merge went through');
  const gh = writes(spawn, 'gh');
  assert(noToken(gh.find((c) => c.args[1] === 'create')), 'prCreate, unlisted here, runs as the person');
  const merges = gh.filter((c) => c.args[1] === 'merge');
  assert(merges.length === 1 && merges[0].env?.GH_TOKEN === 'tok-1', 'prMerge was sent exactly once, and carries the token');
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

console.log('# with a real gh that knows two accounts: an account reads the other one\'s token and switches nothing (gh:278)');
{
  // gh's own config, with two accounts logged in to github.com and the first
  // one active. The tokens are fixture strings — gh prints what it holds
  // without using it — and the directory is temporary: nothing here touches
  // the gh of the machine beyond asking it.
  const PERSONAL = 'fixture-token-octo-personal';
  const WORK = 'fixture-token-octo-work';
  const ghConfig = realpathSync(mkdtempSync(join(tmpdir(), 'write-identity-gh-')));
  writeFileSync(join(ghConfig, 'config.yml'), [
    'git_protocol: https',
    'hosts:',
    '    github.com:',
    '        git_protocol: https',
    '        user: octo-personal',
    '        users:',
    '            octo-personal:',
    `                oauth_token: ${PERSONAL}`,
    '            octo-work:',
    `                oauth_token: ${WORK}`,
    '',
  ].join('\n'));
  const env = { ...process.env, GH_CONFIG_DIR: ghConfig };
  delete env.GH_TOKEN;
  delete env.GH_ENTERPRISE_TOKEN;
  const gh = (args) => spawnSync('gh', args, { encoding: 'utf8', env, timeout: 5000 });
  try {
    const active = gh(['config', 'get', '-h', 'github.com', 'user']);
    const work = gh(['auth', 'token', '--user', 'octo-work']);
    if (active.error || active.stdout.trim() !== 'octo-personal' || work.error || work.status !== 0 || work.stdout.trim() !== WORK) {
      console.log('  (skip: no gh here holds two accounts the way the fixture config does)');
    } else {
      // Only the token command reaches the real gh.
      const realGh = (cmd, args, opts) => spawnSync(cmd, args, { ...opts, env });
      const identity = identityFor({ account: 'octo-work' }, 'forge');
      assert(mintToken(identity.tokenCommand, { cwd: ghConfig, spawnFn: realGh }) === WORK,
        "the workspace account's stored token comes out — not the active account's");
      assert(gh(['config', 'get', '-h', 'github.com', 'user']).stdout.trim() === 'octo-personal',
        'and the active account is as it was: no switch');
      throws(() => mintToken(['gh', 'auth', 'token', '--user', 'octo-wrok'], { cwd: ghConfig, spawnFn: realGh }),
        (e) => e.code === 'IDENTITY_FAILED' && /octo-wrok/.test(e.message) && !e.message.includes(WORK) && !e.message.includes(PERSONAL),
        'an account gh is not logged in as fails closed, with gh naming it and no token in the error');
    }
  } finally { rmSync(ghConfig, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
