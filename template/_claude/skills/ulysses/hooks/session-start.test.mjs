#!/usr/bin/env node
// Tests for the session-start hook.
// Run: node template/_claude/skills/ulysses/hooks/session-start.test.mjs
//
// Three kinds of case. Most call the hook's helpers directly. The repo-remotes
// cases and the legacy-session cases at the end run the hook itself, against
// a real workspace built in a temp directory the way session-end.test.mjs
// builds its fixture, and the last one switches the hook off from workspace.json.
//
// The config summary must state what workspace.json says — never a default the
// scripts don't apply: broken tracker/forge/repos values surface as
// `invalid`, and an unset forge type surfaces as origin-picked. sessionModel
// is not in the line at all: nothing routes on it, and an older workspace
// still holds "session", which printed would read as the lifecycle in use.
//
// The legacy-session nudge counts the sessions directory and nothing else:
// an entry whose name does not start with a dot is a legacy session, so an
// archive alone is none, and workspace.sessionModel is never consulted.
//
// The account line (gh:278) is three helpers from lib/team-roster.mjs, tested
// here with a spawn standing in for gh: which accounts a workspace is set to
// run as, the line that says gh's active account is another one, and the call
// the hook makes — which asks gh nothing until an account is set.
import { execFileSync, spawnSync } from 'child_process';
import {
  cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync, existsSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { configSummary, setupHint } from './_utils.mjs';
import { workspaceAccounts, accountMismatchLine, accountLine } from '../lib/team-roster.mjs';

let failed = 0;
let passed = 0;

function assert(cond, msg) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${msg}`);
  }
}

function assertEq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${msg}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

console.log('# session-start configSummary');

// 1. Fully configured: every field printed, primary repo marked
assertEq(
  configSummary({
    workspace: {
      sessionModel: 'task',
      tracker: { type: 'github-issues', repo: 'acme/monorepo' },
      forge: { type: 'gitlab' },
    },
    repos: {
      'my-app': { remote: 'git@github.com:acme/my-app.git', branch: 'main', primary: true },
      'my-api': { remote: 'git@github.com:acme/my-api.git', branch: 'main' },
    },
  }),
  'tracker: github-issues on acme/monorepo | forge: gitlab | repos: my-app (primary), my-api',
  'a fully configured workspace prints every field',
);

// 2. Fresh-scaffold shape: the template's own values
assertEq(
  configSummary({
    workspace: { name: 'demo', tracker: null, forge: { type: 'github' } },
    repos: {},
  }),
  'tracker: off | forge: github | repos: none',
  'a fresh scaffold summarizes to its defaults',
);

// 3. Absent everything: an unset forge type leaves each repo's origin to
//    pick its adapter
assertEq(
  configSummary({}),
  'tracker: off | forge: auto (from origin) | repos: none',
  'an empty config degrades without inventing values',
);
assertEq(
  configSummary({ workspace: { forge: {} } }),
  'tracker: off | forge: auto (from origin) | repos: none',
  'a forge object without a type is origin-picked, not "github"',
);

// 4. sessionModel is left out whatever it holds — the legacy value most of
//    all, since printed it would say the workspace is on the session model
const WITHOUT_SESSION_MODEL = 'tracker: off | forge: auto (from origin) | repos: none';
for (const sessionModel of ['session', 'task', '', '   ', null, 5]) {
  assertEq(
    configSummary({ workspace: { sessionModel } }),
    WITHOUT_SESSION_MODEL,
    `sessionModel ${JSON.stringify(sessionModel)} is not in the line`,
  );
}

// 5. Tracker without a type — the adapter would throw, so the line says so
assertEq(
  configSummary({ workspace: { tracker: { repo: 'acme/monorepo' } } }),
  'tracker: invalid (no type) | forge: auto (from origin) | repos: none',
  'a tracker object without a type is invalid (no type)',
);

// 6. A truthy non-object tracker — nothing createTracker could take
assertEq(
  configSummary({ workspace: { tracker: 'github-issues' } }),
  'tracker: invalid | forge: auto (from origin) | repos: none',
  'a non-object tracker is invalid',
);

// 7. Forge: false disables forge ops; a string forge is not a config
assertEq(
  configSummary({ workspace: { forge: false } }),
  'tracker: off | forge: off | repos: none',
  'forge: false prints off',
);
assertEq(
  configSummary({ workspace: { forge: 'gitlab' } }),
  'tracker: off | forge: invalid | repos: none',
  'a string forge is invalid',
);

// 8. Repos: absent/null reads as an empty manifest (what the scripts see via
//    `Object.keys(repos || {})`); anything else non-object is invalid
assertEq(
  configSummary({ repos: null }),
  'tracker: off | forge: auto (from origin) | repos: none',
  'repos: null is an empty manifest, not invalid',
);
assertEq(
  configSummary({ repos: ['my-app'] }),
  'tracker: off | forge: auto (from origin) | repos: invalid',
  'an array repos value is invalid',
);
assertEq(
  configSummary({ repos: 'my-app' }),
  'tracker: off | forge: auto (from origin) | repos: invalid',
  'a string repos value is invalid',
);
assertEq(
  configSummary({ repos: { 'my-app': { primary: true }, 'my-api': {} } }),
  'tracker: off | forge: auto (from origin) | repos: my-app (primary), my-api',
  'repos entries print with primary marked',
);

console.log('# session-start setupHint (gh:130)');

// 9. Fully set up machine: no hint
assertEq(
  setupHint({ initialized: true, missingRepos: [], hasUser: true, hasClaudeLocal: true }),
  null,
  'a complete setup prints no hint',
);

// 10. Teammate's fresh clone: initialized, nothing local — points at join
assertEq(
  setupHint({ initialized: true, missingRepos: ['my-app', 'my-api'], hasUser: false, hasClaudeLocal: false }),
  'Setup incomplete (missing repos: my-app, my-api; no user set in .claude/settings.local.json). Run /workspace-init to join this workspace — it sets up only what this machine is missing.',
  'a fresh clone of an initialized workspace is told to join',
);

// 11. User set but CLAUDE.local.md missing still counts as incomplete
assertEq(
  setupHint({ initialized: true, missingRepos: [], hasUser: true, hasClaudeLocal: false }),
  'Setup incomplete (no CLAUDE.local.md). Run /workspace-init to join this workspace — it sets up only what this machine is missing.',
  'a missing CLAUDE.local.md is reported when the user is set',
);

// 12. Never-initialized workspace keeps the initialize wording
assertEq(
  setupHint({ initialized: false, missingRepos: ['my-app'], hasUser: true, hasClaudeLocal: true }),
  'Setup incomplete (missing repos: my-app). Run /workspace-init to initialize this workspace.',
  'an uninitialized workspace is told to initialize, not join',
);

console.log('# session-start account line (gh:278)');

// 12b. The accounts a workspace is set to run as: `account` on
//      workspace.forge and on workspace.tracker, in that order, one per
//      block. A value that is not a GitHub login is left out — the adapters
//      refuse it with an error of their own — so nothing unshaped reaches a
//      session's context from here.
assertEq(
  workspaceAccounts({ workspace: { forge: { type: 'github', account: 'octo-work' }, tracker: { type: 'github-issues', account: 'octo-bot' } } }),
  [{ kind: 'forge', account: 'octo-work' }, { kind: 'tracker', account: 'octo-bot' }],
  'both accounts, forge first',
);
assertEq(
  workspaceAccounts({ workspace: { forge: { account: 'octo-work' }, tracker: null } }),
  [{ kind: 'forge', account: 'octo-work' }],
  'a block alone',
);
assertEq(
  workspaceAccounts({ workspace: { forge: { type: 'github' }, tracker: { type: 'github-issues', writeIdentity: { tokenCommand: ['mint-token'], operations: 'all' } } } }),
  [],
  'no account anywhere is an empty list',
);
assertEq(workspaceAccounts({ workspace: { forge: false, tracker: 'github-issues' } }), [],
  'a forge switched off, and a tracker that is not a block, carry none');
assertEq(workspaceAccounts({ workspace: { forge: { account: 'octo work' }, tracker: { account: '' } } }), [],
  'a value that is not a login is left out');
assertEq(workspaceAccounts({ workspace: {} }), [], 'an empty workspace');
assertEq(workspaceAccounts({}), [], 'no workspace block');
assertEq(workspaceAccounts(null), [], 'no config at all');

// 12c. The line. It names gh's active account and the one the workspace runs
//      as, and says what each covers: Ulysses's own calls and pushes take the
//      workspace account's token, while a bare gh command in the chat is
//      still the active account's. Logins compare ignoring case, as GitHub
//      does.
const WORK = [{ kind: 'forge', account: 'octo-work' }];
const MISMATCH = "gh's active account is octo-personal; this workspace runs as octo-work. "
  + "Ulysses uses octo-work's token for its own calls and pushes, but a bare gh command here acts as octo-personal.";
assertEq(accountMismatchLine(WORK, 'octo-personal'), MISMATCH, 'an active account that is another one gives the line, naming both');
assertEq(
  accountMismatchLine([{ kind: 'forge', account: 'octo-work' }, { kind: 'tracker', account: 'octo-work' }], 'octo-personal'),
  MISMATCH,
  'the same account on both blocks reads as one',
);
assert(accountMismatchLine(WORK, 'octo-work') === null, 'a match gives no line');
assert(accountMismatchLine(WORK, 'Octo-Work') === null, 'nor does the same account in another case');
assert(
  accountMismatchLine([{ kind: 'forge', account: 'octo-work' }, { kind: 'tracker', account: 'octo-bot' }], 'octo-bot') === null,
  'nor does an active account that is one of the two',
);
assertEq(
  accountMismatchLine([{ kind: 'forge', account: 'octo-work' }, { kind: 'tracker', account: 'octo-bot' }], 'octo-personal'),
  "gh's active account is octo-personal; this workspace runs as octo-work for its forge and as octo-bot for its tracker. "
    + 'Ulysses uses their tokens for its own calls and pushes, but a bare gh command here acts as octo-personal.',
  'two accounts name which is which',
);
assert(accountMismatchLine(WORK, null) === null, 'no active login read gives no line');
assert(accountMismatchLine(WORK, 'not a login') === null, 'nor does an answer that is not a login');
assert(accountMismatchLine([], 'octo-personal') === null, 'nor does a workspace with no account');
assert(accountMismatchLine([{ kind: 'forge', account: 'octo work' }, WORK[0]], 'octo-personal') === MISMATCH,
  'an account of no known shape is passed over, and the others still give their line');

// 12d. The call the hook makes. A spawn stands in for gh; every call is
//      recorded and answered alike.
function fakeGh(answer) {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return answer();
  };
  spawnFn.calls = calls;
  return spawnFn;
}
const ACCOUNTED = {
  workspace: {
    forge: { type: 'github', account: 'octo-work' },
    tracker: { type: 'github-issues', repo: 'acme/tracker', account: 'octo-work' },
  },
};
{
  const gh = fakeGh(() => ({ status: 0, stdout: 'octo-personal\n', stderr: '' }));
  assertEq(accountLine(ACCOUNTED, { spawnFn: gh }), MISMATCH, 'a mismatch gives the line');
  assertEq(gh.calls.map((c) => [c.cmd, ...c.args]), [['gh', 'config', 'get', '-h', 'github.com', 'user']], 'gh is asked once, for its config');
}
{
  const gh = fakeGh(() => ({ status: 0, stdout: 'Octo-Work\n', stderr: '' }));
  assertEq(accountLine(ACCOUNTED, { spawnFn: gh }), null, 'a match gives no line');
  assertEq(gh.calls.length, 1, 'though gh was asked');
}
for (const [why, answer] of [
  ['a non-zero exit', () => ({ status: 1, stdout: '', stderr: 'config.yml: permission denied' })],
  ['an empty answer', () => ({ status: 0, stdout: '\n', stderr: '' })],
  ['a gh that cannot start', () => ({ error: new Error('spawnSync gh ENOENT'), status: null, stdout: '' })],
  ['a gh that does not finish in time', () => ({ error: Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null, stdout: '' })],
  ['an answer that is not a login', () => ({ status: 0, stdout: 'unknown flag: --user\n', stderr: '' })],
  ['a spawn that throws', () => { throw new Error('ENOENT'); }],
]) {
  assertEq(accountLine(ACCOUNTED, { spawnFn: fakeGh(answer) }), null, `${why} gives no line`);
}
{
  const gh = fakeGh(() => ({ status: 0, stdout: 'octo-personal\n', stderr: '' }));
  assertEq(
    accountLine({ workspace: { forge: { type: 'github' }, tracker: { type: 'github-issues', repo: 'acme/tracker' } } }, { spawnFn: gh }),
    null,
    'no account gives no line',
  );
  assertEq(accountLine({}, { spawnFn: gh }), null, 'nor does an empty workspace');
  assertEq(accountLine(null, { spawnFn: gh }), null, 'nor does a missing config');
  assertEq(accountLine({ workspace: { forge: { account: 'not a login' } } }, { spawnFn: gh }), null, 'nor does an account no adapter would accept');
  assertEq(gh.calls, [], 'and no gh ran at all');
}

console.log('# session-start hook: repo remotes');

// Each case builds a real workspace in a temp directory (a workspace repo, a
// project repo with a bare origin, and the Ulysses plugin copied into
// .claude/skills/ulysses/ the way the CLI installs it) and runs the hook as a
// subprocess with a SessionStart payload on stdin, from a directory that is
// not the workspace. The hook takes its workspace from CLAUDE_PROJECT_DIR,
// never from its own location, so the fixture names the root in the child's
// environment — the variable Claude Code sets when it runs a hook. HOME is
// pointed into the fixture as well, because the hook reads the session
// registry from there.
const gitForHook = spawnSync('git', ['--version'], { encoding: 'utf-8' });
if (gitForHook.error || gitForHook.status !== 0) {
  console.log('  (skip: git is not available on this machine)');
} else {
  // The plugin this hook ships in (template/_claude/skills/ulysses/, next to
  // this file's directory), and where a workspace installs it.
  const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const installed = (fx, ...rel) => join(fx.ws, '.claude', 'skills', 'ulysses', ...rel);

  // repoRemotes, when given, is written to workspace.json as-is.
  function makeRepoRemotesFixture({ repoRemotes } = {}) {
    // realpath: macOS tmpdir() is a /var → /private/var symlink. The root
    // reaches the hook as it is spelled here, while git reports paths by
    // their real name.
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'ss-remotes-')));
    const ws = join(base, 'ws');
    const cwd = join(base, 'cwd');
    const home = join(base, 'home');
    writeFileSync(join(base, 'gitconfig'), '');
    mkdirSync(ws);
    mkdirSync(cwd);
    mkdirSync(home);
    // Hermetic git: a fixed identity and an empty global config, so the
    // user's signing, hooks, or default-branch settings cannot change the
    // outcome. CLAUDE_PROJECT_DIR is what tells the hook where the workspace
    // is; nothing else does, as the hook runs from elsewhere.
    const env = {
      ...process.env,
      CLAUDE_PROJECT_DIR: ws,
      HOME: home,
      USERPROFILE: home,
      GIT_CONFIG_GLOBAL: join(base, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    };
    const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf-8', stdio: 'pipe' });

    git(ws, 'init', '-q', '-b', 'main');
    cpSync(PLUGIN_DIR, join(ws, '.claude', 'skills', 'ulysses'), { recursive: true });
    const workspace = { name: 'fixture', scratchpadDir: 'workspace-scratchpad', workSessionsDir: 'work-sessions' };
    if (repoRemotes !== undefined) workspace.repoRemotes = repoRemotes;
    writeFileSync(join(ws, 'workspace.json'), JSON.stringify({
      workspace,
      repos: { app: { remote: 'none', branch: 'main' } },
    }, null, 2));
    writeFileSync(join(ws, '.gitignore'), '.claude\nrepos\nwork-sessions\nworkspace-scratchpad\n');
    writeFileSync(join(ws, 'README.md'), '# fixture\n');
    git(ws, 'add', '-A');
    git(ws, 'commit', '-q', '-m', 'init');

    const origin = join(base, 'origins', 'app.git');
    const repo = join(ws, 'repos', 'app');
    mkdirSync(origin, { recursive: true });
    mkdirSync(repo, { recursive: true });
    git(origin, 'init', '-q', '--bare', '-b', 'main');
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'README.md'), '# app\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'push', '-q', 'origin', 'main');
    return { base, ws, cwd, env, git, origin };
  }

  // `env` replaces the fixture's environment for one run; `source` is the
  // SessionStart source Claude Code reports.
  function runSessionStart(fx, env = fx.env, source = 'startup', sessionId = 'session-1') {
    const r = spawnSync(process.execPath, [installed(fx, 'hooks', 'session-start.mjs')], {
      cwd: fx.cwd,
      env,
      encoding: 'utf-8',
      input: JSON.stringify({ session_id: sessionId, hook_event_name: 'SessionStart', source }),
    });
    let context = null;
    try { context = JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? ''; } catch {}
    return { status: r.status, context, stdout: r.stdout, stderr: r.stderr };
  }

  function repoRemotesLines(context) {
    return (context ?? '').split('\n').filter((line) => line.startsWith('Repo remotes:'));
  }

  function withRepoRemotesFixture(opts, fn) {
    const fx = makeRepoRemotesFixture(opts);
    try {
      fn(fx);
    } finally {
      try { rmSync(fx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    }
  }

  // 13. The clone is registered as a remote of the workspace repo, and a
  // session is told once.
  withRepoRemotesFixture({}, (fx) => {
    const first = runSessionStart(fx);
    assertEq(first.status, 0, `the hook exits 0 (stderr: ${first.stderr.trim().slice(0, 200)})`);
    assert(typeof first.context === 'string' && first.context.startsWith('Workspace: fixture'), 'and injects its context as before');
    assertEq(repoRemotesLines(first.context), ['Repo remotes: added repo-app'], 'the new remote is announced on one line');
    assertEq(String(fx.git(fx.ws, 'config', '--get', 'remote.repo-app.url')).trim(), fx.origin, 'the remote carries the clone\'s origin');

    const second = runSessionStart(fx);
    assertEq(second.status, 0, 'a second start exits 0');
    assertEq(repoRemotesLines(second.context), [], 'with nothing changed, nothing is said');
    assert(typeof second.context === 'string' && second.context.includes('Workspace: fixture'), 'the rest of the context is still there');
  });

  // 14. workspace.repoRemotes: false makes the hook clean up instead: what an
  // earlier start added is taken away, and said once.
  withRepoRemotesFixture({}, (fx) => {
    assertEq(repoRemotesLines(runSessionStart(fx).context), ['Repo remotes: added repo-app'], 'control: the first start adds the remote');
    writeFileSync(join(fx.ws, 'workspace.json'), JSON.stringify({
      workspace: { name: 'fixture', repoRemotes: false },
      repos: { app: { remote: 'none', branch: 'main' } },
    }, null, 2));
    const off = runSessionStart(fx);
    assertEq(off.status, 0, 'the hook exits 0');
    assertEq(repoRemotesLines(off.context), ['Repo remotes: removed repo-app'], 'the remote is taken away, on one line');
    assertEq(String(fx.git(fx.ws, 'remote')).trim(), '', 'and none is left');
    assertEq(repoRemotesLines(runSessionStart(fx).context), [], 'the next start has nothing to say');
  });

  // 15. A workspace whose update left repo-remotes.mjs out still starts: the
  // hook must never fail over this.
  withRepoRemotesFixture({}, (fx) => {
    rmSync(installed(fx, 'scripts', 'repo-remotes.mjs'));
    const r = runSessionStart(fx);
    assertEq(r.status, 0, `the hook exits 0 without the script (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assert(typeof r.context === 'string' && r.context.startsWith('Workspace: fixture'), 'and still injects its context');
    assertEq(repoRemotesLines(r.context), [], 'with no remote line');
  });

  // 16. A clone that cannot get its remote, because a remote of that name
  // exists and was not made by the sync, is worth a line.
  withRepoRemotesFixture({}, (fx) => {
    const other = join(fx.base, 'origins', 'other.git');
    mkdirSync(other, { recursive: true });
    fx.git(other, 'init', '-q', '--bare', '-b', 'main');
    fx.git(fx.ws, 'remote', 'add', 'repo-app', other);
    fx.git(fx.ws, 'config', '--local', 'remote.repo-app.pushurl', other);
    const before = fx.git(fx.ws, 'config', '--local', '--get-regexp', '^remote\\.repo-app\\.');
    const r = runSessionStart(fx);
    assertEq(r.status, 0, 'the hook exits 0');
    const lines = repoRemotesLines(r.context);
    assertEq(lines.length, 1, 'the conflict is announced');
    assert(lines[0]?.startsWith('Repo remotes: conflict repos/app: '), `and says which clone: ${lines[0]}`);
    assertEq(fx.git(fx.ws, 'config', '--local', '--get-regexp', '^remote\\.repo-app\\.'), before, 'the remote it collided with is untouched');
  });

  // The legacy-session nudge, one line, counted from the sessions directory.
  const NUDGE = 'This workspace still has {n} work session(s) under the old session model — /migrate-sessions can inventory and drain them.';
  const nudgeLines = (context) => (context ?? '').split('\n').filter((line) => line.startsWith('This workspace still has'));
  const writeWorkspaceJson = (fx, workspace) => writeFileSync(join(fx.ws, 'workspace.json'), JSON.stringify({
    workspace,
    repos: { app: { remote: 'none', branch: 'main' } },
  }, null, 2));

  // 17. A workspace with no sessions directory: no nudge, no error, and the
  // config line already says the task lifecycle for an unset key.
  withRepoRemotesFixture({}, (fx) => {
    const r = runSessionStart(fx);
    assertEq(r.status, 0, `the hook exits 0 with no sessions directory (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(nudgeLines(r.context), [], 'no sessions directory, no nudge');
    assert(typeof r.context === 'string' && r.context.includes('Workspace config (workspace.json): tracker:'), 'the config line is still there');
    assert(!r.context.includes('sessionModel'), 'and it does not mention sessionModel, though the fixture\'s file never set it');
  });

  // 18. Only an archive under work-sessions/: .archived/ and other dot
  // entries are not sessions.
  withRepoRemotesFixture({}, (fx) => {
    mkdirSync(join(fx.ws, 'work-sessions', '.archived', 'old--20260101T000000', 'workspace'), { recursive: true });
    writeFileSync(join(fx.ws, 'work-sessions', '.archived', 'old--20260101T000000', 'workspace', 'session.md'), '---\n---\n');
    writeFileSync(join(fx.ws, 'work-sessions', '.DS_Store'), '');
    const r = runSessionStart(fx);
    assertEq(r.status, 0, 'the hook exits 0 with only an archive present');
    assertEq(nudgeLines(r.context), [], 'an archive alone is not a legacy session');
  });

  // 19. One real entry is the nudge — and the file's sessionModel changes
  // nothing, in either direction. Nor is it echoed: a downstream file that
  // still says "session" must not read back as the lifecycle in use.
  withRepoRemotesFixture({}, (fx) => {
    mkdirSync(join(fx.ws, 'work-sessions', 'fix-auth', 'workspace'), { recursive: true });
    const first = runSessionStart(fx);
    assertEq(first.status, 0, 'the hook exits 0 with a legacy session present');
    assertEq(nudgeLines(first.context), [NUDGE.replace('{n}', 1)], 'one real entry is one line naming the count and /migrate-sessions');
    for (const sessionModel of ['task', 'session', '']) {
      writeWorkspaceJson(fx, { name: 'fixture', sessionModel, workSessionsDir: 'work-sessions' });
      const context = runSessionStart(fx).context;
      assertEq(nudgeLines(context), [NUDGE.replace('{n}', 1)], `sessionModel ${JSON.stringify(sessionModel)} in the file does not hide the session`);
      assertEq(
        (context ?? '').split('\n').filter((line) => line.startsWith('Workspace config')),
        ['Workspace config (workspace.json): tracker: off | forge: auto (from origin) | repos: app'],
        `sessionModel ${JSON.stringify(sessionModel)} is not echoed in the config line`,
      );
    }
    mkdirSync(join(fx.ws, 'work-sessions', 'second', 'workspace'), { recursive: true });
    assertEq(nudgeLines(runSessionStart(fx).context), [NUDGE.replace('{n}', 2)], 'a second entry is counted');
  });

  // 20. A custom workSessionsDir is the directory that counts: missing, it
  // is no nudge and no error — even with entries under the default name —
  // and present, its entries are the count.
  withRepoRemotesFixture({}, (fx) => {
    writeWorkspaceJson(fx, { name: 'fixture', workSessionsDir: 'legacy-sessions' });
    mkdirSync(join(fx.ws, 'work-sessions', 'not-the-configured-directory'), { recursive: true });
    const absent = runSessionStart(fx);
    assertEq(absent.status, 0, `the hook exits 0 when the configured directory is missing (stderr: ${absent.stderr.trim().slice(0, 200)})`);
    assertEq(nudgeLines(absent.context), [], 'a missing custom directory is no nudge, and the default name does not stand in for it');
    mkdirSync(join(fx.ws, 'legacy-sessions', 'beta'), { recursive: true });
    mkdirSync(join(fx.ws, 'legacy-sessions', 'alpha'), { recursive: true });
    mkdirSync(join(fx.ws, 'legacy-sessions', '.archived'), { recursive: true });
    const present = runSessionStart(fx);
    assertEq(present.status, 0, 'the hook exits 0 with entries under the custom directory');
    assertEq(nudgeLines(present.context), [NUDGE.replace('{n}', 2)], 'the custom directory\'s entries are the count, dot entries aside');
  });

  // 21. A workspace switches the hook off with workspace.disabledHooks, and
  // the switch counts only for the registration the Ulysses plugin makes —
  // the run that carries CLAUDE_PLUGIN_ROOT. That run exits 0, prints
  // nothing and writes nothing: no chat record, not even the scratchpad.
  withRepoRemotesFixture({}, (fx) => {
    writeWorkspaceJson(fx, { name: 'fixture', disabledHooks: ['session-start'] });
    const pluginEnv = { ...fx.env, CLAUDE_PLUGIN_ROOT: installed(fx) };
    const off = runSessionStart(fx, pluginEnv);
    assertEq([off.status, off.stdout, off.stderr], [0, '', ''], 'a listed hook exits 0 with no output under the plugin registration');
    assertEq(existsSync(join(fx.ws, 'workspace-scratchpad')), false, 'and it writes nothing — no scratchpad, so no chat record');

    // The same list, the same workspace, no plugin in the environment: this is
    // the hook a workspace registers itself in settings.json, and the list
    // leaves it alone.
    const own = runSessionStart(fx);
    assertEq(own.status, 0, 'a listed hook still runs without CLAUDE_PLUGIN_ROOT');
    assert(typeof own.context === 'string' && own.context.startsWith('Workspace: fixture'), 'and injects its context as before');

    // A workspace.json that does not parse is no reason to go quiet either:
    // the guards stay on.
    writeFileSync(join(fx.ws, 'workspace.json'), '{not json\n');
    const broken = runSessionStart(fx, pluginEnv);
    assertEq(broken.status, 0, 'with a workspace.json that does not parse the hook exits 0');
    assert(typeof broken.context === 'string' && broken.context.startsWith('No workspace.json found'), 'and still answers, rather than reading as switched off');
  });

  // 22. After a compaction (gh:241): one line, only for the `compact`
  // source, pointing at the summary's "Not yet captured" section and at the
  // drawer where post-compact keeps each summary.
  withRepoRemotesFixture({}, (fx) => {
    const compactLines = (context) => (context ?? '').split('\n').filter((line) => line.startsWith('This chat was just compacted.'));
    for (const source of ['startup', 'resume', 'clear']) {
      assertEq(compactLines(runSessionStart(fx, fx.env, source).context), [], `no compaction line for source ${source}`);
    }
    const r = runSessionStart(fx, fx.env, 'compact');
    assertEq(r.status, 0, 'the hook exits 0 after a compaction');
    const lines = compactLines(r.context);
    assertEq(lines.length, 1, 'one compaction line after a compaction');
    assert(lines[0]?.includes('"Not yet captured"') && lines[0]?.includes('/braindump') && lines[0]?.includes('/handoff'),
      `it names the summary section and the capture skills: ${lines[0]}`);
    assert(lines[0]?.includes('workspace-scratchpad/chats/session-1/compaction-*.md'),
      'and the drawer the summaries are kept in, under the chat record\'s name');

    // With a compaction hook switched off, the line claims nothing that hook
    // would have made: no list without pre-compact, no files without
    // post-compact.
    const pluginEnv = { ...fx.env, CLAUDE_PLUGIN_ROOT: installed(fx) };
    const withDisabled = (hooks) => {
      writeWorkspaceJson(fx, { name: 'fixture', disabledHooks: hooks });
      return compactLines(runSessionStart(fx, pluginEnv, 'compact').context);
    };
    const noPre = withDisabled(['pre-compact']);
    assertEq(noPre.length, 1, 'still one line with pre-compact off');
    assert(!noPre[0]?.includes('Not yet captured') && noPre[0]?.includes('/braindump') && noPre[0]?.includes('compaction-*.md'),
      `without pre-compact it asks for capture but names no list: ${noPre[0]}`);
    const noPost = withDisabled(['post-compact']);
    assert(noPost[0]?.includes('Not yet captured') && !noPost[0]?.includes('compaction-*.md'),
      `without post-compact it names the list but no files: ${noPost[0]}`);
    const neither = withDisabled(['pre-compact', 'post-compact']);
    assert(!neither[0]?.includes('Not yet captured') && !neither[0]?.includes('compaction-*.md') && neither[0]?.includes('/handoff'),
      `with both off it only asks for capture: ${neither[0]}`);
  });

  // 23. A workspace with an account (gh:278): the hook asks gh which account
  //     is active and starts whatever gh answers. Here gh's config directory
  //     is an empty folder and no token is in the environment, so gh knows of
  //     no account on any machine: there is no line to add, and the rest of
  //     the context is as it was.
  withRepoRemotesFixture({}, (fx) => {
    writeWorkspaceJson(fx, {
      name: 'fixture',
      forge: { type: 'github', account: 'octo-work' },
      tracker: { type: 'github-issues', repo: 'acme/tracker', account: 'octo-work' },
    });
    const ghConfig = join(fx.base, 'gh-config');
    mkdirSync(ghConfig);
    const signedOut = { ...fx.env, GH_CONFIG_DIR: ghConfig };
    delete signedOut.GH_TOKEN;
    delete signedOut.GH_ENTERPRISE_TOKEN;
    const r = runSessionStart(fx, signedOut);
    assertEq(r.status, 0, `the hook exits 0 with an account set (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assert(typeof r.context === 'string' && r.context.startsWith('Workspace: fixture'), 'and injects its context as before');
    assertEq(
      (r.context ?? '').split('\n').filter((line) => line.startsWith("gh's active account is")),
      [],
      'gh names no account, so no line is added',
    );
    assert(r.context.includes('forge: github'), 'the rest of the context is unchanged');
  });

  // 24. The mismatch itself, through the real hook and a real gh: gh's config
  //     directory holds an account that is not the workspace's, and the
  //     session is told so on one line. The case needs a gh that reads that
  //     account from that directory; where there is none — no gh installed,
  //     or one that keeps its config another way — it is skipped, not failed.
  withRepoRemotesFixture({}, (fx) => {
    writeWorkspaceJson(fx, { name: 'fixture', forge: { type: 'github', account: 'octo-work' } });
    const ghConfig = join(fx.base, 'gh-config');
    mkdirSync(ghConfig);
    writeFileSync(join(ghConfig, 'config.yml'), [
      'git_protocol: https',
      'hosts:',
      '    github.com:',
      '        git_protocol: https',
      '        user: octo-personal',
      '',
    ].join('\n'));
    const signedIn = { ...fx.env, GH_CONFIG_DIR: ghConfig };
    delete signedIn.GH_TOKEN;
    delete signedIn.GH_ENTERPRISE_TOKEN;
    const probe = spawnSync('gh', ['config', 'get', '-h', 'github.com', 'user'], { encoding: 'utf-8', env: signedIn, timeout: 5000 });
    const accountLines = (context) => (context ?? '').split('\n').filter((line) => line.startsWith("gh's active account is"));
    if (probe.error || probe.status !== 0 || probe.stdout.trim() !== 'octo-personal') {
      console.log('  (skip: no gh here names octo-personal as github.com\'s active account from the fixture config)');
    } else {
      const r = runSessionStart(fx, signedIn);
      assertEq(r.status, 0, `the hook exits 0 on a mismatch (stderr: ${r.stderr.trim().slice(0, 200)})`);
      assertEq(accountLines(r.context), [MISMATCH], 'the session is told that gh is active as another account than the workspace runs as');
    }
    // Whatever gh answered, the session started with its context.
    const r = runSessionStart(fx, signedIn);
    assert(typeof r.context === 'string' && r.context.startsWith('Workspace: fixture'), 'and injects its context as before');
  });

  // 25. What finished work left behind (gh:30): one line when enough has
  //     piled up, once a day, and nothing otherwise. tidy.test.mjs covers what
  //     counts; this is the hook saying it, and starting without it.
  withRepoRemotesFixture({}, (fx) => {
    const tidyLines = (context) => (context ?? '').split('\n').filter((line) => line.startsWith('Tidy:'));
    const chats = join(fx.ws, 'workspace-scratchpad', 'chats');
    const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const oldNote = (chat, name) => {
      mkdirSync(join(chats, chat), { recursive: true });
      writeFileSync(join(chats, chat, name), 'x\n');
      utimesSync(join(chats, chat, name), monthAgo, monthAgo);
    };
    writeWorkspaceJson(fx, { name: 'fixture', tidy: { threshold: 2 } });
    oldNote('closed', 'plan.md');
    oldNote('session-1', 'mine.md');
    oldNote('session-1', 'mine-too.md');
    assertEq(tidyLines(runSessionStart(fx).context), [], 'below the threshold there is no line, and this chat\'s own notes do not count');
    oldNote('closed', 'research.md');
    assertEq(tidyLines(runSessionStart(fx).context),
      ['Tidy: 2 old notes look finished. /maintenance tidy checks them and asks before removing anything.'],
      'at the threshold the session is told what can be tidied, and how');
    const again = runSessionStart(fx);
    assertEq(tidyLines(again.context), [], 'the next chat of the day is not told again');
    assert(again.context?.startsWith('Workspace: fixture'), 'and the rest of the context is unchanged');
  });

  // A chat that leads a plan (/lead) is pointed back to it. The plan is a
  // file under the scratchpad; the chat's record holds its topic, and the
  // line is built from the record the hook has just reconciled.
  const planLines = (context) => (context ?? '').split('\n').filter((line) => line.startsWith('Plan:'));
  const planFile = (fx, topic) => join(fx.ws, 'workspace-scratchpad', 'plans', `${topic}.md`);
  const recordFile = (fx, chat) => join(fx.ws, 'workspace-scratchpad', 'chats', `${chat}.json`);
  const writePlan = (fx, topic) => {
    mkdirSync(dirname(planFile(fx, topic)), { recursive: true });
    writeFileSync(planFile(fx, topic), '# Faster checkout\n');
  };
  // The chat takes the plan the way the skill does.
  const setPlan = (fx, chat, topic) => spawnSync(process.execPath,
    [installed(fx, 'scripts', 'chat-record.mjs'), '--root', fx.ws, '--set-plan', topic, '--chat', chat], { encoding: 'utf-8' });
  // The context without the lines a filter picks out.
  const without = (context, filter) => (context ?? '').split('\n').filter((line) => !filter(line)).join('\n');
  const isPlanLine = (line) => line.startsWith('Plan:');
  const LEADS = 'You lead this plan. It may have changed';
  const READS = 'Read it before acting, and invoke ulysses:lead if its rules are not in context.';

  // 26. One line, right after `Chat record:`, with the plan's absolute path.
  //     After a compaction it says the plan may have changed since the
  //     summary was written. It is the only line a plan adds: a chat with no
  //     plan gets what it always got.
  withRepoRemotesFixture({}, (fx) => {
    runSessionStart(fx); // the first start adds the repo remote, later ones say nothing
    const plain = runSessionStart(fx).context;
    assertEq(planLines(plain), [], 'a chat with no plan has no Plan line');
    const at = plain.split('\n');
    assertEq(at[at.indexOf('Chat record: session-1') + 1], `Workspace root: ${fx.ws}`, 'and the line after its record is the workspace root');
    const plainCompact = runSessionStart(fx, fx.env, 'compact').context;

    writePlan(fx, 'faster-checkout');
    assertEq(without(runSessionStart(fx).context, isPlanLine), plain, 'a plan file alone adds no line');
    assertEq(setPlan(fx, 'session-1', 'faster-checkout').status, 0, 'the chat takes the lead');
    const path = planFile(fx, 'faster-checkout');

    for (const source of ['startup', 'resume', 'clear']) {
      const r = runSessionStart(fx, fx.env, source);
      assertEq(r.status, 0, `source ${source}: the hook exits 0`);
      assertEq(planLines(r.context), [`Plan: ${path}. ${LEADS} since you last read it. ${READS}`], `source ${source}: one line, naming the plan and telling the chat to read it`);
      assertEq(without(r.context, isPlanLine), plain, `source ${source}: and nothing else changes`);
      const after = r.context.split('\n');
      assertEq(after[after.indexOf('Chat record: session-1') + 1].startsWith('Plan: '), true, `source ${source}: it comes right after the chat record`);
    }
    const compact = runSessionStart(fx, fx.env, 'compact');
    assertEq(compact.status, 0, 'source compact: the hook exits 0');
    assertEq(planLines(compact.context), [`Plan: ${path}. ${LEADS} since the summary was written. ${READS}`],
      'source compact: the same line, about the time since the summary was written');
    assertEq(without(compact.context, isPlanLine), plainCompact, 'source compact: and nothing else changes');
    const lines = compact.context.split('\n');
    assertEq(lines.slice(lines.indexOf('Chat record: session-1'), lines.indexOf('Chat record: session-1') + 3).map((line) => line.split(/[.:]/)[0]),
      ['Chat record', 'Plan', 'This chat was just compacted'], 'it sits between the chat record and the compaction line');

    writePlan(fx, 'gift-notes');
    const second = setPlan(fx, 'session-1', 'gift-notes');
    assert(second.status === 2 && second.stderr.includes('already leads the plan "faster-checkout"'), 'control: a second plan is refused, so one line is all there can be');
    assertEq(JSON.parse(spawnSync(process.execPath,
      [installed(fx, 'scripts', 'chat-record.mjs'), '--root', fx.ws, '--clear-plan', '--chat', 'session-1'], { encoding: 'utf-8' }).stdout).action, 'cleared', 'the chat releases the plan');
    assertEq(runSessionStart(fx).context, plain, 'and the next start is as it was before the plan');
  });

  // 27. A plan file that is gone is said to be, and a value on the record
  //     that is no topic adds no line and breaks nothing.
  withRepoRemotesFixture({}, (fx) => {
    runSessionStart(fx);
    const plain = runSessionStart(fx).context;
    writePlan(fx, 'faster-checkout');
    assertEq(setPlan(fx, 'session-1', 'faster-checkout').status, 0, 'the chat takes the lead');
    const path = planFile(fx, 'faster-checkout');
    rmSync(path);
    for (const source of ['startup', 'compact']) {
      const r = runSessionStart(fx, fx.env, source);
      assertEq(r.status, 0, `the plan file gone, source ${source}: the hook exits 0`);
      assertEq(planLines(r.context), [`Plan: ${path} is missing, although this chat leads it. Tell the operator before acting on it.`],
        `the plan file gone, source ${source}: the line says so`);
    }

    for (const value of ['Not a Topic', '../elsewhere/plan', 'faster checkout', 'plan\ninjection', 7, '', null]) {
      const rec = JSON.parse(readFileSync(recordFile(fx, 'session-1'), 'utf-8'));
      rec.plan = value;
      writeFileSync(recordFile(fx, 'session-1'), `${JSON.stringify(rec, null, 2)}\n`);
      const r = runSessionStart(fx, fx.env, 'compact');
      assertEq(r.status, 0, `a plan of ${JSON.stringify(value)} on the record: the hook exits 0`);
      assertEq(planLines(r.context), [], `a plan of ${JSON.stringify(value)} on the record: no line`);
      assertEq(without(r.context, (line) => line.startsWith('This chat was just compacted.')), plain,
        `a plan of ${JSON.stringify(value)} on the record: and the rest is as it was`);
    }
  });

  // 28. The chat is renamed between two starts: the registry gives the same
  //     session a new name, the record moves to it, and the line is there.
  withRepoRemotesFixture({}, (fx) => {
    runSessionStart(fx);
    writePlan(fx, 'faster-checkout');
    assertEq(setPlan(fx, 'session-1', 'faster-checkout').status, 0, 'the chat takes the lead');
    const path = planFile(fx, 'faster-checkout');
    const line = `Plan: ${path}. ${LEADS} since you last read it. ${READS}`;

    const sessions = join(fx.env.HOME, '.claude', 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, '1.json'), JSON.stringify({ sessionId: 'session-1', name: 'checkout-lead' }));
    const renamed = runSessionStart(fx);
    assertEq(renamed.status, 0, 'the hook exits 0 after a rename');
    assert(renamed.context?.includes('Chat renamed: session-1 -> checkout-lead (record and drawer moved)'), `the rename is announced: ${renamed.context}`);
    assertEq(planLines(renamed.context), [line], 'the plan line is still there, at the same path');
    assert(existsSync(recordFile(fx, 'checkout-lead')) && !existsSync(recordFile(fx, 'session-1')), 'the record moved to the new name');
    assertEq(JSON.parse(readFileSync(recordFile(fx, 'checkout-lead'), 'utf-8')).plan, 'faster-checkout', 'with its plan');
    assertEq(planLines(runSessionStart(fx).context), [line], 'and the next start has it too');

    // A rename is no reason to trust a value that is no topic.
    const rec = JSON.parse(readFileSync(recordFile(fx, 'checkout-lead'), 'utf-8'));
    rec.plan = 'Not a Topic';
    writeFileSync(recordFile(fx, 'checkout-lead'), JSON.stringify(rec));
    writeFileSync(join(sessions, '1.json'), JSON.stringify({ sessionId: 'session-1', name: 'renamed-again' }));
    const again = runSessionStart(fx);
    assertEq([again.status, planLines(again.context)], [0, []], 'a value that is no topic adds no line across a rename either');
    assertEq(JSON.parse(readFileSync(recordFile(fx, 'renamed-again'), 'utf-8')).plan, 'Not a Topic', 'and is left as it was');
  });

  // 29. /clear gives the chat a new session id and leaves its name. The chat
  //     keeps its record, with the plan it leads and its open tasks.
  withRepoRemotesFixture({}, (fx) => {
    const sessions = join(fx.env.HOME, '.claude', 'sessions');
    mkdirSync(sessions, { recursive: true });
    const register = (pid, sessionId) => writeFileSync(join(sessions, `${pid}.json`), JSON.stringify({ sessionId, name: 'checkout-lead' }));
    const onDisk = () => JSON.parse(readFileSync(recordFile(fx, 'checkout-lead'), 'utf-8'));
    register(1, 'session-1');
    runSessionStart(fx);
    writePlan(fx, 'faster-checkout');
    assertEq(setPlan(fx, 'checkout-lead', 'faster-checkout').status, 0, 'the chat takes the lead');
    const tasks = [{ workItem: 'gh:1', branch: 'feature/x', repo: 'app' }];
    writeFileSync(recordFile(fx, 'checkout-lead'), JSON.stringify({ ...onDisk(), tasks }));

    register(1, 'session-2');
    const cleared = runSessionStart(fx, fx.env, 'clear', 'session-2');
    assertEq(planLines(cleared.context), [`Plan: ${planFile(fx, 'faster-checkout')}. ${LEADS} since you last read it. ${READS}`], 'after /clear the chat is still pointed to its plan');
    assertEq([onDisk().sessionId, onDisk().plan, onDisk().tasks], ['session-2', 'faster-checkout', tasks], 'its record goes on under the new session id, with its plan and its tasks');

    register(2, 'session-3');
    assertEq(planLines(runSessionStart(fx, fx.env, 'clear', 'session-3').context), [], 'a second chat of the same name does not take the plan of one still running');
  });
}

console.log('');
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
