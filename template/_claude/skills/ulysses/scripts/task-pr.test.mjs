#!/usr/bin/env node
// Tests for task-pr.mjs
// Run: node template/_claude/skills/ulysses/scripts/task-pr.test.mjs
//
// Git runs for real under tmpdir (rev-list, remote get-url, log — the parts
// users get), and push and pull are intercepted so nothing leaves the
// machine. One exception: the launcher pull runs for real, against the
// fixture's own local origin. The forge and tracker are injected — fakes, or
// a real adapter (GitLab, GitHub through createForge) over a mocked glab or
// gh, matching the adapters' spawnFn pattern — and so is any sleep a real
// adapter would take, so none is ever slept for. A token command is a real
// node process, except where a test sets an account: that token command is
// gh itself, so gh is answered through the spawnFn dep. Every git call is an
// argv array, never a shell string.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { run, parseArgs, parseForgeRemote, mergeModeFor, mergeApprovalFor, mergeMethodFor } from './task-pr.mjs';
import { sshHostname } from './merge-mode.mjs';
import { createGitlabAdapter } from './forges/gitlab.mjs';
import { BaseChanged, ForgeUnavailable, MergeUnconfirmed } from './forges/interface.mjs';
import { createTracker } from './trackers/interface.mjs';
import { createTaskWorktree, taskWorktreePath } from './task-worktree.mjs';
import { reconcile, addTask } from './chat-record.mjs';

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed += 1; } else { failed += 1; console.error(`  FAIL: ${msg}`); }
}
function assertEq(a, e, msg) {
  const x = JSON.stringify(a); const y = JSON.stringify(e);
  if (x === y) { passed += 1; } else { failed += 1; console.error(`  FAIL: ${msg}\n    expected: ${y}\n    actual:   ${x}`); }
}
async function rejects(fn, msg, expect) {
  try { await fn(); failed += 1; console.error(`  FAIL: ${msg} (did not throw)`); }
  catch (err) {
    if (expect && !String(err.message).includes(expect)) {
      failed += 1; console.error(`  FAIL: ${msg}\n    wanted substring: ${expect}\n    got:              ${err.message}`);
    } else { passed += 1; }
  }
}

// Isolate git config so a developer's global hooks/aliases cannot change
// behavior, and pin an identity so commits work with no user config.
const GIT_CFG = mkdtempSync(join(tmpdir(), 'task-pr-git-cfg-'));
const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: join(GIT_CFG, 'global'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
writeFileSync(ENV.GIT_CONFIG_GLOBAL, '');

function git(cwd, args) {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf-8', env: ENV });
  if (res.status !== 0) throw new Error(`git -C ${cwd} ${args.join(' ')}: ${res.stderr}`);
  return res.stdout;
}

const clean = (r) => rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

// A launcher root with project repos under repos/. Each repo is a clone on
// main with a bare local origin; `github` maps repo → the forge-shaped URL
// its origin is rewritten to, `'none'` gives the repo no origin at all
// (local mode, gh:173), and null keeps the local bare URL (a non-forge
// origin). The launcher itself gets no origin unless `launcherOrigin` is
// passed: `true` wires a bare remote that main tracks (the post-merge pull
// runs), `'forge'` a forge-shaped origin that main has no upstream for
// (the pull is skipped for having nothing to pull from).
function makeLauncher(repos, {
  forge = { type: 'github' }, tracker = { type: 'github-issues', repo: 'acme/tracker' }, launcherOrigin = null,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'task-pr-'));
  const config = { workspace: { name: 'fixture', forge, ...(tracker ? { tracker } : {}) }, repos: {} };
  const bares = [];
  for (const repo of Object.keys(repos)) {
    config.repos[repo] = { branch: 'main', remote: 'none' };
    const dir = join(root, 'repos', repo);
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-q', '-b', 'main']);
    writeFileSync(join(dir, 'README.md'), `# ${repo}\n`);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    if (repos[repo] === 'none') continue; // no origin — the local-mode repo
    const bare = mkdtempSync(join(tmpdir(), `task-pr-origin-${repo}-`));
    git(dir, ['init', '-q', '--bare', join(bare, 'origin.git')]);
    git(dir, ['remote', 'add', 'origin', join(bare, 'origin.git')]);
    git(dir, ['push', '-q', 'origin', 'main']);
    bares.push(bare);
    if (repos[repo]) git(dir, ['remote', 'set-url', 'origin', repos[repo]]);
  }
  writeFileSync(join(root, 'workspace.json'), JSON.stringify(config, null, 2));
  // The launcher is itself a git repo on main — a real launcher always is,
  // and --merge reads its checked-out branch before pulling.
  writeFileSync(join(root, '.gitignore'), '.claude/worktrees/\nrepos\n');
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'init']);
  if (launcherOrigin) {
    const bare = mkdtempSync(join(tmpdir(), 'task-pr-launcher-origin-'));
    git(root, ['init', '-q', '--bare', join(bare, 'origin.git')]);
    git(root, ['remote', 'add', 'origin', join(bare, 'origin.git')]);
    git(root, ['push', '-q', ...(launcherOrigin === true ? ['-u'] : []), 'origin', 'main']);
    if (launcherOrigin === 'forge') git(root, ['remote', 'set-url', 'origin', 'git@github.com:acme/workspace.git']);
    bares.push(bare);
  }
  return { root, bares };
}

// gitFn that delegates to real git except where an override matches. Each
// call is recorded with the options it was given: the environment a push
// runs with is what the writeIdentity "all" tests read.
function gitWith(overrides = []) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    for (const o of overrides) {
      if (o.match(args)) { calls.push({ args, intercepted: true, opts }); return o.result(args); }
    }
    calls.push({ args, intercepted: false, opts });
    return spawnSync(cmd, args, { encoding: 'utf8', env: ENV, ...opts });
  };
  fn.calls = calls;
  return fn;
}
const pushOk = { match: (a) => a.includes('push'), result: () => ({ status: 0, stdout: '', stderr: '' }) };
const pullOk = { match: (a) => a.includes('pull'), result: () => ({ status: 0, stdout: 'Already up to date.', stderr: '' }) };
const pullFails = {
  match: (a) => a.includes('pull'),
  result: () => ({ status: 1, stdout: '', stderr: 'error: not possible to fast-forward' }),
};
const pushNonFF = {
  match: (a) => a.includes('push'),
  result: () => ({ status: 1, stdout: '', stderr: ' ! [rejected] feature/x -> feature/x (non-fast-forward)\nerror: failed to push some refs' }),
};

// A forge factory that records every call and can be told to fail merges
// (plainly, or as MERGE_UNCONFIRMED — a merge call the forge never answered,
// behind a PR it could not re-read: gh:310), fail a PR's view per id
// (FORGE_UNAVAILABLE for one the forge could not answer), report PRs as
// already merged, hold pre-existing open PRs, fail PR creation per repo,
// answer prChecks per id (a function value answers per call — a poll that
// flips states, or throws FORGE_UNAVAILABLE for a read the forge could not
// make) or report a PR's createdAt and updatedAt per id (the young-'none'
// settle keys on the later of the two). A PR targets the base it was created
// with, "main" for one this factory did not create, or what baseFor says for
// its id — a function value answers per call, for a base that changes during
// a run — and prMerge holds a caller's `base` against it, as the adapters do
// (gh:328). The per-repo config (type, host, repo) is logged so adapter
// selection is observable.
function fakeForgeFactory(log, {
  failMergeIds = [], unconfirmedMergeIds = [], viewErrors = {}, mergedIds = [], openPrsFor = null, failCreateRepos = [], checks = {},
  createdAtFor = {}, updatedAtFor = {}, baseFor = {},
} = {}) {
  let n = 0;
  const createdBase = {};
  const liveBase = (id) => (typeof baseFor[id] === 'function' ? baseFor[id]() : (baseFor[id] ?? createdBase[id] ?? 'main'));
  const cfg = (config) => ({ type: config.type, host: config.host, repo: config.repo });
  return (config) => ({
    async prCreate({ title, body, head, base }) {
      if (failCreateRepos.includes(config.repo)) throw new Error('create rejected by the forge');
      n += 1;
      const number = 100 + n;
      log.push({ op: 'prCreate', ...cfg(config), title, body, head, base });
      createdBase[`${config.repo}#${number}`] = base;
      return { id: `${config.repo}#${number}`, number, url: `https://github.com/${config.repo}/pull/${number}` };
    },
    async prList({ state, head, base }) {
      log.push({ op: 'prList', ...cfg(config), state, head, base });
      return (openPrsFor?.[config.repo] ?? [])
        .filter((p) => p.headRefName === head && (base ? p.baseRefName === base : true))
        .map((p) => ({
          id: `${config.repo}#${p.number}`, number: p.number, title: p.title ?? 'existing',
          url: p.url, headRefName: p.headRefName, baseRefName: p.baseRefName,
          mergedAt: null, state,
        }));
    },
    async prView({ id }) {
      if (viewErrors[id]) throw viewErrors[id];
      log.push({ op: 'prView', ...cfg(config), id });
      return { id, state: mergedIds.includes(id) ? 'MERGED' : 'OPEN', number: Number(String(id).split('#')[1]), baseRefName: liveBase(id), createdAt: createdAtFor[id] ?? null, updatedAt: updatedAtFor[id] ?? null };
    },
    async prChecks({ id }) {
      // Default 'none' — no CI configured — so the gate stays transparent
      // for tests that do not care about checks.
      const base = checks[id];
      const result = typeof base === 'function'
        ? base()
        : (base ?? { state: 'none', url: `https://ci.example/${id}`, failing: [] });
      log.push({ op: 'prChecks', ...cfg(config), id, state: result.state });
      return result;
    },
    async prMerge({ id, strategy, deleteBranch, base }) {
      const actual = liveBase(id);
      if (base && actual !== base) throw new BaseChanged(id, { expected: base, actual });
      if (failMergeIds.includes(id)) throw new Error('merge rejected by the forge');
      if (unconfirmedMergeIds.includes(id)) throw new MergeUnconfirmed(id, 'gh: HTTP 504: 504 Gateway Timeout');
      log.push({ op: 'prMerge', ...cfg(config), id, strategy, deleteBranch });
      return { merged: true, url: `https://github.com/${config.repo}/pull/${id.split('#')[1]}` };
    },
  });
}

// A tracker factory that records calls; issueRef/issueUrl mirror the real
// adapters' contracts so the closing-line shape is observable end to end.
// `issueUrl: false` mimics github-issues (no issueUrl method — only the
// gitlab-issues adapter mints URLs).
function fakeTrackerFactory(log, { repo = 'acme/app', title = 'The issue title', issueUrl = false } = {}) {
  const url = (id) => `https://tracker.example/${id.replace(':', '/')}`;
  return () => ({
    async getIssue(id) { log.push({ op: 'getIssue', id }); return { id, title, url: url(id) }; },
    issueRef(id, { fromRepo } = {}) {
      log.push({ op: 'issueRef', id, fromRepo });
      return fromRepo && fromRepo !== repo ? `${repo}#${id.slice(3)}` : `#${id.slice(3)}`;
    },
    ...(issueUrl ? { issueUrl: url } : {}),
    async closeIssue(id, { comment } = {}) { log.push({ op: 'closeIssue', id, comment }); },
  });
}

const argvCreate = (extra = []) => ['node', 'task-pr.mjs', '--create', ...extra];

console.log('# parseForgeRemote shapes');
{
  const gh = { owner: 'acme', name: 'app', slug: 'acme/app', host: 'github.com', forge: 'github' };
  assertEq(parseForgeRemote('git@github.com:acme/app.git'), gh, 'ssh URL parses');
  assertEq(parseForgeRemote('https://github.com/acme/app.git'), gh, 'https URL parses');
  assertEq(parseForgeRemote('https://github.com/acme/app'), gh, 'https URL without .git parses');
  assertEq(parseForgeRemote('ssh://git@github.com/acme/app.git'), gh, 'ssh scheme URL parses');
  // GitLab nested groups: the slug keeps the full path, "owner" is the
  // namespace (any depth), "name" the project.
  assertEq(parseForgeRemote('git@gitlab.com:group/sub/proj.git'),
    { owner: 'group/sub', name: 'proj', slug: 'group/sub/proj', host: 'gitlab.com', forge: 'gitlab' }, 'gitlab ssh URL parses nested groups');
  assertEq(parseForgeRemote('https://gitlab.com/group/sub/proj'),
    { owner: 'group/sub', name: 'proj', slug: 'group/sub/proj', host: 'gitlab.com', forge: 'gitlab' }, 'gitlab https URL parses');
  assertEq(parseForgeRemote('ssh://git@gitlab.com/group/proj.git'),
    { owner: 'group', name: 'proj', slug: 'group/proj', host: 'gitlab.com', forge: 'gitlab' }, 'gitlab ssh scheme URL parses');
  // A self-managed host parses only when configured.
  assertEq(parseForgeRemote('git@gitlab.example.com:acme/app.git'), null, 'unconfigured host is not forge-hosted');
  assertEq(parseForgeRemote('git@gitlab.example.com:acme/app.git', { hosts: ['gitlab.example.com'] }),
    { owner: 'acme', name: 'app', slug: 'acme/app', host: 'gitlab.example.com', forge: 'gitlab' }, 'configured self-managed host parses');
  // Ports: an explicit non-default port stays in the host (so a configured
  // host carries it); a default port drops.
  assertEq(parseForgeRemote('https://gitlab.example.com:8443/team/deep/inner.git', { hosts: ['gitlab.example.com:8443'] }),
    { owner: 'team/deep', name: 'inner', slug: 'team/deep/inner', host: 'gitlab.example.com:8443', forge: 'gitlab' }, 'non-default port stays in the host');
  assertEq(parseForgeRemote('https://gitlab.example.com:8443/team/inner.git', { hosts: ['gitlab.example.com'] }),
    null, 'a port-carrying host does not match a bare host entry');
  assertEq(parseForgeRemote('https://github.com:443/acme/app.git'), gh, 'a default port drops');
  assertEq(parseForgeRemote('/tmp/origin.git'), null, 'local path is not forge-hosted');
  assertEq(parseForgeRemote('file:///srv/bare/app.git'), null, 'file URL is not forge-hosted');
  assertEq(parseForgeRemote('git@gitlab.com:solo.git'), null, 'a namespace-less gitlab path is not forge-hosted');
}

console.log('# parseForgeRemote: SSH host aliases (gh:280)');
{
  // A fake `ssh -G`: maps an alias to the HostName its ~/.ssh/config gives
  // it, echoes any other host back (what ssh -G does for an unconfigured
  // host), and records what it was asked.
  const asked = [];
  const resolveHost = (h) => {
    asked.push(h);
    return { 'github-work': 'github.com', 'gl-corp': 'gitlab.example.com', 'box': 'box.internal' }[h] ?? h;
  };
  const gh = { owner: 'acme', name: 'app', slug: 'acme/app', host: 'github.com', forge: 'github' };
  assertEq(parseForgeRemote('git@github-work:acme/app.git', { resolveHost }), gh,
    'an scp-style alias for github.com parses as github.com');
  assertEq(parseForgeRemote('ssh://git@github-work/acme/app.git', { resolveHost }), gh,
    'an ssh:// alias for github.com parses as github.com');
  assertEq(parseForgeRemote('git@gl-corp:team/sub/app.git', { hosts: ['gitlab.example.com'], resolveHost }),
    { owner: 'team/sub', name: 'app', slug: 'team/sub/app', host: 'gitlab.example.com', forge: 'gitlab' },
    'an alias for the configured self-managed GitLab host parses as gitlab');
  assertEq(parseForgeRemote('git@gl-corp:team/app.git', { resolveHost }), null,
    'an alias for an unconfigured GitLab host is still not forge-hosted');
  assertEq(parseForgeRemote('git@box:acme/app.git', { resolveHost }), null,
    'an alias for an unknown host is not forge-hosted');
  assertEq(parseForgeRemote('git@github-work:acme/app.git', { resolveHost: () => null }), null,
    'when ssh cannot resolve the alias, the remote is not forge-hosted (today\'s behaviour)');

  asked.length = 0;
  parseForgeRemote('git@github.com:acme/app.git', { resolveHost });
  parseForgeRemote('https://github-work/acme/app.git', { resolveHost });
  parseForgeRemote('/tmp/origin.git', { resolveHost });
  assertEq(asked, [], 'a known host, an https URL and a local path never consult ssh');

  asked.length = 0;
  assertEq(parseForgeRemote('git@-oProxyCommand=x:acme/app.git', { resolveHost }), null,
    'a host that would read as an ssh option is refused before ssh sees it');
  assertEq(asked, [], 'the option-shaped host never reaches the resolver');
}

console.log('# sshHostname: reads the hostname line of `ssh -G`');
{
  const calls = [];
  const spawnFn = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[1] === 'github-work') return { status: 0, stdout: 'user git\nhostname github.com\nport 22\n' };
    if (args[1] === 'broken') return { status: 255, stdout: '', stderr: 'bad config' };
    return { error: new Error('spawn ssh ENOENT') };
  };
  assertEq(sshHostname('github-work', { spawnFn }), 'github.com', 'the hostname line is returned');
  assertEq(calls[0], ['ssh', '-G', 'github-work'], 'ssh is run as `ssh -G <host>`');
  assertEq(sshHostname('broken', { spawnFn }), null, 'a failing ssh resolves to null');
  assertEq(sshHostname('missing', { spawnFn }), null, 'a missing ssh binary resolves to null');
}

console.log('# mergeModeFor: override, no origin, forge, non-forge origin');
{
  const { root, bares } = makeLauncher({
    app: 'git@github.com:acme/app.git',
    fork: 'git@github.com:acme/fork.git',
    lone: 'none',
    mirror: null,
  });
  try {
    assertEq(mergeModeFor(root, 'app'), 'forge', 'a forge-hosted origin is forge mode');
    assertEq(mergeModeFor(root, 'mirror'), null, 'a non-forge origin without an override does not resolve');
    assertEq(mergeModeFor(root, 'lone'), 'local', 'no origin at all is local mode');

    // The override exists for a clone whose origin is a third-party upstream
    // nobody here may push to — the URL parses, the repo still merges locally.
    const wsPath = join(root, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsPath, 'utf-8'));
    ws.repos.fork.merge = 'local';
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));
    assertEq(mergeModeFor(root, 'fork'), 'local', 'repos.{repo}.merge "local" overrides a forge origin');

    ws.workspace.merge = 'local';
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));
    assertEq(mergeModeFor(root, '.'), 'local', 'workspace.merge "local" overrides for the workspace repo');

    delete ws.workspace.merge;
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));
    assertEq(mergeModeFor(root, '.'), 'local', 'the launcher with no origin is local mode');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# mergeApprovalFor: default ask, per-repo and workspace overrides, typo throws');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    assertEq(mergeApprovalFor(root, 'app'), 'ask', 'absent resolves to ask');
    assertEq(mergeApprovalFor(root, '.'), 'ask', 'absent resolves to ask for the workspace repo');

    const wsPath = join(root, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsPath, 'utf-8'));
    ws.repos.app.mergeApproval = 'operator';
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));
    assertEq(mergeApprovalFor(root, 'app'), 'operator', 'repos.{repo}.mergeApproval overrides');
    assertEq(mergeApprovalFor(root, '.'), 'ask', "a repo's override does not leak to the workspace repo");

    ws.workspace.mergeApproval = 'operator';
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));
    assertEq(mergeApprovalFor(root, '.'), 'operator', 'workspace.mergeApproval overrides for the workspace repo');

    ws.repos.app.mergeApproval = 'operater';
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));
    let err = null;
    try { mergeApprovalFor(root, 'app'); } catch (e) { err = e; }
    assert(err && /repos\.app\.mergeApproval/.test(err.message), `a typo throws naming the setting: ${err?.message}`);
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --create stamps each entry with its resolved mergeApproval');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git', lone: 'none' });
  try {
    const wsPath = join(root, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsPath, 'utf-8'));
    ws.repos.app.mergeApproval = 'operator';
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));

    for (const repo of ['app', 'lone']) {
      const wt = createTaskWorktree(root, { repo, branch: 'feature/x' });
      git(wt.path, ['commit', '-q', '--allow-empty', '-m', `feat: ${repo}`]);
    }
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n');
    const log = [];
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--repo', 'lone', '--body-file', `app=${bodyFile}`]),
      { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.prs.map((p) => [p.repo, p.mergeApproval]), [['lone', 'ask'], ['app', 'operator']], 'each entry carries its resolved policy');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a mixed GitHub/GitLab workspace: one forge adapter per repo, chosen by its origin');
{
  // The workspace block names an explicit github type AND a self-managed
  // gitlab host — neither can speak for every repo, so each origin wins.
  const { root, bares } = makeLauncher({
    app: 'git@github.com:acme/app.git',
    gl: 'git@gitlab.com:group/sub/gl.git',
    hosted: 'git@gitlab.example.com:team/deep/inner.git',
  }, {
    forge: { type: 'github', host: 'gitlab.example.com' },
    tracker: { type: 'gitlab-issues', repo: 'group/sub/gl' },
  });
  try {
    assertEq(mergeModeFor(root, 'app'), 'forge', 'a github.com origin is forge mode');
    assertEq(mergeModeFor(root, 'gl'), 'forge', 'a gitlab.com origin is forge mode');
    assertEq(mergeModeFor(root, 'hosted'), 'forge', 'the configured self-managed gitlab origin is forge mode');

    for (const repo of ['app', 'gl', 'hosted']) {
      const wt = createTaskWorktree(root, { repo, branch: 'feature/x' });
      writeFileSync(join(wt.path, 'work.txt'), 'done\n');
      git(wt.path, ['add', '-A']);
      git(wt.path, ['commit', '-q', '-m', 'feat: do the thing']);
      writeFileSync(join(root, `body-${repo}.md`), `Summary for ${repo}.\n`);
    }

    const log = [];
    const out = await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--work-item', 'gl:7',
      '--repo', 'app', '--repo', 'gl', '--repo', 'hosted',
      '--body-file', `app=${join(root, 'body-app.md')}`,
      '--body-file', `gl=${join(root, 'body-gl.md')}`,
      '--body-file', `hosted=${join(root, 'body-hosted.md')}`,
    ]), { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log, { repo: 'group/sub/gl', issueUrl: true }) });

    const creates = log.filter((e) => e.op === 'prCreate');
    assertEq(creates.map((c) => [c.repo, c.type, c.host]), [
      ['acme/app', 'github', 'github.com'],
      ['group/sub/gl', 'gitlab', 'gitlab.com'],
      ['team/deep/inner', 'gitlab', 'gitlab.example.com'],
    ], 'each repo got a forge matching its origin, not the workspace type');
    // The GitHub PR cannot resolve the GitLab tracker's `group/sub#N`
    // reference, so its closing line is the issue URL the tracker mints;
    // the GitLab PR — same project as the issue — keeps the native ref,
    // and the self-managed one names the tracker project (same forge).
    assertEq(log.filter((e) => e.op === 'issueRef').map((e) => e.fromRepo),
      ['acme/app', 'group/sub/gl', 'team/deep/inner'], 'issueRef got each PR repo as fromRepo');
    assert(creates[0].body.endsWith('Closes https://tracker.example/gl/7\n'), `cross-forge closing line: ${JSON.stringify(creates[0].body)}`);
    assert(creates[1].body.endsWith('Closes #7\n'), `same-project closing line: ${JSON.stringify(creates[1].body)}`);
    assert(creates[2].body.endsWith('Closes group/sub/gl#7\n'), `cross-project closing line: ${JSON.stringify(creates[2].body)}`);
    assertEq(out.prs.map((p) => [p.repo, p.forge, p.host]), [
      ['app', 'github', 'github.com'],
      ['gl', 'gitlab', 'gitlab.com'],
      ['hosted', 'gitlab', 'gitlab.example.com'],
    ], 'PR entries carry the per-repo forge and host');

    // --merge rebuilds the same per-repo forges from what --create wrote.
    const file = join(root, 'prs-mixed.json');
    writeFileSync(file, JSON.stringify(out));
    const mergeLog = [];
    const merged = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file],
      { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(mergeLog), trackerFactory: fakeTrackerFactory(mergeLog) });
    assertEq(mergeLog.filter((m) => m.op === 'prMerge').map((m) => [m.repo, m.type]), [
      ['acme/app', 'github'],
      ['group/sub/gl', 'gitlab'],
      ['team/deep/inner', 'gitlab'],
    ], '--merge rebuilds each repo forge from the entry');
    assertEq(merged.merged.length, 3, 'all three PRs merged');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a merge: "local" override repo counts commits against its local default branch');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    // The override case: origin parses as a forge, but merges land locally —
    // so the local main, never the origin ref, is what a task builds on.
    const wsPath = join(root, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsPath, 'utf-8'));
    ws.repos.app.merge = 'local';
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));

    // Task one merges locally, advancing repos/app's main; origin/main
    // stays where it was pushed at setup.
    const one = createTaskWorktree(root, { repo: 'app', branch: 'feature/one' });
    writeFileSync(join(one.path, 'one.txt'), 'one\n');
    git(one.path, ['add', '-A']);
    git(one.path, ['commit', '-q', '-m', 'feat: one']);
    git(join(root, 'repos', 'app'), ['merge', '-q', '--ff-only', 'feature/one']);

    // Task two: one commit over the locally-advanced main — two over the
    // stale origin/main, if the count used the wrong base.
    const two = createTaskWorktree(root, { repo: 'app', branch: 'feature/two' });
    assertEq(git(two.path, ['log', '-1', '--format=%s']).trim(), 'feat: one', 'the second task started from the locally-merged main');
    git(two.path, ['commit', '-q', '--allow-empty', '-m', 'feat: two']);

    const log = [];
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/two', '--repo', 'app']),
      { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.prs, [{
      repo: 'app', mode: 'local', branch: 'feature/two', base: 'main',
      worktree: taskWorktreePath(root, 'app', 'feature/two'), commits: 1, mergeApproval: 'ask',
    }], 'the count is against the local main, not the stale origin ref');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# parseArgs validation');
{
  await rejects(() => run(['node', 'task-pr.mjs']), 'one of --create, --merge, --checks is required');
  await rejects(() => run(argvCreate(['--root', '/w'])), '--create needs a branch');
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b'])), '--create needs repos');
  await rejects(() => run(['node', 'task-pr.mjs', '--merge', '--root', '/w']), '--merge requires --prs');
  await rejects(() => run(['node', 'task-pr.mjs', '--checks', '--root', '/w']), '--checks requires --prs');
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b', '--repo', 'app', '--prs', 'x.json'])), '--prs rejected with --create');
  await rejects(() => run(['node', 'task-pr.mjs', '--merge', '--root', '/w', '--prs', 'x.json', '--force-with-lease']), '--force-with-lease rejected with --merge');
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b', '--repo', 'app', '--body-file', 'nopath'])), '--body-file needs repo=path');
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b', '--repo', 'app', '--worktree', 'nopath'])), '--worktree needs repo=path');
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b', '--repo', 'app', '--worktree', 'app='])), '--worktree needs a path');
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b', '--repo', 'app', '--worktree', '../x=/p'])), '--worktree needs a plain repo name');
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b', '--repo', 'app', '--worktree', '..=/p'])), '".." is not the workspace repo');
  await rejects(() => run(['node', 'task-pr.mjs', '--merge', '--root', '/w', '--prs', 'x.json', '--out', 'y.json']), '--out rejected with --merge');
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b', '--repo', 'app', '--bogus'])), 'unknown flag rejected');
  // The check-gate flags are --merge's alone, and --wait-timeout rides on --wait.
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b', '--repo', 'app', '--skip-checks'])), '--skip-checks rejected with --create');
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b', '--repo', 'app', '--approved'])), '--approved rejected with --create');
  await rejects(() => run(['node', 'task-pr.mjs', '--merge', '--root', '/w', '--prs', 'x.json', '--wait-timeout', '10']), '--wait-timeout needs --wait');
  await rejects(() => run(['node', 'task-pr.mjs', '--merge', '--root', '/w', '--prs', 'x.json', '--wait', '--wait-timeout', 'soon']), 'wait-timeout needs a number');
  await rejects(() => run(['node', 'task-pr.mjs', '--checks', '--root', '/w', '--prs', 'x.json', '--wait']), '--wait rejected with --checks');
  await rejects(() => run(['node', 'task-pr.mjs', '--checks', '--root', '/w', '--prs', 'x.json', '--approved']), '--approved rejected with --checks');
  const ok = parseArgs(['node', 's', '--create', '--root', '/w', '--branch', 'feature/x',
    '--work-item', 'gh:163', '--repo', 'app', '--repo', '.', '--body-file', 'app=/tmp/a.md', '--body-file', '.=/tmp/w.md',
    '--out', '/tmp/prs.json']);
  assertEq([ok.mode, ok.branch, ok.workItem, ok.repos, ok.out], ['create', 'feature/x', 'gh:163', ['app', '.'], '/tmp/prs.json'], 'repeated --repo accumulates');
  assertEq([...ok.bodyFiles.entries()], [['app', '/tmp/a.md'], ['.', '/tmp/w.md']], 'body files map repo to path');
  const placed = parseArgs(['node', 's', '--create', '--root', '/w', '--branch', 'feature/x', '--repo', 'app',
    '--worktree', 'app=sessions/x/workspace/repos/app', '--worktree', '.=sessions/x/workspace']);
  assertEq([...placed.worktrees.entries()], [['app', 'sessions/x/workspace/repos/app'], ['.', 'sessions/x/workspace']],
    '--worktree maps each repo to its checkout, "." included');
  // One checkout per repo: a second flag for the same repo is refused while
  // the arguments are read, naming both paths, not resolved to the last one.
  await rejects(
    () => parseArgs(['node', 's', '--create', '--root', '/w', '--branch', 'feature/x', '--repo', 'app',
      '--worktree', 'app=/first', '--worktree', 'app=/second']),
    'a repo named twice by --worktree is refused while parsing',
    '--worktree names repo "app" twice (/first, then /second)',
  );
  // The flag is --create's alone: the other two act on the entries as the
  // PRs file records them, and refuse a path they would otherwise store
  // unchecked — naming where the checkout they use comes from.
  for (const mode of ['--merge', '--checks']) {
    await rejects(
      () => run(['node', 'task-pr.mjs', mode, '--root', '/w', '--prs', 'x.json', '--worktree', 'app=/elsewhere']),
      `${mode} rejects --worktree`,
      `--worktree is only valid with --create — ${mode} uses the checkout recorded in the PRs file`,
    );
  }
  const waiting = parseArgs(['node', 's', '--merge', '--root', '/w', '--prs', 'x.json', '--wait', '--wait-timeout', '15', '--skip-checks', '--approved']);
  assertEq([waiting.mode, waiting.wait, waiting.waitTimeout, waiting.skipChecks, waiting.approved], ['merge', true, '15', true, true], 'merge flags parse');
}

console.log('# --create with a work item: push, PR, closing line (same-repo ref)');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'work.txt'), 'done\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'feat: do the thing']);
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'What changed and why.\n\n## Verification\n- tests\n');

    const log = [];
    const gitFn = gitWith([pushOk]);
    const out = await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--work-item', 'gh:163',
      '--repo', 'app', '--body-file', `app=${bodyFile}`,
    ]), { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log, { repo: 'acme/app' }) });

    assertEq(out.empty, [], 'nothing reported empty');
    assertEq(out.prs.length, 1, 'one PR created');
    assertEq([out.prs[0].repo, out.prs[0].owner, out.prs[0].name, out.prs[0].isWorkspace],
      ['app', 'acme', 'app', false], 'PR entry carries repo identity');
    let urlParses = false;
    try { urlParses = new URL(out.prs[0].url).protocol === 'https:'; } catch { /* not a URL */ }
    assert(typeof out.prs[0].number === 'number' && urlParses, 'PR entry carries number and url');
    assertEq(out.prs[0].commits, 1, 'the forge entry carries its commit count');
    const create = log.find((e) => e.op === 'prCreate');
    assertEq(create.title, 'The issue title', 'title comes from the linked issue');
    assertEq(create.head, 'feature/x', 'PR head is the task branch');
    assertEq(create.base, 'main', 'PR base is the repo default branch');
    assert(create.body.endsWith('Closes #163\n'), `body closes with a same-repo ref: ${JSON.stringify(create.body)}`);
    assert(create.body.includes('## Verification'), 'body file content is included');
    assertEq(log.find((e) => e.op === 'issueRef').fromRepo, 'acme/app', 'issueRef got the PR repo as fromRepo');
    const push = gitFn.calls.find((c) => c.intercepted);
    assert(push && push.args.join(' ').endsWith('push -u origin -- feature/x'), 'branch pushed with -u (after --) before the PR');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --create with a failing writeIdentity token command stops before any push (gh:254)');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    const wsPath = join(root, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsPath, 'utf8'));
    // A real token command, run without a shell: node exiting non-zero.
    ws.workspace.forge = { ...(ws.workspace.forge ?? {}), writeIdentity: {
      tokenCommand: [process.execPath, '-e', 'process.stderr.write("no key"); process.exit(3)'],
    } };
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'work.txt'), 'done\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'feat: do the thing']);
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Body.\n');

    const log = [];
    const gitFn = gitWith([pushOk]);
    let error = null;
    try {
      await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`]),
        { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    } catch (e) { error = e; }
    assert(error && error.code === 'IDENTITY_FAILED' && /^workspace\.forge\.writeIdentity: token command '.+' failed with exit 3: no key$/.test(error.message),
      `--create refuses with the token command's error, under the setting it was read from: ${error?.message}`);
    assert(!gitFn.calls.some((c) => c.intercepted), 'nothing was pushed');
    assert(!log.some((e) => e.op === 'prCreate'), 'no PR was opened');
  } finally { clean(root); bares.forEach(clean); }
}

// Puts a workspace.{kind}.writeIdentity with these fields in the launcher's
// workspace.json.
function setWriteIdentity(root, kind, writeIdentity) {
  const wsPath = join(root, 'workspace.json');
  const ws = JSON.parse(readFileSync(wsPath, 'utf8'));
  ws.workspace[kind] = { ...(ws.workspace[kind] ?? {}), writeIdentity };
  writeFileSync(wsPath, JSON.stringify(ws, null, 2));
}

// Gives a repo's task worktree one commit over the base, so --create has
// something to push. The worktree is added with plain git rather than
// createTaskWorktree, whose best-effort fetch goes out to the origin.
function addTaskCommit(root, repo, branch) {
  const path = taskWorktreePath(root, repo, branch);
  git(repo === '.' ? root : join(root, 'repos', repo), ['worktree', 'add', '-q', '-b', branch, path]);
  writeFileSync(join(path, repo === '.' ? 'ctx.md' : 'work.txt'), 'done\n');
  git(path, ['add', '-A']);
  git(path, ['commit', '-q', '-m', 'feat: do the thing']);
}

// A real token command, run without a shell, that prints this token.
const tokenCommandPrinting = (token) => [process.execPath, '-e', `process.stdout.write(${JSON.stringify(token)})`];

// A real token command, run without a shell. It counts its runs in a file,
// so a test can see how many tokens were minted, and fails once it has run
// `failAfter` times.
function tokenCommandCounting(file, failAfter = Infinity) {
  return [process.execPath, '--input-type=module', '-e', [
    `import fs from 'node:fs';`,
    `const f = ${JSON.stringify(file)};`,
    `const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;`,
    `fs.writeFileSync(f, String(n));`,
    `if (n > ${failAfter}) { process.stderr.write('key rotated'); process.exit(5); }`,
    `process.stdout.write('tok-' + n);`,
  ].join(' ')];
}
const mintsOf = (file) => Number(readFileSync(file, 'utf8'));

// The push is intercepted, as everywhere in this file. What the "all" tests
// observe is therefore the environment task-pr hands it, which is all the
// token is to git until a credential helper reads it for an https remote.
console.log('# --create under operations "all": the push itself carries the identity\'s token (gh:281)');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  // A variable the token knows nothing about, to see that the push keeps
  // the rest of the environment it inherits.
  process.env.TASK_PR_ENV_PROBE = 'inherited';
  try {
    setWriteIdentity(root, 'forge', { tokenCommand: tokenCommandPrinting('tok-from-identity'), operations: 'all' });
    addTaskCommit(root, 'app', 'feature/x');
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Body.\n');

    const log = [];
    const gitFn = gitWith([pushOk]);
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`]),
      { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });

    assertEq(out.pushed, ['app'], 'the branch was pushed');
    const push = gitFn.calls.find((c) => c.intercepted);
    const ghVars = push?.opts?.env ? Object.keys(push.opts.env).filter((k) => k.startsWith('GH_')) : [];
    assert(push?.opts?.env?.GH_TOKEN === 'tok-from-identity' && push.opts.env.GH_ENTERPRISE_TOKEN === 'tok-from-identity',
      `git push runs with the minted token in GH_TOKEN and GH_ENTERPRISE_TOKEN (found: ${ghVars.join(', ') || 'none'})`);
    assert(push?.opts?.env?.TASK_PR_ENV_PROBE === 'inherited', 'the two variables sit on top of the inherited environment');
    assert(gitFn.calls.filter((c) => c !== push).every((c) => c.opts?.env === undefined), 'no other git call is given an environment');
  } finally { delete process.env.TASK_PR_ENV_PROBE; clean(root); bares.forEach(clean); }
}

console.log('# --create without operations "all": the push environment is left alone');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    // A writeIdentity with the default list: the PR runs under the token,
    // and the push before it is still the person's own.
    setWriteIdentity(root, 'forge', { tokenCommand: tokenCommandPrinting('tok-from-identity') });
    addTaskCommit(root, 'app', 'feature/x');
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Body.\n');

    const log = [];
    const gitFn = gitWith([pushOk]);
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`]),
      { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });

    assertEq(out.pushed, ['app'], 'the branch was pushed');
    const push = gitFn.calls.find((c) => c.intercepted);
    assert(push?.opts?.encoding === 'utf8' && push.opts.env === undefined,
      'git push is handed no environment, so it inherits the process\'s — no token variables added');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --create under operations "all" for a GitLab repo: the push is the person\'s own, and mints nothing (gh:281)');
{
  const { root, bares } = makeLauncher({ app: 'git@gitlab.com:group/sub/app.git' }, { forge: { type: 'gitlab' } });
  try {
    // GH_TOKEN is GitHub's: nothing on the GitLab side of a push reads it,
    // so no token is minted for the push. The preflight before the pushes
    // runs as it does for any identity, and is the only mint here.
    const mints = join(root, 'mints');
    setWriteIdentity(root, 'forge', { tokenCommand: tokenCommandCounting(mints), operations: 'all' });
    addTaskCommit(root, 'app', 'feature/x');
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Body.\n');

    const log = [];
    const gitFn = gitWith([pushOk]);
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`]),
      { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });

    assertEq(out.pushed, ['app'], 'the branch was pushed');
    assertEq(log.find((e) => e.op === 'prCreate')?.type, 'gitlab', 'the PR went through the GitLab forge');
    const push = gitFn.calls.find((c) => c.intercepted);
    assert(push?.opts?.encoding === 'utf8' && push.opts.env === undefined,
      'git push is handed no environment — no GH_TOKEN on a GitLab remote');
    assertEq(mintsOf(mints), 1, 'the preflight minted once; nothing was minted for the push');
  } finally { clean(root); bares.forEach(clean); }
}

// A forge `account` (gh:278) stands for a writeIdentity of "all" whose token
// command is gh itself — `gh auth token --user <login>`, which reads that
// account's stored token without switching the active one — so the push
// carries the account's token as well. gh is answered through the injected
// spawnFn: no real CLI is asked for an account on this machine.
console.log('# --create with a forge account: the push carries that gh account\'s token (gh:278)');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' }, { forge: { type: 'github', account: 'octo-work' } });
  try {
    addTaskCommit(root, 'app', 'feature/x');
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Body.\n');

    const asked = [];
    const spawnFn = (cmd, args) => {
      asked.push([cmd, ...args].join(' '));
      return cmd === 'gh' && args.join(' ') === 'auth token --user octo-work'
        ? { status: 0, stdout: 'tok-for-octo-work\n', stderr: '' }
        : { status: 1, stdout: '', stderr: 'unexpected call' };
    };
    const log = [];
    const gitFn = gitWith([pushOk]);
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`]),
      { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log), spawnFn });

    assertEq(out.pushed, ['app'], 'the branch was pushed');
    const push = gitFn.calls.find((c) => c.intercepted);
    assert(push?.opts?.env?.GH_TOKEN === 'tok-for-octo-work' && push.opts.env.GH_ENTERPRISE_TOKEN === 'tok-for-octo-work',
      'git push runs with the account\'s token in GH_TOKEN and GH_ENTERPRISE_TOKEN');
    assertEq(asked, ['gh auth token --user octo-work', 'gh auth token --user octo-work'],
      'the token is gh\'s own — asked for once before the pushes and once for the push — and never through gh auth switch');
    assert(gitFn.calls.filter((c) => c !== push).every((c) => c.opts?.env === undefined), 'no other git call is given an environment');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --create with a forge account and a GitLab repo: refused before any push — an account is GitHub-only (gh:278)');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git', gl: 'git@gitlab.com:group/sub/app.git' },
    { forge: { type: 'github', account: 'octo-work' } });
  try {
    // Each repo's forge config takes its type from its own origin, so the
    // GitLab repo meets the account as a GitLab block.
    addTaskCommit(root, 'app', 'feature/x');
    addTaskCommit(root, 'gl', 'feature/x');
    const bodyApp = join(root, 'body-app.md');
    const bodyGl = join(root, 'body-gl.md');
    writeFileSync(bodyApp, 'Body.\n');
    writeFileSync(bodyGl, 'Body.\n');

    const spawnFn = () => ({ status: 0, stdout: 'tok-for-octo-work\n', stderr: '' });
    const log = [];
    const gitFn = gitWith([pushOk]);
    let error = null;
    try {
      await run(argvCreate([
        '--root', root, '--branch', 'feature/x', '--repo', 'app', '--repo', 'gl',
        '--body-file', `app=${bodyApp}`, '--body-file', `gl=${bodyGl}`,
      ]), { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log), spawnFn });
    } catch (e) { error = e; }
    assert(error && error.code === 'IDENTITY_FAILED' && /workspace\.forge\.account/.test(error.message) && /GitHub-only/.test(error.message),
      `--create refuses, naming the account: ${error?.message}`);
    assert(!gitFn.calls.some((c) => c.intercepted), 'nothing was pushed — the GitHub repo least of all');
    assert(!log.some((e) => e.op === 'prCreate'), 'no PR was opened');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge with a tracker account gh cannot speak for stops before anything merges (gh:278)');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'work.txt'), 'done\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'feat: do the thing']);
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Body.\n');
    const log = [];
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`]),
      { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    const file = join(root, 'prs.json');
    writeFileSync(file, JSON.stringify(out));

    // The issue close runs as an account this machine's gh is not logged in
    // as: gh says so, and nothing merges with the issue left to close.
    const wsPath = join(root, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsPath, 'utf8'));
    ws.workspace.tracker = { type: 'github-issues', repo: 'acme/app', account: 'octo-wrok' };
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));

    const asked = [];
    const spawnFn = (cmd, argsArr) => {
      asked.push([cmd, ...argsArr].join(' '));
      return { status: 1, stdout: '', stderr: 'not logged in to github.com as octo-wrok' };
    };
    const mergeLog = [];
    let error = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--work-item', 'gh:9'],
        { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(mergeLog), trackerFactory: fakeTrackerFactory(mergeLog), spawnFn });
    } catch (e) { error = e; }
    assert(error && error.code === 'IDENTITY_FAILED'
      && error.message === "workspace.tracker.account: token command 'gh' failed with exit 1: not logged in to github.com as octo-wrok"
        + ' — the gh CLI must be installed, be version 2.40 or later, and be logged in to octo-wrok',
    `--merge refuses with gh's own error, naming the setting and what gh has to be: ${error?.message}`);
    assertEq(asked, ['gh auth token --user octo-wrok'], 'the account was asked for by name, and nothing was switched');
    assert(!mergeLog.some((e) => e.op === 'prMerge'), 'no PR was merged, so the task is not left half-done');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --create under operations "all" with a token command that fails: nothing is pushed (gh:281)');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' }, { launcherOrigin: 'forge' });
  try {
    // The command mints a token on its first run and fails on every later
    // one: the first repo's push token comes out, the second's does not. The
    // preflight is taken out of the way so that only the push's own mint can
    // be what stops the run.
    const mints = join(root, 'mints');
    setWriteIdentity(root, 'forge', { tokenCommand: tokenCommandCounting(mints, 1), operations: 'all' });
    addTaskCommit(root, 'app', 'feature/x');
    addTaskCommit(root, '.', 'feature/x');
    const bodyApp = join(root, 'body-app.md');
    const bodyWs = join(root, 'body-ws.md');
    writeFileSync(bodyApp, 'Body.\n');
    writeFileSync(bodyWs, 'Body.\n');

    const log = [];
    const gitFn = gitWith([pushOk]);
    let error = null;
    try {
      await run(argvCreate([
        '--root', root, '--branch', 'feature/x', '--repo', 'app', '--repo', '.',
        '--body-file', `app=${bodyApp}`, '--body-file', `.=${bodyWs}`,
      ]), { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log), identityPreflight: () => {} });
    } catch (e) { error = e; }
    assert(error && error.code === 'IDENTITY_FAILED' && /^workspace\.forge\.writeIdentity: token command '.+' failed with exit 5: key rotated$/.test(error.message),
      `--create refuses with the push's own mint error, naming the setting: ${error?.message}`);
    assert(!gitFn.calls.some((c) => c.intercepted), 'nothing was pushed — the first repo least of all, though its token minted');
    assert(!log.some((e) => e.op === 'prCreate'), 'no PR was opened');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --create under a tracker identity of "all": the closing line is still built from a string (gh:281)');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    // The real GitHub tracker over a mocked gh and token command. Under
    // "all" getIssue runs as the identity; issueRef, a formatter task-pr.mjs
    // reads on the spot for the closing line, has to keep answering with a
    // string rather than a Promise.
    const issue = JSON.stringify({
      number: 163, title: 'The issue title', state: 'open', assignees: [], labels: [], url: 'https://tracker.example/163',
    });
    const ghCalls = [];
    const spawnFn = (cmd, args, opts = {}) => {
      if (cmd === 'mint-token') return { status: 0, stdout: 'tok-tracker\n', stderr: '' };
      const key = `${cmd} ${args.join(' ')}`;
      ghCalls.push({ key, token: opts.env?.GH_TOKEN ?? null });
      if (cmd === 'gh' && args[1] === 'view') return { status: 0, stdout: issue, stderr: '' };
      return { status: 1, stdout: '', stderr: `unexpected call: ${key}` };
    };
    setWriteIdentity(root, 'tracker', { tokenCommand: ['mint-token'], operations: 'all' });
    addTaskCommit(root, 'app', 'feature/x');
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Body.\n');

    const log = [];
    await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--work-item', 'gh:163', '--repo', 'app', '--body-file', `app=${bodyFile}`,
    ]), { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: (config) => createTracker(config, { spawnFn }) });

    const create = log.find((e) => e.op === 'prCreate');
    assertEq([create.title, create.body], ['The issue title', 'Body.\n\nCloses acme/tracker#163\n'],
      'the title and the closing line come from the issue, as strings');
    assert(ghCalls.length === 1 && ghCalls[0].key.startsWith('gh issue view 163 --repo acme/tracker ') && ghCalls[0].token === 'tok-tracker',
      `the one gh call, getIssue, ran as the identity and the formatter made none: ${JSON.stringify(ghCalls)}`);
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge with a failing tracker writeIdentity stops before anything merges (gh:254)');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'work.txt'), 'done\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'feat: do the thing']);
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Body.\n');
    const log = [];
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`]),
      { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    const file = join(root, 'prs.json');
    writeFileSync(file, JSON.stringify(out));

    // The issue close runs under a tracker identity whose command fails.
    const wsPath = join(root, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsPath, 'utf8'));
    ws.workspace.tracker = { type: 'github-issues', repo: 'acme/app', ...(ws.workspace.tracker ?? {}), writeIdentity: {
      tokenCommand: [process.execPath, '-e', 'process.exit(4)'],
    } };
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));

    const mergeLog = [];
    let error = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--work-item', 'gh:9'],
        { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(mergeLog), trackerFactory: fakeTrackerFactory(mergeLog) });
    } catch (e) { error = e; }
    assert(error && error.code === 'IDENTITY_FAILED' && /^workspace\.tracker\.writeIdentity: token command '.+' failed with exit 4$/.test(error.message),
      `--merge refuses with the token command's error, naming the setting: ${error?.message}`);
    assert(!mergeLog.some((e) => e.op === 'prMerge'), 'no PR was merged, so the task is not left half-done');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --create cross-repo ref: the closing line names the tracker repo');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'work.txt'), 'done\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'feat: do the thing']);
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n\n## Verification\n- tests\n');

    const log = [];
    await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--work-item', 'gh:163',
      '--repo', 'app', '--body-file', `app=${bodyFile}`,
    ]), { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log, { repo: 'acme/tracker' }) });

    const create = log.find((e) => e.op === 'prCreate');
    assert(create.body.endsWith('Closes acme/tracker#163\n'), `cross-repo closing line: ${JSON.stringify(create.body)}`);
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --create cross-forge: the closing line carries the issue URL, not an unresolvable reference');
{
  // GitHub tracker + GitLab repo: `owner/repo#N` cannot resolve on GitLab,
  // and github-issues has no issueUrl — the line falls back to Refs with
  // the URL getIssue returned.
  const gh = makeLauncher({ app: 'git@gitlab.com:group/sub/app.git' }, {
    tracker: { type: 'github-issues', repo: 'acme/tracker' }, forge: { type: 'gitlab' },
  });
  try {
    const wt = createTaskWorktree(gh.root, { repo: 'app', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'work.txt'), 'done\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'feat: do the thing']);
    const bodyFile = join(gh.root, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n');
    const log = [];
    await run(argvCreate(['--root', gh.root, '--branch', 'feature/x', '--work-item', 'gh:163',
      '--repo', 'app', '--body-file', `app=${bodyFile}`]),
      { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log, { repo: 'acme/tracker' }) });
    const create = log.find((e) => e.op === 'prCreate');
    assert(create.body.endsWith('Refs https://tracker.example/gh/163\n'),
      `cross-forge fallback line: ${JSON.stringify(create.body)}`);
  } finally { clean(gh.root); gh.bares.forEach(clean); }

  // GitLab tracker + GitHub repo: the gitlab-issues adapter mints URLs
  // (issueUrl), so the same situation still closes — by URL.
  const gl = makeLauncher({ app: 'git@github.com:acme/app.git' }, {
    tracker: { type: 'gitlab-issues', repo: 'group/tracker' },
  });
  try {
    const wt = createTaskWorktree(gl.root, { repo: 'app', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'work.txt'), 'done\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'feat: do the thing']);
    const bodyFile = join(gl.root, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n');
    const log = [];
    await run(argvCreate(['--root', gl.root, '--branch', 'feature/x', '--work-item', 'gl:7',
      '--repo', 'app', '--body-file', `app=${bodyFile}`]),
      { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log, { repo: 'group/tracker', issueUrl: true }) });
    const create = log.find((e) => e.op === 'prCreate');
    assert(create.body.endsWith('Closes https://tracker.example/gl/7\n'),
      `cross-forge URL close line: ${JSON.stringify(create.body)}`);
  } finally { clean(gl.root); gl.bares.forEach(clean); }
}

console.log('# --create without a work item: title is the first commit subject');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'work.txt'), 'done\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'feat: first commit']);
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'chore: second commit']);
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n');

    const log = [];
    await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`,
    ]), { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });

    const create = log.find((e) => e.op === 'prCreate');
    assertEq(create.title, 'feat: first commit', 'title is the earliest commit subject');
    assert(!create.body.includes('Closes'), 'no closing line without a work item');
    assert(!log.some((e) => e.op === 'getIssue'), 'no issue fetched without a work item');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# an empty branch is skipped: no push, no PR, no body file needed');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git', idle: null });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'work.txt'), 'done\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'feat: do the thing']);
    createTaskWorktree(root, { repo: 'idle', branch: 'feature/x' }); // 0 commits over origin/main
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n');

    const log = [];
    const gitFn = gitWith([pushOk]);
    const out = await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--repo', 'app', '--repo', 'idle', '--body-file', `app=${bodyFile}`,
    ]), { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });

    assertEq(out.empty, ['idle'], 'the idle repo is reported empty');
    assertEq(out.prs.map((p) => p.repo), ['app'], 'only the repo with commits gets a PR');
    const pushes = gitFn.calls.filter((c) => c.args.includes('push'));
    assertEq(pushes.length, 1, 'one push — the empty branch is never pushed');
    assert(pushes[0].args.join(' ').includes(join('repos', 'app')), 'the push came from the app worktree');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a non-forge origin stops before anything is pushed, suggesting the override');
{
  const { root, bares } = makeLauncher({ app: null }); // origin stays the local bare path
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: do the thing']);
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n');

    const log = [];
    const gitFn = gitWith([pushOk]);
    await rejects(
      () => run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`]),
        { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) }),
      'non-forge origin errors',
      'Set repos.app.merge to "local"',
    );
    assertEq(gitFn.calls.filter((c) => c.args.includes('push')).length, 0, 'nothing was pushed');
    assertEq(log.filter((e) => e.op === 'prCreate').length, 0, 'no PR was created');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a missing body file errors before anything is pushed');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: do the thing']);
    const gitFn = gitWith([pushOk]);
    const log = [];
    await rejects(
      () => run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${join(root, 'nope.md')}`]),
        { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) }),
      'absent body file errors',
      'body file not found',
    );
    assertEq(gitFn.calls.filter((c) => c.args.includes('push')).length, 0, 'nothing was pushed');

    await rejects(
      () => run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app']),
        { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) }),
      'missing --body-file flag errors',
      'no --body-file',
    );
    assertEq(gitFn.calls.filter((c) => c.args.includes('push')).length, 0, 'still nothing pushed');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# workspace.forge: false refuses before pushing');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' }, { forge: false });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: do the thing']);
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n');
    const gitFn = gitWith([pushOk]);
    await rejects(
      () => run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`]), { gitFn }),
      'disabled forge errors',
      'forge operations are disabled',
    );
    assertEq(gitFn.calls.filter((c) => c.args.includes('push')).length, 0, 'nothing was pushed');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a non-fast-forward push asks for --force-with-lease, never forces');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: do the thing']);
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n');
    const log = [];
    await rejects(
      () => run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`]),
        { gitFn: gitWith([pushNonFF]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) }),
      'non-fast-forward push errors',
      '--force-with-lease',
    );
    assertEq(log.filter((e) => e.op === 'prCreate').length, 0, 'no PR after a failed push');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# the workspace repo (".") rides the same path as a project repo');
{
  // A launcher that is itself a git repo with a forge-shaped origin.
  const root = mkdtempSync(join(tmpdir(), 'task-pr-ws-'));
  const bare = mkdtempSync(join(tmpdir(), 'task-pr-ws-origin-'));
  try {
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({
      workspace: { name: 'fixture', forge: { type: 'github' }, tracker: { type: 'github-issues', repo: 'acme/tracker' } },
      repos: {},
    }, null, 2));
    git(root, ['init', '-q', '-b', 'main']);
    writeFileSync(join(root, '.gitignore'), '.claude/worktrees/\nrepos\n');
    writeFileSync(join(root, 'README.md'), '# launcher\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'init']);
    git(root, ['init', '-q', '--bare', join(bare, 'origin.git')]);
    git(root, ['remote', 'add', 'origin', join(bare, 'origin.git')]);
    git(root, ['push', '-q', 'origin', 'main']);
    git(root, ['remote', 'set-url', 'origin', 'git@github.com:acme/workspace.git']);

    const wt = createTaskWorktree(root, { repo: '.', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'ctx.md'), 'context\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'context: promote thinking']);
    const bodyFile = join(root, 'body-ws.md');
    writeFileSync(bodyFile, 'Promotions.\n');

    const log = [];
    const out = await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--work-item', 'gh:163',
      '--repo', '.', '--body-file', `.=${bodyFile}`,
    ]), { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log, { repo: 'acme/tracker' }) });

    assertEq(out.prs.length, 1, 'one workspace PR');
    assertEq([out.prs[0].repo, out.prs[0].owner, out.prs[0].name, out.prs[0].isWorkspace],
      ['.', 'acme', 'workspace', true], 'workspace PR entry is flagged isWorkspace');
    assert(log.find((e) => e.op === 'prCreate').repo === 'acme/workspace', 'the forge aimed at the workspace worktree own origin');
  } finally { clean(root); clean(bare); }
}

console.log('# a no-origin launcher on master merges "." against master, not a phantom main');
{
  const root = mkdtempSync(join(tmpdir(), 'task-pr-ws-'));
  // The workspace repo merges in the launcher itself, which must sit clean —
  // so the PRs file lives outside it.
  const scratch = mkdtempSync(join(tmpdir(), 'task-pr-ws-scratch-'));
  try {
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({
      workspace: { name: 'fixture', forge: { type: 'github' }, tracker: { type: 'github-issues', repo: 'acme/tracker' } },
      repos: {},
    }, null, 2));
    writeFileSync(join(root, '.gitignore'), '.claude/worktrees/\nrepos\n');
    git(root, ['init', '-q', '-b', 'master']);
    writeFileSync(join(root, 'README.md'), '# launcher\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'init']);

    const wt = createTaskWorktree(root, { repo: '.', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'ctx.md'), 'context\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'context: promote thinking']);

    const log = [];
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', '.']),
      { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.prs[0].base, 'master', "the local entry's base is the launcher's own master");

    const gitFn = gitWith();
    const merged = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(scratch, out.prs), '--work-item', 'gh:173'],
      { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(merged.merged, [{ repo: '.', mode: 'local', branch: 'feature/x', base: 'master' }], 'merged against master');
    assertEq(git(root, ['log', '-1', '--format=%s']).trim(), 'context: promote thinking', 'the launcher master fast-forwarded');
    assertEq(merged.pullSkipped, 'workspace merged locally', 'the pull is skipped — the work is already in the launcher');
  } finally { clean(root); clean(scratch); }
}

console.log('# an all-local task: create records local entries, merge fast-forwards the source clones');
{
  const { root, bares } = makeLauncher({ app: 'none', idle: 'none' });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    writeFileSync(join(wt.path, 'work.txt'), 'done\n');
    git(wt.path, ['add', '-A']);
    git(wt.path, ['commit', '-q', '-m', 'feat: do the thing']);
    createTaskWorktree(root, { repo: 'idle', branch: 'feature/x' }); // 0 commits over main
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Accepted but ignored for a local repo.\n');

    const log = [];
    const gitFn = gitWith();
    const out = await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--work-item', 'gh:173', '--repo', 'app', '--repo', 'idle',
      '--body-file', `app=${bodyFile}`, // optional for a local repo — ignored
    ]), { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });

    assertEq(out.empty, ['idle'], 'the idle repo is reported empty');
    assertEq(out.pushed, [], 'nothing was pushed');
    assertEq(out.prs, [{
      repo: 'app', mode: 'local', branch: 'feature/x', base: 'main',
      worktree: taskWorktreePath(root, 'app', 'feature/x'), commits: 1, mergeApproval: 'ask',
    }], 'a local entry is recorded instead of a PR');
    assertEq(log.filter((e) => e.op.startsWith('pr')).length, 0, 'the forge was never consulted');
    assertEq(gitFn.calls.filter((c) => c.args.includes('push')).length, 0, 'no push was attempted');

    const file = prsFile(root, out.prs);
    const deps = { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) };
    const merged = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--work-item', 'gh:173'], deps);
    assertEq(merged.merged, [{ repo: 'app', mode: 'local', branch: 'feature/x', base: 'main' }], 'the local merge is reported');
    assertEq(log.filter((e) => e.op === 'prChecks').length, 0, 'a local entry never reads checks');
    assertEq(git(join(root, 'repos', 'app'), ['log', '-1', '--format=%s']).trim(), 'feat: do the thing', "the source clone's main fast-forwarded to the task branch");
    assertEq(merged.closed, 'gh:173', 'the issue closed with the tracker configured');

    // Re-runnable: the branch is now an ancestor of main, so it counts as
    // merged and nothing errors or merges twice.
    const again = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--work-item', 'gh:173'], deps);
    assertEq(again.merged.map((m) => m.repo), ['app'], 'a re-run counts the merged branch as done');
    assertEq(git(join(root, 'repos', 'app'), ['log', '-1', '--format=%s']).trim(), 'feat: do the thing', 'the re-run merged nothing new');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a mixed task: local entries and forge PRs, projects first, workspace last');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git', lone: 'none' });
  // The workspace repo merges in the launcher itself, which must sit clean —
  // so every scratch file lives outside the launcher.
  const scratch = mkdtempSync(join(tmpdir(), 'task-pr-mixed-'));
  try {
    // The launcher has no origin, so the workspace repo (".") is local too.
    const wts = {};
    for (const repo of ['app', 'lone', '.']) {
      wts[repo] = createTaskWorktree(root, { repo, branch: 'feature/x' });
      writeFileSync(join(wts[repo].path, `${repo === '.' ? 'ctx' : 'work'}.txt`), 'done\n');
      git(wts[repo].path, ['add', '-A']);
      git(wts[repo].path, ['commit', '-q', '-m', `feat: ${repo}`]);
    }
    const bodyFile = join(scratch, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n');

    const log = [];
    const out = await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--work-item', 'gh:173',
      '--repo', 'app', '--repo', 'lone', '--repo', '.', '--body-file', `app=${bodyFile}`,
    ]), { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });

    assertEq(out.prs.map((p) => [p.repo, p.mode]), [['lone', 'local'], ['.', 'local'], ['app', 'forge']], 'both entry kinds ride the same list');
    assertEq(out.pushed, ['app'], 'only the forge repo was pushed');
    assertEq(log.filter((e) => e.op === 'prCreate').length, 1, 'one PR for the one forge repo');

    const file = prsFile(scratch, out.prs);
    const gitFn = gitWith([pushOk]);
    const merged = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--work-item', 'gh:173'],
      { gitFn, forgeFactory: fakeForgeFactory(log, { mergedIds: ['acme/app#101'] }), trackerFactory: fakeTrackerFactory(log) });

    assertEq(merged.merged.map((m) => [m.repo, m.mode]), [['lone', 'local'], ['app', 'forge'], ['.', 'local']], 'projects merged first, the workspace last');
    assertEq(git(join(root, 'repos', 'lone'), ['log', '-1', '--format=%s']).trim(), 'feat: lone', "lone's source clone fast-forwarded");
    assertEq(git(root, ['log', '-1', '--format=%s']).trim(), 'feat: .', 'the launcher itself fast-forwarded for the local "." merge');
    assertEq(merged.pullSkipped, 'workspace merged locally', 'the pull is skipped — the launcher already has the work');
    assertEq(gitFn.calls.filter((c) => c.args.includes('pull')).length, 0, 'no pull was attempted');
    assertEq(log.find((e) => e.op === 'closeIssue').comment,
      'Merged: lone feature/x->main https://github.com/acme/app/pull/101 . feature/x->main',
      'the close comment names local branches and PR URLs alike');
    // Order in the git stream too: the project's local merge strictly
    // before the workspace repo's.
    const loneMergeAt = gitFn.calls.findIndex((c) => c.args.includes('merge') && c.args.join(' ').includes(join('repos', 'lone')));
    const wsMergeAt = gitFn.calls.findIndex((c) => c.args.includes('merge') && c.args.includes(root) && !c.args.join(' ').includes(join('repos', 'lone')));
    assert(loneMergeAt >= 0 && wsMergeAt >= 0 && loneMergeAt < wsMergeAt, 'the project local merge preceded the workspace merge');
  } finally { clean(root); bares.forEach(clean); clean(scratch); }
}

console.log('# a local merge that is not fast-forwardable stops and says to rebase');
{
  const { root, bares } = makeLauncher({ app: 'none' });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: branch work']);
    // Diverge the source clone's main after the branch was cut.
    writeFileSync(join(root, 'repos', 'app', 'main.txt'), 'moved on\n');
    git(join(root, 'repos', 'app'), ['add', '-A']);
    git(join(root, 'repos', 'app'), ['commit', '-q', '-m', 'main moved on']);

    const log = [];
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app']),
      { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    const deps = { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) };
    await rejects(
      () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, out.prs), '--work-item', 'gh:173'], deps),
      'a diverged local merge errors',
      'rebase the task branch onto main',
    );
    assertEq(git(join(root, 'repos', 'app'), ['log', '-1', '--format=%s']).trim(), 'main moved on', 'main was left where it was');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a local merge refuses a dirty source clone or one off its default branch');
{
  const { root, bares } = makeLauncher({ app: 'none' });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: do the thing']);
    const log = [];
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app']),
      { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    const deps = { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) };

    writeFileSync(join(root, 'repos', 'app', 'loose.txt'), 'uncommitted\n');
    await rejects(
      () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, out.prs)], deps),
      'a dirty source clone errors',
      'uncommitted changes',
    );
    rmSync(join(root, 'repos', 'app', 'loose.txt'));

    git(join(root, 'repos', 'app'), ['checkout', '-q', '-b', 'side-branch']);
    await rejects(
      () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, out.prs)], deps),
      'a source clone off its default branch errors',
      'not main',
    );
    assertEq(git(join(root, 'repos', 'app'), ['log', '-1', '--format=%s']).trim(), 'init', 'nothing merged by either refusal');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# without a tracker: no issue read, nothing closed, the JSON says why');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' }, { tracker: null });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: first commit']);
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n');

    const log = [];
    const out = await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--work-item', 'gh:173', '--repo', 'app', '--body-file', `app=${bodyFile}`,
    ]), { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(log.find((e) => e.op === 'prCreate').title, 'feat: first commit', 'the title fell back to the first commit subject');
    assert(!log.find((e) => e.op === 'prCreate').body.includes('Closes'), 'no closing line without a tracker');

    const merged = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, out.prs), '--work-item', 'gh:173'],
      { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(merged.closed, null, 'nothing was closed');
    assertEq(merged.closeSkipped, 'no tracker configured', 'the skip is reported in the JSON');
    assertEq(log.filter((e) => e.op === 'closeIssue').length, 0, 'no close call was made');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --chat resolves the task repos from the chat record');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git', api: 'git@github.com:acme/api.git' });
  try {
    for (const repo of ['app', 'api']) {
      const wt = createTaskWorktree(root, { repo, branch: 'feature/x' });
      git(wt.path, ['commit', '-q', '--allow-empty', '-m', `feat: ${repo}`]);
    }
    writeFileSync(join(root, 'a.md'), 'Summary a.\n');
    writeFileSync(join(root, 'b.md'), 'Summary b.\n');
    reconcile(root, { sessionId: 'sid-1', name: 'worker' });
    addTask(root, 'worker', { workItem: 'gh:163', branch: 'feature/x', repo: 'app' });
    addTask(root, 'worker', { workItem: 'gh:163', branch: 'feature/x', repo: 'api' });
    addTask(root, 'worker', { workItem: 'gh:9', branch: 'feature/other', repo: 'app' });

    const log = [];
    const out = await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--chat', 'worker',
      '--body-file', `app=${join(root, 'a.md')}`, '--body-file', `api=${join(root, 'b.md')}`,
    ]), { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.prs.map((p) => p.repo).sort(), ['api', 'app'], 'both entries for the branch became PRs');

    await rejects(
      () => run(argvCreate(['--root', root, '--branch', 'feature/none', '--chat', 'worker']),
        { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) }),
      'a branch with no record entries errors',
      'no task entries',
    );
  } finally { clean(root); bares.forEach(clean); }
}

// A --merge input file shaped like --create's output.
function prsFile(dir, prs) {
  const p = join(dir, `prs-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, JSON.stringify({ prs, empty: [] }));
  return p;
}

// The "repo: url" entries of a merge-stopped error's Still-open clause and
// of its Not-confirmed clause (gh:310), parsed out so tests compare the
// lists exactly — a substring check against a URL is what CodeQL's
// incomplete-url-substring-sanitization flags. A clause ends where the
// next one begins.
function clauseOf(err, label, until) {
  const after = err?.message.split(`${label}: `)[1];
  if (after === undefined) return [];
  const end = Math.min(...until.map((text) => after.indexOf(text)).filter((at) => at >= 0));
  return (Number.isFinite(end) ? after.slice(0, end) : after).split(', ').filter(Boolean);
}
const stillOpenFrom = (err) => clauseOf(err, 'Still open', ['. Not confirmed: ', '. The workspace repo']);
const notConfirmedFrom = (err) => clauseOf(err, 'Not confirmed', ['. The workspace repo']);

console.log('# --merge: projects first, workspace last, then pull and close');
{
  // launcherOrigin: true — the launcher tracks its origin, so the post-merge
  // pull has an upstream to pull from.
  const { root, bares } = makeLauncher({}, { launcherOrigin: true });
  try {
    const log = [];
    const gitFn = gitWith([pullOk]);
    const prs = [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
      { repo: '.', owner: 'acme', name: 'workspace', number: 2, id: 'acme/workspace#2', url: 'https://github.com/acme/workspace/pull/2', isWorkspace: true },
    ];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:163'],
      { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });

    const merges = log.filter((e) => e.op === 'prMerge');
    assertEq(merges.map((m) => m.repo), ['acme/app', 'acme/workspace'], 'project PR merged before the workspace PR');
    assertEq(merges.every((m) => m.strategy === 'squash' && m.deleteBranch === true), true, 'squash + delete branch');
    assertEq(out.merged.map((m) => m.repo), ['app', '.'], 'merged list reported');
    assertEq(out.closed, 'gh:163', 'issue closed');
    assertEq(log.find((e) => e.op === 'closeIssue').comment,
      'Merged: https://github.com/acme/app/pull/1 https://github.com/acme/workspace/pull/2',
      'close comment names the merged URLs');
    // The pull's exact command has its own test (gh:303); this one is about
    // order: the pull comes after the merges.
    const pull = gitFn.calls.find((c) => c.args.includes('pull'));
    assert(pull && pull.args.includes('--ff-only'), 'launcher pulled --ff-only after the merges');
    assert(log.findIndex((e) => e.op === 'closeIssue') > log.findIndex((e) => e.op === 'prMerge'), 'close happened after the merges');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge without a work item closes nothing');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const prs = [{ repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'u1', isWorkspace: false }];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs)],
      { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.closed, null, 'nothing closed');
    assertEq(log.filter((e) => e.op === 'closeIssue').length, 0, 'no close call made');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a failed project merge leaves the workspace PR open and stops');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const gitFn = gitWith([pullOk]);
    const prs = [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
      { repo: 'api', owner: 'acme', name: 'api', number: 2, id: 'acme/api#2', url: 'https://github.com/acme/api/pull/2', isWorkspace: false },
      { repo: '.', owner: 'acme', name: 'workspace', number: 3, id: 'acme/workspace#3', url: 'https://github.com/acme/workspace/pull/3', isWorkspace: true },
    ];
    await rejects(
      () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:163'],
        { gitFn, forgeFactory: fakeForgeFactory(log, { failMergeIds: ['acme/api#2'] }), trackerFactory: fakeTrackerFactory(log) }),
      'failed merge errors',
      'Still open',
    );
    const merges = log.filter((e) => e.op === 'prMerge').map((m) => m.repo);
    assertEq(merges, ['acme/app'], 'the PRs before the failure merged, nothing after');
    assertEq(gitFn.calls.filter((c) => c.args.includes('pull')).length, 0, 'no pull after a failure');
    assertEq(log.filter((e) => e.op === 'closeIssue').length, 0, 'no issue close after a failure');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a failed workspace merge still reports the PRs left open');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const prs = [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
      { repo: '.', owner: 'acme', name: 'workspace', number: 3, id: 'acme/workspace#3', url: 'https://github.com/acme/workspace/pull/3', isWorkspace: true },
    ];
    let err = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs)],
        { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log, { failMergeIds: ['acme/workspace#3'] }), trackerFactory: fakeTrackerFactory(log) });
    } catch (e) { err = e; }
    assert(err && /merge stopped/.test(err.message), `failed workspace merge errors: ${err?.message}`);
    assertEq(stillOpenFrom(err), ['.: https://github.com/acme/workspace/pull/3'],
      'the workspace PR is reported as still open');
    assertEq(log.filter((e) => e.op === 'prMerge').length, 1, 'only the project PR merged');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a merge the forge never confirmed is reported as not confirmed, never as still open (gh:310)');
{
  // A merge call that got a 5xx, behind a PR that could not be re-read:
  // nobody knows whether it merged. The error cannot list that PR as still
  // open — that would be a claim — so it has a clause of its own. The
  // workspace PR, never offered a merge, is still open and is listed as
  // before; the project PRs ahead of the unconfirmed one merged.
  const { root, bares } = makeLauncher({});
  try {
    const prs = [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
      { repo: 'api', owner: 'acme', name: 'api', number: 2, id: 'acme/api#2', url: 'https://github.com/acme/api/pull/2', isWorkspace: false },
      { repo: '.', owner: 'acme', name: 'workspace', number: 3, id: 'acme/workspace#3', url: 'https://github.com/acme/workspace/pull/3', isWorkspace: true },
    ];
    const log = [];
    const attempts = [];
    const gitFn = gitWith([pullOk]);
    // The fake logs a merge it carried out, so the attempts are counted
    // around it.
    const counting = (forgeFactory) => (config) => {
      const forge = forgeFactory(config);
      return { ...forge, prMerge: (input) => { attempts.push(config.repo); return forge.prMerge(input); } };
    };
    let err = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:310'],
        { gitFn, forgeFactory: counting(fakeForgeFactory(log, { unconfirmedMergeIds: ['acme/api#2'] })), trackerFactory: fakeTrackerFactory(log) });
    } catch (e) { err = e; }
    assert(err && /merge stopped/.test(err.message), `an unconfirmed merge stops the run: ${err?.message}`);
    assert(/Merge not confirmed for acme\/api#2/.test(err.message) && /Re-running is safe/.test(err.message),
      `the failure itself says what is unknown and that a re-run is safe: ${err?.message}`);
    assertEq(stillOpenFrom(err), ['.: https://github.com/acme/workspace/pull/3'],
      'only the workspace PR, which was never offered a merge, is still open');
    assertEq(notConfirmedFrom(err), ['api: https://github.com/acme/api/pull/2'], 'the unconfirmed PR is listed under Not confirmed');
    assertEq(attempts, ['acme/app', 'acme/api'], 'the project PRs were attempted in order; the workspace PR was not');
    assertEq(gitFn.calls.filter((c) => c.args.includes('pull')).length, 0, 'no pull after an unconfirmed merge');
    assertEq(log.filter((e) => e.op === 'closeIssue').length, 0, 'no issue close after an unconfirmed merge');

    // One of each: a rejected project PR and an unconfirmed one. Each is
    // listed under what is known of it.
    const mixedLog = [];
    err = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs)],
        { gitFn: gitWith(), forgeFactory: fakeForgeFactory(mixedLog, { failMergeIds: ['acme/app#1'], unconfirmedMergeIds: ['acme/api#2'] }), trackerFactory: fakeTrackerFactory(mixedLog) });
    } catch (e) { err = e; }
    assertEq(stillOpenFrom(err), ['app: https://github.com/acme/app/pull/1', '.: https://github.com/acme/workspace/pull/3'],
      `the rejected PR and the workspace PR are still open: ${err?.message}`);
    assertEq(notConfirmedFrom(err), ['api: https://github.com/acme/api/pull/2'], `the unconfirmed PR is not among them: ${err?.message}`);

    // Only the workspace PR unconfirmed, every project PR merged: nothing is
    // still open, and that clause is left out rather than printed empty.
    const loneLog = [];
    err = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:310'],
        { gitFn: gitWith(), forgeFactory: fakeForgeFactory(loneLog, { unconfirmedMergeIds: ['acme/workspace#3'] }), trackerFactory: fakeTrackerFactory(loneLog) });
    } catch (e) { err = e; }
    assertEq(stillOpenFrom(err), [], `nothing is claimed to be still open: ${err?.message}`);
    assert(!/Still open/.test(err.message), 'the Still-open clause is omitted');
    assertEq(notConfirmedFrom(err), ['.: https://github.com/acme/workspace/pull/3'], `the workspace PR is the one not confirmed: ${err?.message}`);
    assertEq(loneLog.filter((e) => e.op === 'closeIssue').length, 0, 'the issue stays open: the task is not known to be done');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a queued GitLab MR merge (glab exits 0, MR still open) stops the whole run — e2e');
{
  // The real gitlab adapter runs against a mocked glab: the project MR's
  // merge only queues behind a running pipeline (glab exits 0, the MR stays
  // OPEN), so --merge must stop before the workspace MR, close nothing, and
  // report both PRs as still open — the CLI exits non-zero on this
  // rejection.
  const { root, bares } = makeLauncher({});
  try {
    const mr = (n, repo, over = {}) => JSON.stringify({
      iid: n, title: 'The MR', state: 'opened', draft: false,
      source_branch: 'feature/x', target_branch: 'main',
      web_url: `https://gitlab.com/${repo}/-/merge_requests/${n}`,
      detailed_merge_status: 'ci_still_running', merged_at: null, has_conflicts: false,
      ...over,
    });
    const glabCalls = [];
    const spawnFn = (cmd, args) => {
      const key = args.join(' ');
      glabCalls.push(key);
      if (key === 'mr view 1 --repo acme/app --output json') return { status: 0, stdout: mr(1, 'acme/app'), stderr: '' };
      // The check gate reads the MR's head pipeline through glab api —
      // green, so the merge is attempted and the queue trap plays out.
      if (key === 'api projects/acme%2Fapp/merge_requests/1 --hostname gitlab.com') {
        return {
          status: 0,
          stdout: mr(1, 'acme/app', { head_pipeline: { id: 7, status: 'success', web_url: 'https://gitlab.com/acme/app/-/pipelines/7' } }),
          stderr: '',
        };
      }
      // The gate reads every not-yet-merged entry up front, the workspace
      // MR included — no pipeline there, so 'none' (its view reports no
      // created_at, keeping the young-'none' settle out of the test).
      if (key === 'api projects/acme%2Fworkspace/merge_requests/3 --hostname gitlab.com') {
        return { status: 0, stdout: mr(3, 'acme/workspace'), stderr: '' };
      }
      // The queued merge: glab exits 0, but the MR never landed.
      if (key === 'mr merge 1 --repo acme/app --yes --auto-merge=false --squash --remove-source-branch') {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (key === 'mr view 3 --repo acme/workspace --output json') return { status: 0, stdout: mr(3, 'acme/workspace'), stderr: '' };
      return { status: 1, stdout: '', stderr: `unexpected glab call: ${key}` };
    };
    const prs = [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app!1',
        url: 'https://gitlab.com/acme/app/-/merge_requests/1', isWorkspace: false, forge: 'gitlab' },
      { repo: '.', owner: 'acme', name: 'workspace', number: 3, id: 'acme/workspace!3',
        url: 'https://gitlab.com/acme/workspace/-/merge_requests/3', isWorkspace: true, forge: 'gitlab' },
    ];
    const log = [];
    let err = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:163'],
        { gitFn: gitWith(), forgeFactory: (config) => createGitlabAdapter(config, { spawnFn }), trackerFactory: fakeTrackerFactory(log) });
    } catch (e) { err = e; }
    assert(err && /queued, not applied/.test(err.message), `the queued merge stops the run: ${err?.message}`);
    assertEq(stillOpenFrom(err), [
      'app: https://gitlab.com/acme/app/-/merge_requests/1',
      '.: https://gitlab.com/acme/workspace/-/merge_requests/3',
    ], 'both PRs are listed as still open');
    assertEq(glabCalls.filter((c) => c.startsWith('mr merge')),
      ['mr merge 1 --repo acme/app --yes --auto-merge=false --squash --remove-source-branch'],
      'only the project MR merge was attempted — the workspace MR was never touched');
    assertEq(log.filter((e) => e.op === 'closeIssue').length, 0, 'the issue was not closed');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a merge GitHub answered with a 504 — and that landed — finishes the run: e2e through the real github adapter (gh:310)');
{
  // The reported case. GitHub answered the merge call with a 504 Gateway
  // Timeout, and the PR had merged: REST said so at once, while `gh pr view`
  // (GraphQL) went on saying OPEN for minutes — so each later run sent the
  // merge again, and read the next 504 as a failed merge. Every run exited 2
  // and skipped everything after the merge: the issue close, the launcher
  // pull, the report. Here the real adapter runs over a mocked gh, through
  // the real createForge: no forge is faked. The merge call fails with the
  // 504; REST says "not merged" once more, and then "merged" 2 s later.
  const { root, bares } = makeLauncher({}, { launcherOrigin: true });
  try {
    const pr = { number: 1, url: 'https://github.com/acme/app/pull/1' };
    const rest = (merged) => JSON.stringify({ ...pr, merged, base: { ref: 'main' }, head: { ref: 'feature/x', repo: { full_name: 'acme/app' } } });
    const VIEW = 'pr view 1 --repo acme/app --json number,url,state,title,mergeable,mergeStateStatus,reviewDecision,headRefName,baseRefName,isDraft,mergedAt,createdAt,updatedAt';
    const CHECKS = 'pr checks 1 --repo acme/app --json name,state,bucket,link';
    const READ = 'api repos/acme/app/pulls/1';
    const MERGE = 'pr merge 1 --repo acme/app --squash --delete-branch';
    const DELETE_REF = 'api --method DELETE repos/acme/app/git/refs/heads/feature/x';
    let restReads = 0;
    let asked = [];
    // Everything the run does, in the order it does it — gh, git and the
    // tracker alike — so an order can be asserted instead of assumed.
    const events = [];
    const spawnFn = (cmd, args) => {
      const key = args.join(' ');
      asked.push(key);
      if (key === VIEW) {
        events.push('gh pr view');
        // GraphQL, stale: OPEN throughout.
        return { status: 0, stdout: JSON.stringify({ ...pr, state: 'OPEN', baseRefName: 'main', createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z' }), stderr: '' };
      }
      if (key === CHECKS) {
        events.push('gh pr checks');
        return { status: 0, stdout: JSON.stringify([{ name: 'build', state: 'SUCCESS', bucket: 'pass', link: 'https://ci.example/build' }]), stderr: '' };
      }
      if (key === READ) {
        restReads += 1;
        const merged = restReads >= 3;
        events.push(`REST: ${merged ? 'merged' : 'not merged'}`);
        return { status: 0, stdout: rest(merged), stderr: '' };
      }
      if (key === MERGE) {
        events.push('gh pr merge');
        return { status: 1, stdout: '', stderr: 'gh: HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)' };
      }
      if (key === DELETE_REF) {
        events.push('gh DELETE ref');
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${key}` };
    };
    // Git runs for real with the pull intercepted, and the pull is what the
    // sequence needs placed.
    const pulling = gitWith([pullOk]);
    const gitFn = Object.assign((cmd, args, opts) => {
      if (args.includes('pull')) events.push('git pull');
      return pulling(cmd, args, opts);
    }, { calls: pulling.calls });
    const trackerLog = [];
    const trackerFactory = (config) => {
      const tracker = fakeTrackerFactory(trackerLog)(config);
      return { ...tracker, closeIssue: (id, options) => { events.push('tracker closeIssue'); return tracker.closeIssue(id, options); } };
    };
    const prs = [{ repo: 'app', owner: 'acme', name: 'app', id: 'acme/app#1', isWorkspace: false, ...pr }];
    const argv = ['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:310'];

    const sleeps = [];
    const out = await run(argv, { gitFn, spawnFn, trackerFactory, sleepFn: (ms) => { sleeps.push(ms); } });

    assertEq(out.merged, [{ repo: 'app', mode: 'forge', number: 1, url: pr.url }], 'the PR counts as merged');
    assertEq(out.closed, 'gh:310', 'the issue closed');
    assertEq(trackerLog.find((e) => e.op === 'closeIssue')?.comment, `Merged: ${pr.url}`, 'with its URL, as on any merge');
    assertEq(out.pullFailed, undefined, 'the launcher pull did not fail');
    assert(gitFn.calls.some((c) => c.args.includes('pull') && c.args.includes('--ff-only')), 'the launcher was pulled, as on success');
    assertEq(out.pullSkipped, undefined, 'no skip is reported for a pull that ran');
    assertEq(asked.filter((k) => k.startsWith('pr merge')), [MERGE], 'the merge was sent exactly once');
    assertEq(asked.filter((k) => k === READ).length, 3, 'read before the merge, then twice behind the 504');
    assert(asked.includes(DELETE_REF), 'the branch gh never got to delete was deleted');
    assertEq(sleeps, [2000], 'the one wait went through the injected sleepFn — nothing here waits for real');
    // One sequence for gh, git and the tracker: the close comes after the
    // PR was read merged, and after the pull.
    assertEq(events, [
      'gh pr view', 'gh pr checks', 'gh pr view',
      'REST: not merged', 'gh pr merge', 'REST: not merged', 'REST: merged', 'gh DELETE ref',
      'git pull', 'tracker closeIssue',
    ], 'the run read, merged once, read the PR merged, deleted the branch, pulled, and only then closed');

    // A re-run while GraphQL is still stale: REST says merged at the first
    // read, so no merge is sent at all — the re-run that used to send the
    // merge again.
    asked = [];
    events.length = 0;
    const againSleeps = [];
    const again = await run(argv, { gitFn, spawnFn, trackerFactory, sleepFn: (ms) => { againSleeps.push(ms); } });
    assertEq(asked.filter((k) => k.startsWith('pr merge')), [], 'the re-run sent no merge');
    assertEq(asked.filter((k) => k === READ).length, 1, 'it read the PR once, and stopped there');
    assertEq([again.merged, againSleeps], [[{ repo: 'app', mode: 'forge', number: 1, url: pr.url }], []], 'and reported the PR merged, without waiting');
    assertEq(events, [
      'gh pr view', 'gh pr checks', 'gh pr view', 'REST: merged', 'git pull', 'tracker closeIssue',
    ], 'the re-run read the PR merged, sent no merge, deleted nothing, and went on to pull and close');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a merge GitLab answered with a 502 — and that landed — finishes the run: e2e through the real gitlab adapter (gh:310)');
{
  // GitLab's server merges the MR, and the gateway answers 502. `glab mr
  // view` reads REST, so the view behind the 502 says MERGED at once.
  const { root, bares } = makeLauncher({});
  try {
    const mr = (n, repo, over = {}) => JSON.stringify({
      iid: n, title: 'The MR', state: 'opened', draft: false,
      source_branch: 'feature/x', target_branch: 'main',
      web_url: `https://gitlab.com/${repo}/-/merge_requests/${n}`,
      detailed_merge_status: 'mergeable', merged_at: null, has_conflicts: false,
      ...over,
    });
    let views = 0;
    const glabCalls = [];
    const sleepFn = async () => {};
    const spawnFn = (cmd, args) => {
      const key = args.join(' ');
      glabCalls.push(key);
      if (key === 'mr view 1 --repo acme/app --output json') {
        // Viewed by the run for its state and again after the CI gate, by
        // prMerge before the merge, and behind the 502: merged from the
        // fourth view on.
        views += 1;
        return { status: 0, stdout: mr(1, 'acme/app', views >= 4 ? { state: 'merged', merged_at: '2026-12-01T00:00:00Z' } : {}), stderr: '' };
      }
      if (key === 'api projects/acme%2Fapp/merge_requests/1 --hostname gitlab.com') {
        return { status: 0, stdout: mr(1, 'acme/app', { head_pipeline: { id: 7, status: 'success', web_url: 'https://gitlab.com/acme/app/-/pipelines/7' } }), stderr: '' };
      }
      if (key === 'mr merge 1 --repo acme/app --yes --auto-merge=false --squash --remove-source-branch') {
        return { status: 1, stdout: '', stderr: 'glab: 502 Bad Gateway (HTTP 502)' };
      }
      return { status: 1, stdout: '', stderr: `unexpected glab call: ${key}` };
    };
    const prs = [{ repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app!1',
      url: 'https://gitlab.com/acme/app/-/merge_requests/1', isWorkspace: false, forge: 'gitlab' }];
    const log = [];
    const gitFn = gitWith([pullOk]);
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gl:310'],
      { gitFn, spawnFn, sleepFn, trackerFactory: fakeTrackerFactory(log), forgeFactory: (config) => createGitlabAdapter(config, { spawnFn, sleepFn }) });

    assertEq(out.merged, [{ repo: 'app', mode: 'forge', number: 1, url: 'https://gitlab.com/acme/app/-/merge_requests/1' }], 'the MR counts as merged');
    assertEq(out.closed, 'gl:310', 'the issue closed');
    assertEq(out.pullFailed, undefined, 'no pull failed');
    // This launcher has no origin, so its workspace repo is local: no forge
    // merge happened that a pull could fetch. The pull is skipped with the
    // same reason as on any successful merge.
    assertEq(out.pullSkipped, 'workspace repo is local', 'the launcher pull is skipped exactly as it is on success');
    assertEq(glabCalls.filter((c) => c.startsWith('mr merge')),
      ['mr merge 1 --repo acme/app --yes --auto-merge=false --squash --remove-source-branch'], 'the merge was sent exactly once');
    assertEq(views, 4, 'the MR was viewed for its state, after the gate, before the merge, and behind the 502');
    assertEq(glabCalls.filter((c) => !c.startsWith('mr view') && !c.startsWith('mr merge') && !c.startsWith('api projects')),
      [], "no branch deletion of the adapter's own: the server removed the source branch");
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a missing task worktree refuses up front');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    await rejects(
      () => run(argvCreate(['--root', root, '--branch', 'feature/never', '--repo', 'app']),
        { gitFn: gitWith(), forgeFactory: fakeForgeFactory([]), trackerFactory: fakeTrackerFactory([]) }),
      'missing worktree errors',
      'no task worktree',
    );
  } finally { clean(root); bares.forEach(clean); }
}

// The shape /migrate-sessions finishes: a legacy session's branch, checked
// out in a worktree of the workspace repo at work-sessions/{name}/workspace
// and in nested worktrees of the project repos under it — none of them at
// the task worktree path --create derives from the branch. `lone` has no
// origin, so it covers local mode: nothing pushed, merged in its clone.
function makeSessionLauncher() {
  const fx = makeLauncher({ app: 'git@github.com:acme/app.git', lone: 'none' }, { launcherOrigin: 'forge' });
  const branch = 'bugfix/fix-auth';
  const session = join(fx.root, 'work-sessions', 'fix-auth');
  const wsWt = join(session, 'workspace');
  const appWt = join(session, 'workspace', 'repos', 'app');
  const loneWt = join(session, 'workspace', 'repos', 'lone');
  // Sessions are gitignored in a real workspace, and the launcher has to stay
  // clean for a local merge of ".".
  writeFileSync(join(fx.root, '.gitignore'), '.claude/worktrees/\nrepos\nwork-sessions\n');
  git(fx.root, ['commit', '-q', '-am', 'chore: ignore sessions']);
  git(fx.root, ['worktree', 'add', '-q', '-b', branch, wsWt]);
  for (const [repo, dir] of [['app', appWt], ['lone', loneWt]]) {
    mkdirSync(dirname(dir), { recursive: true });
    git(join(fx.root, 'repos', repo), ['worktree', 'add', '-q', '-b', branch, dir]);
    writeFileSync(join(dir, 'work.txt'), 'fixed\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'fix: the auth timeout']);
  }
  writeFileSync(join(wsWt, 'ctx.md'), 'promoted\n');
  git(wsWt, ['add', '-A']);
  git(wsWt, ['commit', '-q', '-m', 'context: promote thinking']);
  writeFileSync(join(fx.root, 'body-app.md'), 'Summary.\n');
  writeFileSync(join(fx.root, 'body-ws.md'), 'Summary.\n');
  return { ...fx, branch, wsWt, appWt, loneWt };
}

console.log('# --worktree: a branch checked out outside the task layout is pushed and PR\'d from there');
{
  const fx = makeSessionLauncher();
  try {
    const file = join(fx.root, 'prs-session.json');
    const taskArgs = [
      '--root', fx.root, '--branch', fx.branch, '--repo', '.', '--repo', 'app', '--repo', 'lone',
      '--body-file', `.=${join(fx.root, 'body-ws.md')}`, '--body-file', `app=${join(fx.root, 'body-app.md')}`,
    ];
    const where = ['--worktree', `.=${fx.wsWt}`, '--worktree', `app=${fx.appWt}`, '--worktree', `lone=${fx.loneWt}`];
    const log = [];
    const gitFn = gitWith([pushOk]);
    const deps = { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) };
    const out = await run(argvCreate([...taskArgs, ...where, '--out', file]), deps);

    assertEq(out.empty, [], 'nothing is empty');
    assertEq(out.pushed, ['.', 'app'], 'the two forge repos were pushed, the local one was not');
    // The workspace branch is two commits over origin/main: the fixture's
    // ignore line landed on main after the first push.
    assertEq(out.prs.map((p) => [p.repo, p.mode, p.commits, p.worktree]), [
      ['lone', 'local', 1, fx.loneWt],
      ['.', 'forge', 2, fx.wsWt],
      ['app', 'forge', 1, fx.appWt],
    ], 'every entry counts its commits from its own checkout and records that checkout as `worktree`');
    const pushes = gitFn.calls.filter((c) => c.args.includes('push'));
    assertEq(pushes.map((c) => [c.args[1], c.args.at(-1)]), [[fx.wsWt, fx.branch], [fx.appWt, fx.branch]],
      "each repo's git ran in the checkout --worktree named, not in a task worktree");
    assertEq(log.filter((e) => e.op === 'prCreate').map((e) => [e.repo, e.head, e.base]),
      [['acme/workspace', fx.branch, 'main'], ['acme/app', fx.branch, 'main']],
      'one PR per forge repo, from the origin each checkout resolves');
    assertEq(JSON.parse(readFileSync(file, 'utf8')), out, '--out records the same entries, checkout included');

    // Without the flag the same task is refused: there is no task worktree
    // for this branch, and --create does not guess where else to look.
    const controlLog = [];
    const controlGit = gitWith([pushOk]);
    await rejects(
      () => run(argvCreate(taskArgs), { gitFn: controlGit, forgeFactory: fakeForgeFactory(controlLog), trackerFactory: fakeTrackerFactory(controlLog) }),
      'without --worktree the task worktree is required',
      'no task worktree',
    );
    assert(controlGit.calls.every((c) => !c.args.includes('push')) && controlLog.length === 0,
      'and that refusal pushed nothing and asked the forge nothing');

    // --checks and --merge need only the file: the local entry fast-forwards
    // its source clone, the forge entries merge, and the session's checkouts
    // are left on their branch for the caller to deal with.
    const checks = await run(['node', 'task-pr.mjs', '--checks', '--root', fx.root, '--prs', file], deps);
    assertEq(checks.checks.map((c) => [c.repo, c.mode]), [['lone', 'local'], ['.', 'forge'], ['app', 'forge']],
      '--checks reads every entry from the file');

    // The flag is --create's alone. The other two work from the checkout the
    // file records and refuse a path of their own — before reading anything,
    // so a merge given one merges nothing.
    const refusedLog = [];
    const refusedGit = gitWith();
    for (const mode of ['--checks', '--merge']) {
      await rejects(
        () => run(['node', 'task-pr.mjs', mode, '--root', fx.root, '--prs', file, '--worktree', `app=${fx.appWt}`],
          { gitFn: refusedGit, forgeFactory: fakeForgeFactory(refusedLog), trackerFactory: fakeTrackerFactory(refusedLog) }),
        `${mode} refuses --worktree`,
        `--worktree is only valid with --create — ${mode} uses the checkout recorded in the PRs file`,
      );
    }
    assertEq(refusedLog.length, 0, 'the forge is asked nothing');
    assert(refusedGit.calls.length === 0, 'and no git runs');
    assertEq(git(join(fx.root, 'repos', 'lone'), ['log', '-1', '--format=%s']).trim(), 'init',
      'so the merge given the flag merged nothing');

    const mergeLog = [];
    const merged = await run(['node', 'task-pr.mjs', '--merge', '--root', fx.root, '--prs', file],
      { gitFn: gitWith(), forgeFactory: fakeForgeFactory(mergeLog), trackerFactory: fakeTrackerFactory(mergeLog) });
    assertEq(merged.merged.map((m) => m.repo), ['lone', 'app', '.'], '--merge finishes every entry, the workspace repo last');
    assertEq(git(join(fx.root, 'repos', 'lone'), ['log', '-1', '--format=%s']).trim(), 'fix: the auth timeout',
      "a local entry still merges in its source clone, from the branch its checkout holds");
    assertEq(git(fx.loneWt, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), fx.branch, 'the checkout named by --worktree is left on the branch');
  } finally { clean(fx.root); fx.bares.forEach(clean); }
}

console.log('# --worktree: anything but a worktree of that repo on the branch refuses before a push');
{
  const fx = makeSessionLauncher();
  try {
    const other = join(fx.root, 'scratch', 'other-branch');
    mkdirSync(dirname(other), { recursive: true });
    git(join(fx.root, 'repos', 'app'), ['worktree', 'add', '-q', '-b', 'feature/other', other]);
    const detached = join(fx.root, 'scratch', 'detached');
    git(join(fx.root, 'repos', 'app'), ['worktree', 'add', '-q', '--detach', detached, fx.branch]);
    const nested = join(fx.appWt, 'nested');
    mkdirSync(nested);

    // Each case breaks one repo's override and leaves the other valid, so
    // the refusal is the broken one's and nothing else gets in the way.
    const valid = { app: `app=${fx.appWt}`, '.': `.=${fx.wsWt}` };
    const cases = [
      { what: 'another branch', bad: `app=${other}`, expected: `on feature/other, not ${fx.branch}`, keep: ['.'] },
      { what: 'the source clone, on its default branch', bad: `app=${join(fx.root, 'repos', 'app')}`, expected: `on main, not ${fx.branch}`, keep: ['.'] },
      { what: 'a detached HEAD', bad: `app=${detached}`, expected: `on a detached HEAD, not ${fx.branch}`, keep: ['.'] },
      { what: 'a worktree of another repository', bad: `app=${fx.wsWt}`, expected: 'a worktree of a different repository than repos/app', keep: ['.'] },
      { what: 'the workspace repo name on a project worktree', bad: `.=${fx.appWt}`, expected: 'a worktree of a different repository than the workspace repo', keep: ['app'] },
      { what: 'a directory inside a worktree', bad: `app=${nested}`, expected: 'not the root of a git worktree', keep: ['.'] },
      { what: 'a missing path', bad: `app=${join(fx.root, 'scratch', 'nope')}`, expected: 'not a directory', keep: ['.'] },
    ];
    for (const { what, bad, expected, keep } of cases) {
      const log = [];
      const gitFn = gitWith([pushOk]);
      const overrides = [bad, ...keep.map((repo) => valid[repo])].flatMap((flag) => ['--worktree', flag]);
      await rejects(
        () => run(argvCreate([
          '--root', fx.root, '--branch', fx.branch, '--repo', 'app', '--repo', '.', ...overrides,
          '--body-file', `app=${join(fx.root, 'body-app.md')}`, '--body-file', `.=${join(fx.root, 'body-ws.md')}`,
        ]), { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) }),
        `--worktree naming ${what} refuses`,
        expected,
      );
      assert(gitFn.calls.every((c) => !c.args.includes('push')) && log.length === 0,
        `--worktree naming ${what} pushed nothing and asked the forge nothing`);
    }

    // An override for a repo outside the task is a typo, not a request.
    await rejects(
      () => run(argvCreate([
        '--root', fx.root, '--branch', fx.branch, '--repo', 'app', '--worktree', `lone=${fx.loneWt}`,
        '--body-file', `app=${join(fx.root, 'body-app.md')}`,
      ]), { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory([]), trackerFactory: fakeTrackerFactory([]) }),
      '--worktree for a repo that is not part of the task refuses',
      'which is not part of this task',
    );

    // One checkout without the flag keeps the task layout: here there is no
    // task worktree for the branch, so that repo is what refuses — the
    // override for the other one is not an error.
    await rejects(
      () => run(argvCreate([
        '--root', fx.root, '--branch', fx.branch, '--repo', 'app', '--repo', '.', '--worktree', `.=${fx.wsWt}`,
        '--body-file', `app=${join(fx.root, 'body-app.md')}`, '--body-file', `.=${join(fx.root, 'body-ws.md')}`,
      ]), { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory([]), trackerFactory: fakeTrackerFactory([]) }),
      'a repo without an override still needs its task worktree',
      'no task worktree',
    );

    // A repo named twice is two answers to one question, not a last one that
    // wins: refused while the arguments are read, so no git runs at all.
    const twiceLog = [];
    const twiceGit = gitWith([pushOk]);
    await rejects(
      () => run(argvCreate([
        '--root', fx.root, '--branch', fx.branch, '--repo', 'app',
        '--worktree', `app=${fx.appWt}`, '--worktree', `app=${other}`,
        '--body-file', `app=${join(fx.root, 'body-app.md')}`,
      ]), { gitFn: twiceGit, forgeFactory: fakeForgeFactory(twiceLog), trackerFactory: fakeTrackerFactory(twiceLog) }),
      'a repo named twice by --worktree refuses',
      `--worktree names repo "app" twice (${fx.appWt}, then ${other})`,
    );
    assert(twiceGit.calls.length === 0 && twiceLog.length === 0,
      'while the arguments are read — no git runs, and the forge is asked nothing');
  } finally { clean(fx.root); fx.bares.forEach(clean); }
}

console.log('# --worktree: a source clone that is missing, or is not a repository of its own, is named as that');
{
  // The checkout given is a perfectly good worktree — of the workspace repo —
  // so what refuses is the state of repos/app, and the refusal has to say
  // which: never "a different repository", which would blame the checkout.
  const attempt = (fx, log, gitFn) => run(argvCreate([
    '--root', fx.root, '--branch', fx.branch, '--repo', 'app', '--repo', '.',
    '--worktree', `app=${fx.wsWt}`, '--worktree', `.=${fx.wsWt}`,
    '--body-file', `app=${join(fx.root, 'body-app.md')}`, '--body-file', `.=${join(fx.root, 'body-ws.md')}`,
  ]), { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });

  const gone = makeSessionLauncher();
  try {
    rmSync(join(gone.root, 'repos', 'app'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const log = [];
    const gitFn = gitWith([pushOk]);
    await rejects(() => attempt(gone, log, gitFn), 'a --worktree for a repo whose source clone is missing refuses',
      'repos/app is not cloned, so the worktree cannot be checked against it');
    assert(gitFn.calls.every((c) => !c.args.includes('push')) && log.length === 0, 'and pushed nothing, asked the forge nothing');
  } finally { clean(gone.root); gone.bares.forEach(clean); }

  // The directory is there but holds no repository of its own. git would
  // still answer for it by walking up to the launcher, and a worktree of the
  // workspace repo would then pass as app's — so that answer does not count.
  const plain = makeSessionLauncher();
  try {
    rmSync(join(plain.root, 'repos', 'app', '.git'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const log = [];
    const gitFn = gitWith([pushOk]);
    await rejects(() => attempt(plain, log, gitFn), 'a --worktree for a repo whose source clone is not a repository refuses',
      'repos/app is not a git repository, so the worktree cannot be checked against it');
    assert(gitFn.calls.every((c) => !c.args.includes('push')) && log.length === 0, 'and pushed nothing, asked the forge nothing');
  } finally { clean(plain.root); plain.bares.forEach(clean); }
}

console.log('# an invalid branch name is refused before any other git call');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    const gitFn = gitWith();
    await rejects(
      () => run(argvCreate(['--root', root, '--branch', 'bad..name', '--repo', 'app']),
        { gitFn, forgeFactory: fakeForgeFactory([]), trackerFactory: fakeTrackerFactory([]) }),
      'invalid branch errors',
      'invalid branch name',
    );
    assert(gitFn.calls.length === 1 && gitFn.calls[0].args.includes('check-ref-format'),
      'the format check is the only git call made');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --create reuses a PR already open for the branch instead of duplicating it');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x' });
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: do the thing']);
    const bodyFile = join(root, 'body-app.md');
    writeFileSync(bodyFile, 'Summary.\n');
    const log = [];
    const out = await run(argvCreate([
      '--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${bodyFile}`,
    ]), {
      gitFn: gitWith([pushOk]),
      forgeFactory: fakeForgeFactory(log, {
        openPrsFor: { 'acme/app': [{ number: 55, url: 'https://github.com/acme/app/pull/55', headRefName: 'feature/x', baseRefName: 'main' }] },
      }),
      trackerFactory: fakeTrackerFactory(log),
    });
    assertEq(log.filter((e) => e.op === 'prCreate').length, 0, 'no duplicate PR is created');
    assertEq([out.prs[0].number, out.prs[0].url, out.prs[0].id],
      [55, 'https://github.com/acme/app/pull/55', 'acme/app#55'], 'the existing PR is reused');
    assertEq(log.find((e) => e.op === 'prList').head, 'feature/x', 'the lookup filtered by the task branch');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a mid-create failure still writes what landed to --out, and a re-run completes the set');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git', api: 'git@github.com:acme/api.git' });
  try {
    for (const repo of ['app', 'api']) {
      const wt = createTaskWorktree(root, { repo, branch: 'feature/x' });
      git(wt.path, ['commit', '-q', '--allow-empty', '-m', `feat: ${repo}`]);
    }
    writeFileSync(join(root, 'a.md'), 'Summary a.\n');
    writeFileSync(join(root, 'b.md'), 'Summary b.\n');
    const common = [
      '--root', root, '--branch', 'feature/x', '--repo', 'app', '--repo', 'api',
      '--body-file', `app=${join(root, 'a.md')}`, '--body-file', `api=${join(root, 'b.md')}`,
    ];
    const outFile = join(root, 'drawer', 'prs.json');
    const log = [];
    await rejects(
      () => run(argvCreate([...common, '--out', outFile]),
        { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log, { failCreateRepos: ['acme/api'] }), trackerFactory: fakeTrackerFactory(log) }),
      'a PR-create failure errors',
      'create rejected',
    );
    const partial = JSON.parse(readFileSync(outFile, 'utf8'));
    assertEq(partial.prs.map((p) => p.repo), ['app'], 'the PR that landed is in the partial output');
    assertEq(partial.pushed.sort(), ['api', 'app'], 'both pushes are recorded');
    assertEq(partial.empty, [], 'empty list rides along');

    // A failure before the first push writes nothing — an earlier run's
    // file must survive a guard refusal untouched.
    const earlier = join(root, 'earlier.json');
    writeFileSync(earlier, '{"prs":[{"stub":true}],"empty":[]}');
    await rejects(
      () => run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--body-file', `app=${join(root, 'nope.md')}`, '--out', earlier]),
        { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) }),
      'a guard refusal still errors',
      'body file not found',
    );
    assertEq(JSON.parse(readFileSync(earlier, 'utf8')).prs[0].stub, true, 'the earlier file was not clobbered');

    // The re-run seeds the reuse from the partial output and completes.
    const seeded = {};
    for (const p of partial.prs) seeded[`${p.owner}/${p.name}`] = [{ number: p.number, url: p.url, headRefName: 'feature/x', baseRefName: 'main' }];
    const done = await run(argvCreate([...common, '--out', outFile]),
      { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log, { openPrsFor: seeded }), trackerFactory: fakeTrackerFactory(log) });
    assertEq(done.prs.map((p) => p.repo).sort(), ['api', 'app'], 'the re-run completed the set');
    assertEq(JSON.parse(readFileSync(outFile, 'utf8')).prs.length, 2, '--out now holds the full result');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge refuses a PRs file entry whose repo is not "." or a plain name');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const gitFn = gitWith([pullOk]);
    const deps = { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) };
    // A local entry's repo becomes a path under repos/ — anything but "." or
    // a plain single segment must never reach git.
    for (const bad of ['../evil', '..', 'a/b', '']) {
      const file = prsFile(root, [{ repo: bad, mode: 'local', branch: 'feature/x', base: 'main' }]);
      await rejects(
        () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file], deps),
        `repo "${bad}" is rejected`,
        'invalid repo name',
      );
    }
    assertEq(gitFn.calls.filter((c) => c.args.includes('merge')).length, 0, 'nothing was merged from an invalid entry');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge refuses an empty or malformed PRs file and closes nothing');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const deps = { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) };
    const empty = join(root, 'empty.json');
    writeFileSync(empty, JSON.stringify({ prs: [], empty: ['app'] }));
    await rejects(
      () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', empty, '--work-item', 'gh:163'], deps),
      'an empty PR list errors',
      'lists no PRs',
    );
    const malformed = join(root, 'malformed.json');
    writeFileSync(malformed, JSON.stringify({ empty: [] }));
    await rejects(
      () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', malformed], deps),
      'a prs value that is not an array errors',
      'malformed',
    );
    await rejects(
      () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', join(root, 'nope.json')], deps),
      'a missing file errors',
      'cannot read PRs file',
    );
    writeFileSync(join(root, 'garbage.json'), 'not json');
    await rejects(
      () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', join(root, 'garbage.json')], deps),
      'an unparseable file errors',
      'cannot read PRs file',
    );
    assertEq(log.filter((e) => e.op === 'closeIssue').length, 0, 'no issue was closed by any refusal');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge re-run: PRs already merged count as done, and the completing run closes');
{
  const { root, bares } = makeLauncher({});
  try {
    const prs = [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
      { repo: '.', owner: 'acme', name: 'workspace', number: 3, id: 'acme/workspace#3', url: 'https://github.com/acme/workspace/pull/3', isWorkspace: true },
    ];
    const file = prsFile(root, prs);
    const log1 = [];
    await rejects(
      () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--work-item', 'gh:163'],
        { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log1, { failMergeIds: ['acme/workspace#3'] }), trackerFactory: fakeTrackerFactory(log1) }),
      'the first run stops at the failed workspace merge',
      'Still open',
    );
    const log2 = [];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--work-item', 'gh:163'],
      { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log2, { mergedIds: ['acme/app#1'] }), trackerFactory: fakeTrackerFactory(log2) });
    assertEq(log2.filter((e) => e.op === 'prMerge').map((m) => m.id), ['acme/workspace#3'], 'only the still-open PR is merged');
    assertEq(out.merged.map((m) => m.repo), ['app', '.'], 'both PRs count as merged');
    assertEq(out.closed, 'gh:163', 'the issue closes on the completing run');
    assertEq(log2.find((e) => e.op === 'closeIssue').comment,
      'Merged: https://github.com/acme/app/pull/1 https://github.com/acme/workspace/pull/3',
      'the close comment names every merged URL');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge: a red project PR stops the run before any merge — green siblings included');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const gitFn = gitWith([pullOk]);
    const prs = [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
      { repo: 'api', owner: 'acme', name: 'api', number: 2, id: 'acme/api#2', url: 'https://github.com/acme/api/pull/2', isWorkspace: false },
      { repo: '.', owner: 'acme', name: 'workspace', number: 3, id: 'acme/workspace#3', url: 'https://github.com/acme/workspace/pull/3', isWorkspace: true },
    ];
    await rejects(
      () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:163'],
        { gitFn, forgeFactory: fakeForgeFactory(log, {
          checks: {
            'acme/app#1': { state: 'success', url: 'https://ci.example/1', failing: [] },
            'acme/api#2': { state: 'failure', url: 'https://ci.example/2', failing: [{ name: 'test', url: 'https://ci.example/2/test' }] },
          },
        }), trackerFactory: fakeTrackerFactory(log) }),
      'a failing check stops the merge',
      'nothing merged',
    );
    // The pre-flight gate reads every entry up front and merges nothing:
    // even the green PR ahead of the red one stays open.
    assertEq(log.filter((e) => e.op === 'prMerge').length, 0, 'nothing at all merged');
    assertEq(log.filter((e) => e.op === 'prChecks').map((e) => e.id),
      ['acme/app#1', 'acme/api#2', 'acme/workspace#3'], 'every entry was checked first');
    assertEq(gitFn.calls.filter((c) => c.args.includes('pull')).length, 0, 'no pull after red CI');
    assertEq(log.filter((e) => e.op === 'closeIssue').length, 0, 'no issue close after red CI');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge: a red workspace PR stops the run with the green projects unmerged');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const prs = [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
      { repo: '.', owner: 'acme', name: 'workspace', number: 3, id: 'acme/workspace#3', url: 'https://github.com/acme/workspace/pull/3', isWorkspace: true },
    ];
    let err = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:163'],
        { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log, {
          checks: {
            'acme/app#1': { state: 'success', url: 'https://ci.example/1', failing: [] },
            'acme/workspace#3': { state: 'failure', url: 'https://ci.example/3', failing: [{ name: 'docs', url: 'https://ci.example/3/docs' }] },
          },
        }), trackerFactory: fakeTrackerFactory(log) });
    } catch (e) { err = e; }
    assert(err && /nothing merged/.test(err.message), `the red workspace PR stops the run: ${err?.message}`);
    assert(/app: success/.test(err.message) && /\.: failure/.test(err.message), `every entry's state is listed: ${err?.message}`);
    assertEq(log.filter((e) => e.op === 'prMerge').length, 0, 'the green project PR was not merged either');
    assertEq(log.filter((e) => e.op === 'closeIssue').length, 0, 'nothing closed');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge: pending checks stop the run; --wait polls to green');
{
  const { root, bares } = makeLauncher({});
  try {
    const file = prsFile(root, [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
    ]);
    const stopped = [];
    await rejects(
      () => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file],
        { gitFn: gitWith(), forgeFactory: fakeForgeFactory(stopped, { checks: { 'acme/app#1': { state: 'pending', url: 'https://ci.example/1' } } }), trackerFactory: fakeTrackerFactory(stopped) }),
      'pending checks stop the merge',
      'nothing merged',
    );
    assertEq(stopped.filter((e) => e.op === 'prMerge').length, 0, 'nothing merged while pending');

    const log = [];
    let reads = 0;
    const sleeps = [];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--wait'],
      { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log, {
        checks: { 'acme/app#1': () => ({ state: reads++ >= 2 ? 'success' : 'pending', url: 'https://ci.example/1', failing: [] }) },
      }), trackerFactory: fakeTrackerFactory(log), sleepFn: (ms) => { sleeps.push(ms); } });
    assertEq(out.merged.map((m) => m.repo), ['app'], 'the PR merged once checks turned green');
    assertEq(sleeps, [20000, 20000], 'polling waited the interval between reads');
    assertEq(log.filter((e) => e.op === 'prChecks').length, 4, 'four reads: two pending, green, and the confirming sweep');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge --wait gives up at --wait-timeout and stays re-runnable');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    let err = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, [
        { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'u1', isWorkspace: false },
      ]), '--wait', '--wait-timeout', '0.001'],
        { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log, { checks: { 'acme/app#1': { state: 'pending', url: 'https://ci.example/1' } } }), trackerFactory: fakeTrackerFactory(log), sleepFn: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) });
    } catch (e) { err = e; }
    assert(err && /still pending after 0\.001 minutes/i.test(err.message), `the timeout names the bound: ${err?.message}`);
    assertEq(log.filter((e) => e.op === 'prMerge').length, 0, 'nothing merged at the timeout');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --wait re-reads every entry before merging — a green that went red during the wait is caught');
{
  // The confirming sweep: app turns green on its second read and red on
  // its third; api lags one poll and lands green. Without one last read of
  // everything, app's early green would stand and both PRs would merge.
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const reads = { 'acme/app#1': 0, 'acme/api#2': 0 };
    const plan = {
      'acme/app#1': ['pending', 'success', 'failure'],
      'acme/api#2': ['pending', 'pending', 'success', 'success'],
    };
    const sleeps = [];
    let err = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, [
        { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://ci.example/1', isWorkspace: false },
        { repo: 'api', owner: 'acme', name: 'api', number: 2, id: 'acme/api#2', url: 'https://ci.example/2', isWorkspace: false },
      ]), '--wait'],
        { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log, {
          checks: {
            'acme/app#1': () => { reads['acme/app#1'] += 1; return { state: plan['acme/app#1'][reads['acme/app#1'] - 1] ?? 'success', url: 'https://ci.example/1', failing: [] }; },
            'acme/api#2': () => { reads['acme/api#2'] += 1; return { state: plan['acme/api#2'][reads['acme/api#2'] - 1] ?? 'success', url: 'https://ci.example/2', failing: [] }; },
          },
        }), trackerFactory: fakeTrackerFactory(log), sleepFn: (ms) => { sleeps.push(ms); } });
    } catch (e) { err = e; }
    assert(err && /nothing merged/.test(err.message), `the red flip stops the merge: ${err?.message}`);
    assert(/app: failure/.test(err.message) && /api: success/.test(err.message), `both states are listed: ${err?.message}`);
    assertEq(log.filter((e) => e.op === 'prMerge').length, 0, 'nothing merged');
    assertEq(sleeps, [20000, 20000], 'two poll rounds before the sweep');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge --skip-checks bypasses the gate and says so in the output');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'u1', isWorkspace: false },
    ]), '--skip-checks'],
      { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log, {
        checks: { 'acme/app#1': { state: 'failure', url: 'https://ci.example/1', failing: [{ name: 'test', url: 'https://ci.example/1/test' }] } },
      }), trackerFactory: fakeTrackerFactory(log) });
    assertEq(log.filter((e) => e.op === 'prChecks').length, 0, 'checks were never read');
    assertEq(out.checksSkipped, true, 'the skip is recorded in the JSON');
    assertEq(out.merged.map((m) => m.repo), ['app'], 'the merge proceeded anyway');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# an operator merge in the forge UI: --merge re-runs clean, closing and reporting');
{
  // gh:202's operator path: the PRs were merged by hand in the forge UI.
  // The re-run detects them merged — skipping the operator refusal (no
  // --approved needed: the operator already acted), the merge, and the
  // check gate; red CI on an already-merged PR must not block — and
  // finishes the pull and the close.
  const { root, bares } = makeLauncher({}, { launcherOrigin: true });
  try {
    const log = [];
    const prs = [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false, mergeApproval: 'operator' },
      { repo: '.', owner: 'acme', name: 'workspace', number: 3, id: 'acme/workspace#3', url: 'https://github.com/acme/workspace/pull/3', isWorkspace: true, mergeApproval: 'operator' },
    ];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:163'],
      { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log, {
        mergedIds: ['acme/app#1', 'acme/workspace#3'],
        checks: { 'acme/workspace#3': { state: 'failure', url: 'https://ci.example/3', failing: [] } },
      }), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.merged.map((m) => m.repo), ['app', '.'], 'both PRs count as merged');
    assertEq(log.filter((e) => e.op === 'prMerge').length, 0, 'nothing re-merged');
    assertEq(log.filter((e) => e.op === 'prChecks').length, 0, 'an already-merged PR reads no checks');
    assertEq(out.closed, 'gh:163', 'the re-run completed the close');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge refuses an operator entry without --approved — one governs the whole task');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    // app is the operator repo, api only "ask" — one operator entry is
    // enough to hold the whole task, api's PR included.
    const prs = [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'u1', isWorkspace: false, mergeApproval: 'operator' },
      { repo: 'api', owner: 'acme', name: 'api', number: 2, id: 'acme/api#2', url: 'u2', isWorkspace: false, mergeApproval: 'ask' },
    ];
    const file = prsFile(root, prs);
    const deps = { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) };
    let err = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file], deps);
    } catch (e) { err = e; }
    assert(err && /mergeApproval "operator" is set for app/.test(err.message) && /--approved/.test(err.message),
      `the refusal names the policy and the remedy: ${err?.message}`);
    assertEq(log.filter((e) => e.op === 'prMerge').length, 0, 'nothing merged by the refusal — the ask entry included');
    assertEq(log.filter((e) => e.op === 'prChecks').length, 0, 'approval comes first: checks were not even read');

    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--approved'], deps);
    assertEq(out.merged.map((m) => m.repo), ['app', 'api'], 'the approved run merges every entry');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a v0.23 PRs file — entries with no mergeApproval field — reads as ask');
{
  // Entries from before gh:202 carry no mergeApproval; they must keep
  // completing without --approved, exactly as they did when written.
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const prs = [
      { repo: 'app', mode: 'forge', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
    ];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:163'],
      { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(log.filter((e) => e.op === 'prMerge').length, 1, 'the pre-feature file merges without --approved');
    assertEq(out.merged.map((m) => m.repo), ['app'], 'the entry is treated as ask, not operator');
    assertEq(out.closed, 'gh:163', 'the issue closed');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a local operator entry already contained in its default branch needs no --approved');
{
  // The local-mode twin of a forge-UI merge: once the branch is in the
  // source clone's default branch — by hand or an earlier run — the entry
  // is done, and the refusal would only block the finishing run.
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git', lone: 'none' });
  try {
    const wt = createTaskWorktree(root, { repo: 'lone', branch: 'feature/x' });
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: lone']);
    const log = [];
    const prs = [
      { repo: 'lone', mode: 'local', branch: 'feature/x', base: 'main', mergeApproval: 'operator' },
      { repo: 'app', mode: 'forge', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false, mergeApproval: 'ask' },
    ];
    const file = prsFile(root, prs);
    const deps = { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) };
    let err = null;
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--work-item', 'gh:173'], deps);
    } catch (e) { err = e; }
    assert(err && /mergeApproval "operator" is set for lone/.test(err.message), `an unmerged local operator entry still refuses: ${err?.message}`);
    assertEq(log.filter((e) => e.op === 'prMerge').length, 0, 'nothing merged by the refusal');

    git(join(root, 'repos', 'lone'), ['merge', '-q', '--ff-only', 'feature/x']);
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--work-item', 'gh:173'], deps);
    assertEq(out.merged.map((m) => m.repo), ['lone', 'app'], 'the contained entry finishes the run without --approved');
    assertEq(out.closed, 'gh:173', 'the issue closed');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a young PR reporting no checks is re-read before "none" is accepted');
{
  const { root, bares } = makeLauncher({});
  try {
    const fresh = new Date(Date.now() - 5000).toISOString();
    const log = [];
    const sleeps = [];
    let reads = 0;
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'u1', isWorkspace: false },
    ])], {
      gitFn: gitWith(),
      forgeFactory: fakeForgeFactory(log, {
        createdAtFor: { 'acme/app#1': fresh },
        checks: { 'acme/app#1': () => (++reads === 3
          ? { state: 'success', url: 'https://ci.example/1', failing: [] }
          : { state: 'none', url: 'https://ci.example/1', failing: [] }) },
      }),
      trackerFactory: fakeTrackerFactory(log),
      sleepFn: (ms) => { sleeps.push(ms); },
    });
    assertEq(out.merged.map((m) => m.repo), ['app'], 'the race resolved to green and the PR merged');
    assertEq(sleeps, [30000, 30000], 'two settle pauses before believing a young none');
    assertEq(log.filter((e) => e.op === 'prChecks').length, 3, 'three reads: none, none, success');

    // A young 'none' that stays none through both retries is accepted —
    // the PR genuinely has no CI.
    const stays = [];
    let stayReads = 0;
    const out2 = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, [
      { repo: 'app', owner: 'acme', name: 'app', number: 2, id: 'acme/app#2', url: 'u2', isWorkspace: false },
    ])], {
      gitFn: gitWith(),
      forgeFactory: fakeForgeFactory(stays, {
        createdAtFor: { 'acme/app#2': fresh },
        checks: { 'acme/app#2': () => { stayReads += 1; return { state: 'none', url: 'https://ci.example/2', failing: [] }; } },
      }),
      trackerFactory: fakeTrackerFactory(stays),
      sleepFn: (ms) => { stays.push(`sleep:${ms}`); },
    });
    assertEq(out2.merged.map((m) => m.repo), ['app'], 'a none that survives the settle is a verdict');
    assertEq(stays.filter((s) => String(s).startsWith('sleep:')), ['sleep:30000', 'sleep:30000'], 'both settle pauses were taken');
    assertEq(stayReads, 3, 'three reads: none, none, none');

    // An old PR's 'none' is accepted at once — no pause, no re-read.
    const old = [];
    const out3 = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, [
      { repo: 'app', owner: 'acme', name: 'app', number: 3, id: 'acme/app#3', url: 'u3', isWorkspace: false },
    ])], {
      gitFn: gitWith(),
      forgeFactory: fakeForgeFactory(old, { createdAtFor: { 'acme/app#3': new Date(Date.now() - 10 * 60000).toISOString() } }),
      trackerFactory: fakeTrackerFactory(old),
      sleepFn: (ms) => { old.push(`sleep:${ms}`); },
    });
    assertEq(out3.merged.map((m) => m.repo), ['app'], 'an old none merges at once');
    assertEq(old.filter((s) => String(s).startsWith('sleep:')), [], 'no settle for a PR old enough to know its own mind');
    assertEq(old.filter((e) => e.op === 'prChecks').length, 1, 'a single read');

    // gh:242: an hours-old PR just pushed to. Its new head has no checks
    // registered yet, and an immediate second read still finds none — what
    // let #167 merge with its CI pending. That "none" is a race, not a
    // verdict: the settle waits, finds the CI pending, and --wait holds the
    // merge until it is green.
    const pushed = [];
    let pushedReads = 0;
    const out3b = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, [
      { repo: 'app', owner: 'acme', name: 'app', number: 6, id: 'acme/app#6', url: 'u6', isWorkspace: false },
    ]), '--wait'], {
      gitFn: gitWith(),
      forgeFactory: fakeForgeFactory(pushed, {
        createdAtFor: { 'acme/app#6': new Date(Date.now() - 3 * 3600000).toISOString() },
        updatedAtFor: { 'acme/app#6': new Date(Date.now() - 5000).toISOString() },
        checks: { 'acme/app#6': () => {
          pushedReads += 1;
          if (pushedReads <= 2) return { state: 'none', url: 'https://ci.example/6', failing: [] };
          if (pushedReads <= 4) return { state: 'pending', url: 'https://ci.example/6', failing: [] };
          return { state: 'success', url: 'https://ci.example/6', failing: [] };
        } },
      }),
      trackerFactory: fakeTrackerFactory(pushed),
      sleepFn: (ms) => { pushed.push(`sleep:${ms}`); },
    });
    assertEq(out3b.merged.map((m) => m.repo), ['app'], 'after a fresh push the PR merges only once CI is green');
    assertEq(pushed.filter((s) => String(s).startsWith('sleep:'))[0], 'sleep:30000', 'the fresh push earns a settle pause before none is believed');
    assertEq(pushedReads >= 5, true, 'the CI that appeared after the push was waited out to green');
    const mergeAt = pushed.findIndex((e) => e.op === 'prMerge');
    const lastRead = pushed.map((e) => e.op).lastIndexOf('prChecks');
    assertEq(mergeAt > lastRead, true, 'the merge comes after the green read');

    // Two young 'none's settle together — one pause per round serves both,
    // and an entry that stops reading 'none' stops being re-read.
    const pair = [];
    const pairReads = { 'acme/app#4': 0, 'acme/api#5': 0 };
    const out4 = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, [
      { repo: 'app', owner: 'acme', name: 'app', number: 4, id: 'acme/app#4', url: 'u4', isWorkspace: false },
      { repo: 'api', owner: 'acme', name: 'api', number: 5, id: 'acme/api#5', url: 'u5', isWorkspace: false },
    ])], {
      gitFn: gitWith(),
      forgeFactory: fakeForgeFactory(pair, {
        createdAtFor: { 'acme/app#4': fresh, 'acme/api#5': fresh },
        checks: {
          'acme/app#4': () => { pairReads['acme/app#4'] += 1; return { state: pairReads['acme/app#4'] >= 2 ? 'success' : 'none', url: 'https://ci.example/4', failing: [] }; },
          'acme/api#5': () => { pairReads['acme/api#5'] += 1; return { state: 'none', url: 'https://ci.example/5', failing: [] }; },
        },
      }),
      trackerFactory: fakeTrackerFactory(pair),
      sleepFn: (ms) => { pair.push(`sleep:${ms}`); },
    });
    assertEq(out4.merged.map((m) => m.repo), ['app', 'api'], 'both settled entries merge');
    assertEq(pair.filter((s) => String(s).startsWith('sleep:')), ['sleep:30000', 'sleep:30000'], 'one shared pause per round, not per PR');
    assertEq(pairReads, { 'acme/app#4': 2, 'acme/api#5': 3 }, 'the flipped entry stopped being re-read');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --merge --wait: a checks read the forge cannot answer is read again, and is never a state (gh:310)');
{
  // The first observed run stopped on a 502 from `gh pr checks`. A read the
  // forge cannot answer is not a state of the PR: under --wait it is tried
  // again at the poll interval until the timeout, and without --wait — or
  // for any other error — it is fatal at once, as before.
  const { root, bares } = makeLauncher({});
  try {
    const file = prsFile(root, [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
    ]);
    const green = { state: 'success', url: 'https://ci.example/1', failing: [] };
    const unreachable = () => new ForgeUnavailable('gh pr checks 1 failed: HTTP 502: 502 Bad Gateway');
    const merge = (flags, forge, log, sleepFn) => run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, ...flags],
      { gitFn: gitWith([pullOk]), forgeFactory: forge, trackerFactory: fakeTrackerFactory(log), sleepFn });
    const recording = (sleeps) => (ms) => { sleeps.push(ms); };

    // Unavailable twice, then green: read again after each poll interval,
    // and the run merges.
    {
      const log = [];
      const sleeps = [];
      let reads = 0;
      const out = await merge(['--wait'], fakeForgeFactory(log, {
        checks: { 'acme/app#1': () => { reads += 1; if (reads <= 2) throw unreachable(); return green; } },
      }), log, recording(sleeps));
      assertEq(out.merged.map((m) => m.repo), ['app'], 'the run merges once the forge answers');
      assertEq(sleeps, [20000, 20000], 'one poll interval before each re-read');
      assertEq(reads, 4, 'four reads: two unanswered, green, and the confirming sweep');
      assertEq(log.filter((e) => e.op === 'prChecks').map((e) => e.state), ['success', 'success'], 'an unanswered read is not recorded as a state');
    }

    // The same read without --wait is fatal at once, with the forge's own
    // error: no sleep, no merge, no close.
    {
      const log = [];
      const sleeps = [];
      let reads = 0;
      let err = null;
      try {
        await merge([], fakeForgeFactory(log, {
          checks: { 'acme/app#1': () => { reads += 1; if (reads <= 2) throw unreachable(); return green; } },
        }), log, recording(sleeps));
      } catch (e) { err = e; }
      assert(err instanceof ForgeUnavailable && /HTTP 502/.test(err.message), `the forge's error ends the run: ${err?.message}`);
      assertEq([reads, sleeps.length], [1, 0], 'one read, and no sleep');
      assertEq(log.filter((e) => e.op === 'prMerge').length, 0, 'nothing merged');
      assertEq(log.filter((e) => e.op === 'closeIssue').length, 0, 'nothing closed');
    }

    // Any other error is an answer, fatal at once even under --wait: a 4xx
    // is not retried, and neither is an error that is merely typed.
    for (const [what, error] of [
      ['a 4xx', new Error('gh pr checks 1 failed: HTTP 401: Bad credentials')],
      ['a typed error that is not FORGE_UNAVAILABLE', Object.assign(new Error('gh pr checks 1 failed: could not resolve pull request'), { code: 'PR_NOT_FOUND' })],
    ]) {
      const log = [];
      const sleeps = [];
      let reads = 0;
      let err = null;
      try {
        await merge(['--wait'], fakeForgeFactory(log, {
          checks: { 'acme/app#1': () => { reads += 1; throw error; } },
        }), log, recording(sleeps));
      } catch (e) { err = e; }
      assert(err === error, `${what} is fatal at once, as its own error: ${err?.message}`);
      assertEq([reads, sleeps.length], [1, 0], `${what}: one read, and no sleep`);
      assertEq(log.filter((e) => e.op === 'prMerge').length, 0, `${what}: nothing merged`);
    }

    // A forge that stays unavailable is read again until --wait-timeout, and
    // the run ends there with the forge's own error. The timeout is 60 ms
    // and each wait 1 ms of real time, so this is over in a blink.
    {
      const log = [];
      const sleeps = [];
      let reads = 0;
      const started = Date.now();
      let err = null;
      try {
        await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--wait', '--wait-timeout', '0.001'],
          { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log, {
            checks: { 'acme/app#1': () => { reads += 1; throw unreachable(); } },
          }), trackerFactory: fakeTrackerFactory(log), sleepFn: (ms) => { sleeps.push(ms); return new Promise((r) => setTimeout(r, 1)); } });
      } catch (e) { err = e; }
      assert(err instanceof ForgeUnavailable && /HTTP 502/.test(err.message), `the forge's error ends the run at the timeout: ${err?.message}`);
      assertEq([...new Set(sleeps)], [20000], 'every re-read waited the poll interval');
      assert(sleeps.length > 1 && reads === sleeps.length + 1, `it kept reading: ${reads} reads after ${sleeps.length} waits`);
      assert(Date.now() - started < 10000, 'the run ended at the timeout, not at the backoff');
      assertEq(log.filter((e) => e.op === 'prMerge').length, 0, 'nothing merged');
      assertEq(log.filter((e) => e.op === 'closeIssue').length, 0, 'nothing closed');
    }

    // A young PR whose first read is unavailable and whose next says "none"
    // still goes through the settle. The unanswered read is no state of its
    // own: read as "pending" it would have kept the PR out of the settle
    // set, and the "none" after it would have skipped the settle.
    {
      const fresh = new Date(Date.now() - 5000).toISOString();
      const log = [];
      const sleeps = [];
      let reads = 0;
      const plan = [null, 'none', 'none', 'success', 'success'];
      const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--wait'],
        { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log, {
          createdAtFor: { 'acme/app#1': fresh },
          checks: { 'acme/app#1': () => { reads += 1; if (reads === 1) throw unreachable(); return { state: plan[reads - 1], url: 'https://ci.example/1', failing: [] }; } },
        }), trackerFactory: fakeTrackerFactory(log), sleepFn: recording(sleeps) });
      assertEq(out.merged.map((m) => m.repo), ['app'], 'the run merges after the settle found the CI');
      assertEq(sleeps, [20000, 30000, 30000], 'one poll interval for the unanswered read, then the two settle pauses');
      assertEq(reads, 5, 'five reads: one unanswered, none, none, green, and the confirming sweep');
    }

    // An unavailable read in the confirming sweep is read again too, before
    // anything merges.
    {
      const log = [];
      const sleeps = [];
      let reads = 0;
      const plan = ['pending', 'success', null, 'success'];
      const out = await merge(['--wait'], fakeForgeFactory(log, {
        checks: { 'acme/app#1': () => { reads += 1; if (plan[reads - 1] === null) throw unreachable(); return { state: plan[reads - 1], url: 'https://ci.example/1', failing: [] }; } },
      }), log, recording(sleeps));
      assertEq(out.merged.map((m) => m.repo), ['app'], 'the run merges on a confirming read that answered');
      assertEq(sleeps, [20000, 20000], 'one poll round, then one interval before the sweep was read again');
      assertEq(log.filter((e) => e.op === 'prChecks').map((e) => e.state), ['pending', 'success', 'success'], 'the last read before the merge is the confirming one');
    }
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a PR whose age could not be read, because the forge was down, still settles a "none" (gh:310)');
{
  // prView is what tells a young PR from an old one. When the forge cannot
  // answer it the PR has no timestamp, and a "none" from a PR of unknown age
  // would be taken at its word — merging, with its CI never seen, a PR
  // whose checks have not registered yet. So a PR whose view went unanswered
  // counts as touched just then, and its "none" goes through the settle.
  const { root, bares } = makeLauncher({});
  try {
    const file = prsFile(root, [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
    ]);
    const viewDown = new ForgeUnavailable('gh pr view failed: HTTP 502: 502 Bad Gateway');
    const checksDown = () => new ForgeUnavailable('gh pr checks 1 failed: HTTP 502: 502 Bad Gateway');
    const state = (name) => ({ state: name, url: 'https://ci.example/1', failing: [] });

    // Under --wait, with the first checks read unanswered as well: one poll
    // interval for that read, then both settle pauses. The unanswered read
    // is no state, so the PR is still in the settle set when it reads none.
    {
      const log = [];
      const sleeps = [];
      let reads = 0;
      const plan = [null, 'none', 'none', 'success', 'success'];
      const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--wait'], {
        gitFn: gitWith([pullOk]),
        forgeFactory: fakeForgeFactory(log, {
          viewErrors: { 'acme/app#1': viewDown },
          checks: { 'acme/app#1': () => { reads += 1; if (reads === 1) throw checksDown(); return state(plan[reads - 1]); } },
        }),
        trackerFactory: fakeTrackerFactory(log),
        sleepFn: (ms) => { sleeps.push(ms); },
      });
      assertEq(out.merged.map((m) => m.repo), ['app'], 'the run merges after the settle found the CI');
      assertEq(sleeps, [20000, 30000, 30000], 'one poll interval for the unanswered checks read, then both settle pauses');
      assertEq(reads, 5, 'five reads: one unanswered, none, none, green, and the confirming sweep');
    }

    // Without --wait, the checks answer at once: the view alone was
    // unanswered, and the PR still settles — twice, as any young PR does.
    {
      const log = [];
      const sleeps = [];
      let reads = 0;
      const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file], {
        gitFn: gitWith([pullOk]),
        forgeFactory: fakeForgeFactory(log, {
          viewErrors: { 'acme/app#1': viewDown },
          checks: { 'acme/app#1': () => { reads += 1; return state(reads <= 2 ? 'none' : 'success'); } },
        }),
        trackerFactory: fakeTrackerFactory(log),
        sleepFn: (ms) => { sleeps.push(ms); },
      });
      assertEq(out.merged.map((m) => m.repo), ['app'], 'the run merges once the settle reads green');
      assertEq(sleeps, [30000, 30000], 'both settle pauses and no poll: nothing here needed --wait');
      assertEq(reads, 3, 'three reads: none, none, green');
    }

    // A view the forge answers any other way is left as it was: the PR's age
    // is unknown, its "none" is taken at its word, and nothing settles.
    {
      const log = [];
      const sleeps = [];
      const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file], {
        gitFn: gitWith([pullOk]),
        forgeFactory: fakeForgeFactory(log, {
          viewErrors: { 'acme/app#1': new Error('gh pr view failed: gh: Bad credentials (HTTP 401)') },
          checks: { 'acme/app#1': () => state('none') },
        }),
        trackerFactory: fakeTrackerFactory(log),
        sleepFn: (ms) => { sleeps.push(ms); },
      });
      assertEq([out.merged.map((m) => m.repo), sleeps], [['app'], []], 'a none from a PR the forge answered about is still taken at its word');
    }
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# an outage during the checks reads does not age a PR out of the settle (gh:323)');
{
  // The clock here moves only when the run sleeps, so retrying through an
  // outage ages a PR exactly as it does for real. "No checks" right after
  // GitHub comes back means they have not registered yet, however long ago
  // the PR was opened.
  const { root, bares } = makeLauncher({});
  const realNow = Date.now;
  try {
    const file = prsFile(root, [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false },
    ]);
    // `plan` is what each checks read answers, null for one the forge cannot
    // answer; past its end the last state repeats.
    const waitThrough = async (ageMs, plan) => {
      let now = 1_800_000_000_000;
      Date.now = () => now;
      const log = [];
      const sleeps = [];
      let reads = 0;
      try {
        await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--wait'], {
          gitFn: gitWith([pullOk]),
          forgeFactory: fakeForgeFactory(log, {
            createdAtFor: { 'acme/app#1': new Date(now - ageMs).toISOString() },
            checks: { 'acme/app#1': () => {
              const state = plan[Math.min(reads, plan.length - 1)];
              reads += 1;
              if (state === null) throw new ForgeUnavailable('gh pr checks 1 failed: HTTP 502: 502 Bad Gateway');
              return { state, url: 'https://ci.example/1', failing: [] };
            } },
          }),
          trackerFactory: fakeTrackerFactory(log),
          sleepFn: (ms) => { sleeps.push(ms); now += ms; },
        });
      } catch (e) { log.push({ op: 'prMerge', state: `STOP: ${e.message}` }); } finally { Date.now = realNow; }
      const states = log.filter((e) => e.op === 'prChecks' || e.op === 'prMerge').map((e) => e.state ?? 'MERGE');
      return { sleeps, states };
    };
    const outage = [null, null, null, null, null, null]; // two minutes of it

    const young = await waitThrough(5000, [...outage, 'none', 'pending', 'success']);
    assertEq(young.states, ['none', 'pending', 'success', 'success', 'MERGE'], 'a PR opened just before the outage waits for the CI that registers after it');
    assertEq(young.sleeps, [...outage.map(() => 20000), 30000, 20000], 'six poll intervals, one settle pause, one poll round');

    const older = await waitThrough(10 * 60000, [null, 'none', 'pending', 'success']);
    assertEq(older.states, ['none', 'pending', 'success', 'success', 'MERGE'], 'an older PR whose read met the outage settles too');

    const during = await waitThrough(5000, ['none', 'none', ...outage, 'none', 'pending', 'success']);
    assertEq(during.states, ['none', 'none', 'none', 'pending', 'success', 'success', 'MERGE'], 'an outage inside the last settle round earns the "none" after it a settle of its own');

    const noCi = await waitThrough(5000, [...outage, 'none']);
    assertEq(noCi.states, ['none', 'none', 'none', 'none', 'MERGE'], 'a PR with no CI at all still merges once the settle is through');

    // Reads run one after another, so the first PR's read sits out the whole
    // outage and its sibling's answers at once. Checks could not register for
    // either, so the "none" the sibling reads settles just the same. Here
    // each PR's state follows the clock, in seconds: `out` is the outage,
    // `ciAt` when the PR's checks register, green 20 s later.
    const together = async (out, specs) => {
      const start = 1_800_000_000_000;
      let now = start;
      const at = () => (now - start) / 1000;
      Date.now = () => now;
      const log = [];
      const ids = Object.keys(specs);
      const checks = {};
      const createdAtFor = {};
      for (const repo of ids) {
        const { age, ciAt } = specs[repo];
        createdAtFor[`acme/${repo}#1`] = new Date(start - age * 1000).toISOString();
        checks[`acme/${repo}#1`] = () => {
          if (at() >= out[0] && at() < out[1]) throw new ForgeUnavailable('gh pr checks 1 failed: HTTP 502: 502 Bad Gateway');
          return { state: at() < ciAt ? 'none' : (at() < ciAt + 20 ? 'pending' : 'success'), url: 'u', failing: [] };
        };
      }
      try {
        await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--wait', '--prs', prsFile(root, ids.map((repo) => (
          { repo, owner: 'acme', name: repo, number: 1, id: `acme/${repo}#1`, url: `https://github.com/acme/${repo}/pull/1`, isWorkspace: false })))], {
          gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log, { createdAtFor, checks }),
          trackerFactory: fakeTrackerFactory(log), sleepFn: (ms) => { now += ms; },
        });
      } catch (e) { return `STOP: ${e.message}`; } finally { Date.now = realNow; }
      const last = Object.fromEntries(log.filter((e) => e.op === 'prChecks').map((e) => [e.id, e.state]));
      return Object.values(last);
    };
    assertEq(await together([0, 120], { app: { age: 100, ciAt: -50 }, api: { age: 100, ciAt: 150 } }), ['success', 'success'],
      'an outage the first PR waited out settles its sibling, too old for it otherwise');
    assertEq(await together([60, 180], { app: { age: 5, ciAt: 100 }, api: { age: 5, ciAt: 215 } }), ['success', 'success'],
      'an outage in the last settle round gives the sibling read after it both re-reads again');
  } finally { Date.now = realNow; clean(root); bares.forEach(clean); }
}

console.log('# --merge refuses a PR that targets another branch than the one recorded (gh:328)');
{
  // The approval and the merge method were recorded for the base --create
  // opened the PR against. Its base merged and deleted, the forge can
  // retarget the PR to the default branch, where neither applies.
  const { root, bares } = makeLauncher({});
  try {
    const entry = (repo, number, over = {}) => ({
      repo, mode: 'forge', owner: 'acme', name: repo, number, id: `acme/${repo}#${number}`,
      url: `https://github.com/acme/${repo}/pull/${number}`, base: 'integration/x', mergeApproval: 'auto', mergeMethod: 'merge', isWorkspace: false, ...over,
    });
    const api = entry('api', 1);
    const app = entry('app', 2);
    // A base that reads integration/x for the first `n` reads, main after.
    const movesAfter = (n) => { let reads = 0; return () => { reads += 1; return reads <= n ? 'integration/x' : 'main'; }; };
    const merge = async (prs, forge, flags = []) => {
      const log = [];
      let out = null;
      let err = null;
      try {
        out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:328', ...flags],
          { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log, forge), trackerFactory: fakeTrackerFactory(log), sleepFn: () => {} });
      } catch (e) { err = e; }
      const ids = (op) => log.filter((e) => e.op === op).map((e) => e.id);
      return { out, err, message: err?.message ?? '', merged: ids('prMerge'), checked: ids('prChecks'), closed: ids('closeIssue') };
    };
    const both = { 'acme/api#1': 'integration/x', 'acme/app#2': 'integration/x' };

    const steady = await merge([api, app], { baseFor: both });
    assertEq([steady.merged, steady.closed], [['acme/api#1', 'acme/app#2'], ['gh:328']], 'PRs still on the recorded base merge');

    const moved = await merge([api, app], { baseFor: { ...both, 'acme/app#2': 'main' } });
    assertEq([moved.merged, moved.checked, moved.closed], [[], [], []], 'one retargeted PR stops the run before the checks, its sibling unmerged');
    assert(/merged nothing/.test(moved.message) && moved.message.includes('app:') && !moved.message.includes('api:'), `the refusal names the PR that moved: ${moved.message}`);
    assert(moved.message.includes('integration/x') && /targets main now/.test(moved.message), `it names both branches: ${moved.message}`);
    assert(moved.message.includes('--create') && moved.message.includes('--repo api --base api=integration/x --repo app --base app=main'),
      `it says how to go on into the new base, for every repo not merged yet: ${moved.message}`);

    // The advice is a command somebody runs, and git allows a branch name to
    // hold what a shell acts on: such a name is quoted.
    const odd = await merge([app], { baseFor: { 'acme/app#2': "x$(id);it's" } });
    assert(odd.message.includes(`--repo app --base 'app=x$(id);it'\\''s'`), `an odd branch name is quoted: ${odd.message}`);

    const approved = await merge([entry('app', 2, { mergeApproval: 'operator' })], { baseFor: { 'acme/app#2': 'main' } }, ['--approved', '--skip-checks']);
    assertEq(approved.merged, [], 'neither --approved nor --skip-checks lets it through: both were said about the recorded base');

    // The base moves while --wait polls: seen again after the gate, before
    // the first merge, so the sibling ahead of it does not land either.
    let polls = 0;
    const waited = await merge([api, app], {
      baseFor: { ...both, 'acme/app#2': movesAfter(1) },
      checks: { 'acme/app#2': () => { polls += 1; return { state: polls === 1 ? 'pending' : 'success', url: 'u', failing: [] }; } },
    }, ['--wait']);
    assertEq([waited.merged, waited.closed], [[], []], 'a base that moved during the wait stops the run with nothing merged');
    assert(waited.message.includes('--base app=main'), `the same refusal: ${waited.message}`);

    // It moves after that, while the sibling merges: the adapter's own read
    // refuses it, and the run stops as it does for any failed merge.
    const late = await merge([api, app], { baseFor: { ...both, 'acme/app#2': movesAfter(2) } });
    assertEq([late.merged, late.closed], [['acme/api#1'], []], 'a base that moved last is refused at the merge itself');
    assert(/targets main now/.test(late.message) && late.message.includes('--base app=main') && /Still open: app:/.test(late.message), `it is named, with what to do: ${late.message}`);
    // Named again, a merged repo would get a second PR for the same branch.
    assert(!late.message.includes('--repo api'), `the repo that merged is not among those to create again: ${late.message}`);
    const rerun = await merge([api, app], { mergedIds: ['acme/api#1'], baseFor: { ...both, 'acme/app#2': 'main' } });
    assert(rerun.message.includes('--repo app --base app=main') && !rerun.message.includes('--repo api'), `nor when an earlier run merged it: ${rerun.message}`);

    const ws = entry('ws', 3, { repo: '.', isWorkspace: true });
    const wsDone = await merge([app, ws], { mergedIds: ['acme/ws#3'], baseFor: { 'acme/app#2': movesAfter(2), 'acme/ws#3': 'integration/x' } });
    assert(wsDone.message.includes('--repo app --base app=main') && !wsDone.message.includes('--repo .'), `nor a workspace PR merged by hand, when the project PR moves last: ${wsDone.message}`);
    assertEq(stillOpenFrom(wsDone.err), ['app: https://github.com/acme/app/pull/2'], 'which is not listed as still open either');

    // A sibling whose view failed may have merged. No list can be exact then.
    const blind = await merge([api, app], { viewErrors: { 'acme/api#1': new ForgeUnavailable('gh pr view failed: HTTP 502') }, baseFor: { ...both, 'acme/app#2': 'main' } });
    assert(/targets main now/.test(blind.message) && !blind.message.includes('--repo') && /[Rr]e-run --merge/.test(blind.message), `with a PR that could not be read, no flags are printed: ${blind.message}`);

    // While a merge is unconfirmed, which repos are left is not known yet.
    const unsure = await merge([api, app], { unconfirmedMergeIds: ['acme/api#1'], baseFor: { ...both, 'acme/app#2': movesAfter(2) } });
    assert(/Not confirmed: api:/.test(unsure.message) && !unsure.message.includes('--create') && /[Rr]e-run --merge first/.test(unsure.message),
      `an unconfirmed merge is settled before anything is created again: ${unsure.message}`);

    // A view that cannot be read stops nothing by itself, as before (gh:310):
    // the adapter reads the base before it sends the merge.
    const viewErrors = { 'acme/app#2': new Error('gh pr view failed: gh: Bad credentials (HTTP 401)') };
    const unread = await merge([app], { viewErrors, baseFor: both });
    assertEq(unread.merged, ['acme/app#2'], 'an unreadable view falls through to the merge, which checks the base');
    const unreadMoved = await merge([app], { viewErrors, baseFor: { 'acme/app#2': 'main' } });
    assertEq(unreadMoved.merged, [], 'and is refused there when the base moved');
    assert(unreadMoved.message.includes('--base app=main'), `with the same advice: ${unreadMoved.message}`);

    // Already merged is done, wherever it went; and an entry from before
    // bases were recorded was opened against the default branch.
    const done = await merge([app], { mergedIds: ['acme/app#2'], baseFor: { 'acme/app#2': 'main' } });
    assertEq([done.merged, done.closed], [[], ['gh:328']], 'a merged PR is not held to its base');
    const old = entry('app', 2, { base: undefined });
    assertEq((await merge([old], { baseFor: { 'acme/app#2': 'main' } })).merged, ['acme/app#2'], 'an entry with no base is held to the default branch, and merges into it');
    assertEq((await merge([old], { baseFor: { 'acme/app#2': 'integration/x' } })).merged, [], 'and is refused anywhere else');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --checks reads each entry state: forge through the adapter, local none');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const prs = [
      { repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'u1', isWorkspace: false },
      { repo: 'lone', mode: 'local', branch: 'feature/x', base: 'main' },
    ];
    const out = await run(['node', 'task-pr.mjs', '--checks', '--root', root, '--prs', prsFile(root, prs)],
      { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log, { checks: { 'acme/app#1': { state: 'pending', url: 'https://ci.example/1', failing: [], note: 'pipeline waiting on a manual job' } } }), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out, { checks: [
      { repo: 'app', mode: 'forge', state: 'pending', url: 'https://ci.example/1', failing: [], note: 'pipeline waiting on a manual job' },
      { repo: 'lone', mode: 'local', state: 'none', url: null, failing: [] },
    ] }, 'one check line per entry');
    assertEq(log.filter((e) => e.op === 'prMerge').length, 0, 'nothing merged by --checks');
    assertEq(log.filter((e) => e.op === 'closeIssue').length, 0, 'nothing closed by --checks');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a failed launcher pull is a reported flag, not a failed merge');
{
  const { root, bares } = makeLauncher({}, { launcherOrigin: true });
  try {
    const log = [];
    const prs = [{ repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false }];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:163'],
      { gitFn: gitWith([pullFails]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.pullFailed, true, 'the pull failure is flagged in the JSON');
    assertEq(out.closed, 'gh:163', 'the issue still closes once every PR merged');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# the launcher pull pins merge mode on its own command line');
{
  // --ff-only alone does not keep `git pull` from rebasing: with pull.rebase
  // set it runs a rebase, and a rebase refuses to start while the tree has
  // uncommitted changes (gh:303). --no-rebase outranks pull.rebase and
  // branch.<name>.rebase alike — `-c pull.rebase=false` would lose to the
  // per-branch setting. This is the command; the real-origin block below is
  // the behavior.
  const { root, bares } = makeLauncher({}, { launcherOrigin: true });
  try {
    const log = [];
    const gitFn = gitWith([pullOk]);
    const prs = [{ repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false }];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:303'],
      { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.pullFailed, undefined, 'no pull failure is reported');
    assertEq(gitFn.calls.filter((c) => c.args.includes('pull')).map((c) => c.args.slice(2)),
      [['pull', '--no-rebase', '--ff-only']], 'the launcher is pulled once, with --no-rebase on the command line');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a launcher with a rebase setting still fast-forwards over an unrelated uncommitted edit');
{
  // The pull runs for real here. Advance the launcher's origin the way
  // another machine pushing would: a second clone commits `file` and pushes.
  // Returns the clone, for the test to clean up, and the commit a
  // fast-forward lands on.
  const pushToLauncherOrigin = (root, file, content) => {
    const clone = mkdtempSync(join(tmpdir(), 'task-pr-launcher-push-'));
    // The fixture's bare origins keep git's default HEAD, a branch nothing
    // was pushed to — only main was — so the clone names what to check out.
    git(dirname(clone), ['clone', '-q', '-b', 'main', git(root, ['remote', 'get-url', 'origin']).trim(), clone]);
    writeFileSync(join(clone, file), content);
    git(clone, ['add', '-A']);
    git(clone, ['commit', '-q', '-m', `upstream: ${file}`]);
    git(clone, ['push', '-q']);
    return { clone, commit: git(clone, ['rev-parse', 'HEAD']).trim() };
  };

  // One launcher per setting: configured, its origin advanced, an
  // uncommitted edit left in .gitignore, the pull run for real, and what the
  // test needs read back from the repository.
  const pullWith = async (config, { rewriteGitignore = false } = {}) => {
    const { root, bares } = makeLauncher({}, { launcherOrigin: true });
    const scratch = [...bares];
    try {
      for (const [key, value] of Object.entries(config)) git(root, ['config', key, value]);
      // The incoming commit adds a file of its own — or rewrites .gitignore,
      // when the launcher's edit is meant to be in its way.
      const incoming = rewriteGitignore
        ? pushToLauncherOrigin(root, '.gitignore', '.claude/worktrees/\nrepos\n# from upstream\n')
        : pushToLauncherOrigin(root, 'upstream.md', 'from upstream\n');
      scratch.push(incoming.clone);
      const gitignore = join(root, '.gitignore');
      writeFileSync(gitignore, `${readFileSync(gitignore, 'utf-8')}# my own note\n`);
      const before = git(root, ['rev-parse', 'HEAD']).trim();
      const log = [];
      const prs = [{ repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false }];
      const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:303'],
        { gitFn: gitWith(), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
      const head = git(root, ['rev-parse', 'HEAD']).trim();
      return {
        out,
        fastForwarded: head === incoming.commit,
        leftWhereItWas: head === before,
        // Tracked changes only: the PRs file above is untracked.
        tree: git(root, ['status', '--porcelain', '--untracked-files=no']).trim(),
        editKept: readFileSync(gitignore, 'utf-8').endsWith('# my own note\n'),
      };
    } finally { scratch.forEach(clean); }
  };

  // The reported case: pull.rebase=true and an edit in a file the incoming
  // commit never touches.
  const reported = await pullWith({ 'pull.rebase': 'true' });
  assertEq(reported.out.pullFailed, undefined, 'pull.rebase=true: the pull is not reported failed');
  assertEq(reported.fastForwarded, true, 'pull.rebase=true: the launcher caught up with its origin');
  assertEq([reported.editKept, reported.tree], [true, 'M .gitignore'], 'pull.rebase=true: the edit is still there, uncommitted');

  // branch.<name>.rebase is the same setting for one branch, and it outranks
  // pull.rebase — so `-c pull.rebase=false` on the pull would not cover it.
  const perBranch = await pullWith({ 'branch.main.rebase': 'true' });
  assertEq(perBranch.out.pullFailed, undefined, 'branch.main.rebase=true: the pull is not reported failed');
  assertEq(perBranch.fastForwarded, true, 'branch.main.rebase=true: the launcher caught up with its origin');
  assertEq([perBranch.editKept, perBranch.tree], [true, 'M .gitignore'], 'branch.main.rebase=true: the edit is still there, uncommitted');

  // Pinning merge mode is not permission to overwrite: an edit to a file the
  // fast-forward changes still stops the pull — and a stopped pull is a
  // reported flag, not a failed merge.
  const inTheWay = await pullWith({ 'pull.rebase': 'true' }, { rewriteGitignore: true });
  assertEq(inTheWay.out.pullFailed, true, 'an edit the fast-forward would overwrite still fails the pull');
  assertEq(inTheWay.leftWhereItWas, true, 'the launcher did not move');
  assertEq([inTheWay.editKept, inTheWay.tree], [true, 'M .gitignore'], 'the edit is untouched');
  assertEq(inTheWay.out.closed, 'gh:303', 'the issue still closes');
}

console.log('# the pull is skipped when the launcher is not on its default branch');
{
  const { root, bares } = makeLauncher({});
  try {
    git(root, ['checkout', '-q', '-b', 'feature/side']);
    const log = [];
    const gitFn = gitWith([pullOk]);
    const prs = [{ repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false }];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, prs), '--work-item', 'gh:163'],
      { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.pullSkipped, 'launcher on feature/side', 'the skip names the branch the launcher is on');
    assertEq(gitFn.calls.filter((c) => c.args.includes('pull')).length, 0, 'no pull was attempted');
    assertEq(out.closed, 'gh:163', 'the issue still closes');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# the pull is skipped for a local workspace repo or a launcher with no upstream');
{
  // A project-only task whose workspace repo is local: no forge merge of
  // "." happened, so there is nothing for a launcher pull to fetch.
  const local = makeLauncher({ app: 'git@github.com:acme/app.git' });
  try {
    const wsPath = join(local.root, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsPath, 'utf-8'));
    ws.workspace.merge = 'local';
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));
    const log = [];
    const gitFn = gitWith([pullOk]);
    const prs = [{ repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false }];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', local.root, '--prs', prsFile(local.root, prs), '--work-item', 'gh:163'],
      { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.pullSkipped, 'workspace repo is local', 'the skip names the local workspace repo');
    assertEq(out.pullFailed, undefined, 'no false pullFailed');
    assertEq(gitFn.calls.filter((c) => c.args.includes('pull')).length, 0, 'no pull was attempted');
  } finally { clean(local.root); local.bares.forEach(clean); }

  // A launcher with an origin but no upstream for its default branch: the
  // pull would fail with "no tracking information", which is a skip, not a
  // failure of anything that mattered.
  const untracked = makeLauncher({ app: 'git@github.com:acme/app.git' }, { launcherOrigin: 'forge' });
  try {
    const log = [];
    const gitFn = gitWith([pullOk]);
    const prs = [{ repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false }];
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', untracked.root, '--prs', prsFile(untracked.root, prs), '--work-item', 'gh:163'],
      { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.pullSkipped, 'launcher has no upstream', 'the skip names the missing upstream');
    assertEq(out.pullFailed, undefined, 'no false pullFailed');
    assertEq(gitFn.calls.filter((c) => c.args.includes('pull')).length, 0, 'no pull was attempted');
  } finally { clean(untracked.root); untracked.bares.forEach(clean); }
}

console.log('# --merge tolerates a UTF-8 BOM in the PRs file');
{
  const { root, bares } = makeLauncher({});
  try {
    const log = [];
    const prs = [{ repo: 'app', owner: 'acme', name: 'app', number: 1, id: 'acme/app#1', url: 'https://github.com/acme/app/pull/1', isWorkspace: false }];
    const bomFile = join(root, 'bom.json');
    writeFileSync(bomFile, `﻿${JSON.stringify({ prs, empty: [] })}`);
    const out = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', bomFile, '--work-item', 'gh:163'],
      { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.merged.map((m) => m.repo), ['app'], 'the BOM-prefixed file parses and merges');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# settings by base: patterns, first match, defaults, typos anywhere (gh:313)');
{
  const { root, bares } = makeLauncher({ app: 'none' });
  try {
    const wsPath = join(root, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsPath, 'utf-8'));
    const set = (fields, target = ws.repos.app) => { Object.assign(target, fields); writeFileSync(wsPath, JSON.stringify(ws, null, 2)); };
    assertEq(mergeMethodFor(root, 'app', 'main'), 'squash', 'the default method is squash');
    set({
      mergeApproval: { 'integration/hold': 'operator', 'integration/*': 'auto' },
      mergeMethod: { 'integration/*': 'merge' },
    });
    assertEq(mergeApprovalFor(root, 'app', 'integration/wave-3'), 'auto', 'a pattern matches');
    assertEq(mergeApprovalFor(root, 'app', 'integration/team/wave-3'), 'auto', '* crosses slashes');
    assertEq(mergeApprovalFor(root, 'app', 'integration/hold'), 'operator', 'the first matching pattern wins');
    assertEq(mergeApprovalFor(root, 'app', 'main'), 'ask', 'a base no pattern matches gets the default');
    assertEq(mergeApprovalFor(root, 'app', 'old-integration/x'), 'ask', 'a pattern matches the whole name, not a part of it');
    assertEq(mergeApprovalFor(root, '.', 'integration/wave-3'), 'ask', "a repo's map does not leak to the workspace repo");
    assertEq(mergeMethodFor(root, 'app', 'integration/wave-3'), 'merge', 'the method follows the base');
    assertEq(mergeMethodFor(root, 'app', 'main'), 'squash', 'and stays squash elsewhere');
    set({ mergeMethod: 'rebase' });
    assertEq(mergeMethodFor(root, 'app', 'main'), 'rebase', 'one value covers every base');
    set({ mergeMethod: 'rebase' }, ws.workspace);
    assertEq(mergeMethodFor(root, '.', 'main'), 'rebase', 'workspace.mergeMethod is the workspace repo');
    set({ mergeApproval: { main: 'ask', 'integration/*': 'atuo' } });
    await rejects(async () => mergeApprovalFor(root, 'app', 'main'), 'a typo in the map throws even for a base it does not cover', 'repos.app.mergeApproval["integration/*"]');
    set({ mergeApproval: ['auto'] });
    await rejects(async () => mergeApprovalFor(root, 'app', 'main'), 'an array is not a map', 'repos.app.mergeApproval');
  } finally { clean(root); bares.forEach(clean); }
}

// Puts an integration branch one commit ahead of main in a repo's source
// clone, as a local branch or as the remote-tracking ref a fetch would leave.
function addIntegration(root, repo, name, { remote = true } = {}) {
  const dir = join(root, 'repos', repo);
  const tree = git(dir, ['rev-parse', 'main^{tree}']).trim();
  const sha = git(dir, ['commit-tree', tree, '-p', 'main', '-m', 'feat: already on the integration branch']).trim();
  git(dir, ['update-ref', remote ? `refs/remotes/origin/${name}` : `refs/heads/${name}`, sha]);
}

console.log('# a task into an integration branch: counted over it, PR against it, merged its way, workspace PR last (gh:313)');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git' }, { launcherOrigin: 'forge' });
  const scratch = mkdtempSync(join(tmpdir(), 'task-pr-base-'));
  try {
    const wsPath = join(root, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsPath, 'utf-8'));
    ws.repos.app.mergeApproval = { 'integration/*': 'auto' };
    ws.repos.app.mergeMethod = { 'integration/*': 'merge' };
    writeFileSync(wsPath, JSON.stringify(ws, null, 2));
    addIntegration(root, 'app', 'integration/wave-3');

    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x', base: 'integration/wave-3' });
    assertEq(git(wt.path, ['log', '-1', '--format=%s']).trim(), 'feat: already on the integration branch', 'the worktree starts from the integration branch');
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: app']);
    const wsWt = createTaskWorktree(root, { repo: '.', branch: 'feature/x' });
    git(wsWt.path, ['commit', '-q', '--allow-empty', '-m', 'docs: context']);
    reconcile(root, { sessionId: 'sid', name: 'worker' });
    addTask(root, 'worker', { workItem: 'gh:7', branch: 'feature/x', repo: 'app', base: 'integration/wave-3' });
    addTask(root, 'worker', { workItem: 'gh:7', branch: 'feature/x', repo: '.' });

    const body = join(scratch, 'body.md');
    writeFileSync(body, 'Summary.\n');
    const log = [];
    const create = argvCreate(['--root', root, '--branch', 'feature/x', '--chat', 'worker', '--work-item', 'gh:7', '--body-file', `app=${body}`, '--body-file', `.=${body}`]);
    const out = await run(create, { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) });
    assertEq(out.prs.map((p) => [p.repo, p.base, p.commits, p.mergeApproval, p.mergeMethod]),
      [['app', 'integration/wave-3', 1, 'auto', 'merge'], ['.', 'main', 1, 'ask', 'squash']], 'each entry carries its own base, count and settings');
    assertEq(log.filter((e) => e.op === 'prCreate').map((e) => [e.repo, e.base]),
      [['acme/app', 'integration/wave-3'], ['acme/workspace', 'main']], 'each PR is opened against its base');

    // An open PR for the branch against another base is not this task's PR.
    const other = [];
    await run(create, { gitFn: gitWith([pushOk]),
      forgeFactory: fakeForgeFactory(other, { openPrsFor: { 'acme/app': [{ number: 5, url: 'u', headRefName: 'feature/x', baseRefName: 'main' }] } }),
      trackerFactory: fakeTrackerFactory(other) });
    assert(other.some((e) => e.op === 'prCreate' && e.repo === 'acme/app'), 'a PR against main is not reused for the integration base');

    const file = join(scratch, 'prs.json');
    writeFileSync(file, JSON.stringify(out));
    const mergeLog = [];
    const merged = await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file, '--work-item', 'gh:7'],
      { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(mergeLog, { baseFor: Object.fromEntries(out.prs.map((p) => [p.id, p.base])) }), trackerFactory: fakeTrackerFactory(mergeLog) });
    assertEq(mergeLog.filter((e) => e.op === 'prMerge').map((e) => [e.repo, e.strategy, e.deleteBranch]),
      [['acme/app', 'merge', true], ['acme/workspace', 'squash', true]], 'the project merges its way first, the workspace last');
    assertEq(merged.closed, 'gh:7', 'the issue closes, with checks at none and no --approved');

    // The project PR retargeted after the workspace PR had merged (gh:328):
    // the flags the refusal prints, given to the same --create, reuse the PR
    // under main's own settings and leave the merged repo alone.
    const merges = [];
    let refusal = '';
    try {
      await run(['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', file],
        { gitFn: gitWith([pullOk]), forgeFactory: fakeForgeFactory(merges, { mergedIds: [out.prs[1].id] }), trackerFactory: fakeTrackerFactory(merges) });
    } catch (e) { refusal = e.message; }
    const flags = (refusal.match(/(?:--(?:repo|base) [^\s,]+ ?)+/)?.[0] ?? '').trim().split(' ');
    assertEq(flags, ['--repo', 'app', '--base', 'app=main'], 'the refusal prints the flags for the repo that is left');
    const again = [];
    const followed = await run([...create, ...flags], { gitFn: gitWith([pushOk]), trackerFactory: fakeTrackerFactory(again),
      forgeFactory: fakeForgeFactory(again, { openPrsFor: { 'acme/app': [{ number: 101, url: 'u', headRefName: 'feature/x', baseRefName: 'main' }] } }) });
    assertEq(followed.prs.map((p) => [p.repo, p.number, p.base, p.mergeApproval, p.mergeMethod]), [['app', 101, 'main', 'ask', 'squash']], "the same PR, under main's own settings");
    assertEq(again.filter((e) => e.op === 'prCreate'), [], 'and no second PR for anything');

    // --base wins over the record.
    const flagged = await run([...create, '--base', 'app=main'],
      { gitFn: gitWith([pushOk]), forgeFactory: fakeForgeFactory([]), trackerFactory: fakeTrackerFactory([]) });
    assertEq(flagged.prs.map((p) => [p.repo, p.base, p.commits]), [['app', 'main', 2], ['.', 'main', 1]], '--base overrides the recorded base');
  } finally { clean(root); bares.forEach(clean); clean(scratch); }
}

console.log('# a base that cannot work refuses before any push (gh:313)');
{
  const { root, bares } = makeLauncher({ app: 'git@github.com:acme/app.git', lone: 'none' });
  try {
    for (const repo of ['app', 'lone']) {
      const wt = createTaskWorktree(root, { repo, branch: 'feature/x' });
      git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: x']);
    }
    // A local branch alone is not enough for a forge repo: the PR needs it on origin.
    addIntegration(root, 'app', 'integration/local-only', { remote: false });
    const tryBase = async (base, msg, expect, repos = ['app']) => {
      const gitFn = gitWith([pushOk]);
      const log = [];
      await rejects(() => run(argvCreate(['--root', root, '--branch', 'feature/x', ...repos.flatMap((r) => ['--repo', r]), '--base', base]),
        { gitFn, forgeFactory: fakeForgeFactory(log), trackerFactory: fakeTrackerFactory(log) }), msg, expect);
      assert(!gitFn.calls.some((c) => c.args.includes('push')) && log.length === 0, `${msg}: nothing pushed or opened`);
    };
    await tryBase('app=integration/gone', 'a base missing on origin', 'does not exist on origin');
    await tryBase('app=integration/local-only', 'a base that is only local', 'does not exist on origin');
    await tryBase('lone=integration/gone', 'a base missing from a local repo', 'does not exist in its source clone', ['lone']);
    await tryBase('app=feature/x', 'the task branch as its own base', "the task's own branch");
    await tryBase('lone=main', 'a base for a repo outside the task', 'not part of this task');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# a local integration base is fast-forwarded without leaving the default branch (gh:313)');
{
  const { root, bares } = makeLauncher({ app: 'none' });
  try {
    const app = join(root, 'repos', 'app');
    addIntegration(root, 'app', 'integration/w', { remote: false });
    const wt = createTaskWorktree(root, { repo: 'app', branch: 'feature/x', base: 'integration/w' });
    git(wt.path, ['commit', '-q', '--allow-empty', '-m', 'feat: local work']);
    const deps = { gitFn: gitWith(), forgeFactory: fakeForgeFactory([]), trackerFactory: fakeTrackerFactory([]) };
    const out = await run(argvCreate(['--root', root, '--branch', 'feature/x', '--repo', 'app', '--base', 'app=integration/w']), deps);
    assertEq(out.prs.map((p) => [p.mode, p.base, p.commits]), [['local', 'integration/w', 1]], 'the local entry carries its base');
    const merge = ['node', 'task-pr.mjs', '--merge', '--root', root, '--prs', prsFile(root, out.prs)];
    const main = git(app, ['rev-parse', 'main']);

    // Diverged first: the base moved on, so the merge must refuse and leave it.
    const before = git(app, ['rev-parse', 'integration/w']).trim();
    const moved = git(app, ['commit-tree', 'main^{tree}', '-p', before, '-m', 'moved on']).trim();
    git(app, ['update-ref', 'refs/heads/integration/w', moved]);
    await rejects(() => run(merge, deps), 'a diverged integration base refuses', 'rebase the task branch onto integration/w');
    assertEq(git(app, ['rev-parse', 'integration/w']).trim(), moved, 'and is left where it was');
    git(app, ['update-ref', 'refs/heads/integration/w', before]);

    await run(merge, deps);
    assertEq(git(app, ['log', '-1', '--format=%s', 'integration/w']).trim(), 'feat: local work', 'the integration branch moved to the task branch');
    assertEq([git(app, ['branch', '--show-current']).trim(), git(app, ['rev-parse', 'main'])], ['main', main], 'the clone stays on an untouched main');
    const again = await run(merge, deps);
    assertEq(again.merged.map((m) => m.repo), ['app'], 'a re-run counts it as merged');
  } finally { clean(root); bares.forEach(clean); }
}

console.log('# --base parsing (gh:313)');
{
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b', '--repo', 'app', '--base', 'main'])), '--base needs repo=branch', '--base expects');
  await rejects(() => run(argvCreate(['--root', '/w', '--branch', 'b', '--repo', 'app', '--base', 'app=a', '--base', 'app=b'])), 'one base per repo', 'twice');
  await rejects(() => run(['node', 'task-pr.mjs', '--merge', '--root', '/w', '--prs', 'x.json', '--base', 'app=a']), '--base is --create\'s alone', 'only valid with --create');
  assertEq([...parseArgs(argvCreate(['--root', '/w', '--branch', 'b', '--repo', '.', '--base', '.=integration/w'])).bases], [['.', 'integration/w']], 'the workspace repo takes a base too');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
