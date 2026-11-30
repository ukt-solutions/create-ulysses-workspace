#!/usr/bin/env node
// Tests for session-end.mjs
// Run: node template/_claude/skills/ulysses/hooks/session-end.test.mjs
//
// The hook has one job: append a line to the workspace session log. Each case
// builds a real workspace in a temp directory (a workspace repo and the
// Ulysses plugin copied into .claude/skills/ulysses/ the way the CLI installs
// it) and runs the hook as a subprocess with a SessionEnd payload on stdin,
// from a directory that is not the workspace. A SessionEnd hook that
// throws breaks the user's session end, so the line must be written whatever
// the hook is given — and nothing else may be written: the cases snapshot the
// workspace around the run. The last case switches the hook off from
// workspace.json, where nothing at all may be written.
//
// The hook takes its workspace from CLAUDE_PROJECT_DIR, never from its own
// location, so the fixture names the root in the child's environment — the
// variable Claude Code sets when it runs a hook.

import { execFileSync, spawnSync } from 'child_process';
import {
  mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync, mkdtempSync,
  realpathSync, readdirSync, statSync,
} from 'fs';
import { join, dirname, resolve, relative } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';

// The plugin this hook ships in (template/_claude/skills/ulysses/, next to
// this file's directory), and where a workspace installs it.
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const installed = (fx, ...rel) => join(fx.ws, '.claude', 'skills', 'ulysses', ...rel);

let failed = 0;
let passed = 0;
function assert(cond, msg) {
  if (cond) passed++;
  else { failed++; console.error(`  FAIL: ${msg}`); }
}
function assertEq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) passed++;
  else { failed++; console.error(`  FAIL: ${msg}\n    expected: ${e}\n    actual:   ${a}`); }
}

// Hermetic git: a fixed identity and an empty global config, so the user's
// signing, hooks, or default-branch settings cannot change the outcome.
// CLAUDE_PROJECT_DIR is what tells the hook where the workspace is; nothing
// else does, as the hook runs from elsewhere.
function gitEnv(base, ws) {
  return {
    ...process.env,
    CLAUDE_PROJECT_DIR: ws,
    GIT_CONFIG_GLOBAL: join(base, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
  };
}

// A workspace on branch main with .claude/ installed and one commit.
// workspace is written as the file's `workspace` object; withUser adds a
// settings.local.json naming the machine's user.
function makeWorkspace({ workspace = { name: 'fixture' }, withUser = true } = {}) {
  // realpath: macOS tmpdir() is a /var → /private/var symlink. The root
  // reaches the hook as it is spelled here, while git reports paths by their
  // real name.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'send-test-')));
  const ws = join(base, 'ws');
  const cwd = join(base, 'cwd');
  writeFileSync(join(base, 'gitconfig'), '');
  mkdirSync(ws);
  mkdirSync(cwd);
  const env = gitEnv(base, ws);
  const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf-8', stdio: 'pipe' });

  git(ws, 'init', '-q', '-b', 'main');
  cpSync(PLUGIN_DIR, join(ws, '.claude', 'skills', 'ulysses'), { recursive: true });
  if (withUser) {
    writeFileSync(join(ws, '.claude', 'settings.local.json'), JSON.stringify({ workspace: { user: 'alice' } }, null, 2));
  }
  writeFileSync(join(ws, 'workspace.json'), JSON.stringify({ workspace, repos: {} }, null, 2));
  // The scratchpad is ignored, so the log the hook writes never shows up as
  // a change to the tracked tree.
  writeFileSync(join(ws, '.gitignore'), '.claude/settings.local.json\nworkspace-scratchpad/\nscratch-custom/\n');
  writeFileSync(join(ws, 'README.md'), '# fixture\n');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'init');
  return { base, ws, cwd, env, git };
}

function runHook(fx, payload, env = fx.env) {
  const input = payload === undefined ? '' : JSON.stringify(payload);
  const r = spawnSync(process.execPath, [installed(fx, 'hooks', 'session-end.mjs')], {
    cwd: fx.cwd, env, encoding: 'utf-8', input,
  });
  return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr };
}

function readLog(fx, dir = 'workspace-scratchpad') {
  const path = join(fx.ws, dir, 'session-log.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

// Every file under the workspace, outside .git and the scratchpads, with its
// bytes — what "the hook writes nothing but the log" is checked against.
function snapshot(fx) {
  const out = {};
  const skip = new Set(['workspace-scratchpad', 'scratch-custom']);
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git' || skip.has(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out[relative(fx.ws, full)] = readFileSync(full, 'utf8');
    }
  };
  walk(fx.ws);
  return out;
}

function withFixture(opts, fn) {
  const fx = makeWorkspace(opts);
  try { fn(fx); }
  finally { try { rmSync(fx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {} }
}

// === One end is one line, carrying what the hook was given ===
withFixture({}, (fx) => {
  const head = fx.git(fx.ws, 'rev-parse', 'HEAD').trim();
  const before = snapshot(fx);
  const r = runHook(fx, { session_id: 's1', reason: 'exit' });
  assertEq(r.status, 0, `the hook exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
  assertEq(r.stdout, '{}', 'it responds with {}');
  assertEq(r.stderr.trim(), '', 'and writes nothing to stderr');

  const log = readLog(fx);
  assertEq(log.length, 1, 'one end appends exactly one line');
  const entry = log[0];
  assertEq(entry.event, 'session_end', 'the line is a session_end event');
  assertEq(entry.reason, 'exit', "the payload's reason is recorded");
  assertEq(entry.session_id, 's1', "the payload's session id is recorded");
  assertEq(entry.user, 'alice', 'the user comes from .claude/settings.local.json');
  assertEq(entry.workspace_branch, 'main', 'the branch is the one the workspace repo is on');
  assert(!Number.isNaN(Date.parse(entry.date)), 'the date is an ISO timestamp');
  assertEq(Object.keys(entry).sort(), ['date', 'event', 'reason', 'session_id', 'user', 'workspace_branch'],
    'the line carries exactly these fields');

  assertEq(snapshot(fx), before, 'the hook writes nothing but the log');
  assertEq(fx.git(fx.ws, 'rev-parse', 'HEAD').trim(), head, 'no commit is made');
  assertEq(fx.git(fx.ws, 'status', '--porcelain').trim(), '', 'the tracked tree stays clean');
});

// === Each end is its own line, in order ===
withFixture({}, (fx) => {
  runHook(fx, { session_id: 's1', reason: 'exit' });
  const r = runHook(fx, { session_id: 's2', reason: 'other' });
  assertEq(r.status, 0, 'a second end exits 0');
  assertEq(readLog(fx).map((e) => [e.session_id, e.reason]), [['s1', 'exit'], ['s2', 'other']],
    'the second end appends after the first instead of replacing it');
});

// === What the hook is not given falls back to a default; nothing throws ===
withFixture({ withUser: false }, (fx) => {
  // No reason and no session id in the payload, and no user on this machine.
  const bare = runHook(fx, {});
  assertEq(bare.status, 0, 'a payload with no fields exits 0');
  const entry = readLog(fx)[0];
  assertEq(entry.reason, 'unknown', 'a missing reason is "unknown"');
  assertEq(entry.session_id, null, 'a missing session id is null');
  assertEq(entry.user, 'unknown', 'with no settings.local.json the user is "unknown"');

  // Stdin that is not JSON at all.
  const garbage = runHook(fx, undefined);
  assertEq([garbage.status, garbage.stdout], [0, '{}'], 'empty stdin still ends the chat cleanly');
  assertEq(readLog(fx).length, 2, 'and still appends a line');
  assertEq(readLog(fx)[1].reason, 'unknown', 'with the default reason');
});

// === A workspace that is not a git repository still gets its line ===
withFixture({}, (fx) => {
  rmSync(join(fx.ws, '.git'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const r = runHook(fx, { session_id: 's1', reason: 'exit' });
  assertEq(r.status, 0, `the hook exits 0 outside a repository (stderr: ${r.stderr.trim().slice(0, 200)})`);
  assertEq(readLog(fx)[0]?.workspace_branch, 'unknown', 'with no branch to read, the field is "unknown"');
});

// === A detached HEAD ends the chat cleanly too ===
withFixture({}, (fx) => {
  fx.git(fx.ws, 'checkout', '-q', '--detach');
  const r = runHook(fx, { session_id: 's1', reason: 'exit' });
  assertEq(r.status, 0, 'the hook exits 0 on a detached HEAD');
  assertEq(readLog(fx).length, 1, 'and writes its line');
});

// === The log lands in the configured scratchpad ===
withFixture({ workspace: { name: 'fixture', scratchpadDir: 'scratch-custom' } }, (fx) => {
  // An older workspace.json still carries the keys of the session lifecycle;
  // they change nothing here.
  writeFileSync(join(fx.ws, 'workspace.json'), JSON.stringify({
    workspace: { name: 'fixture', scratchpadDir: 'scratch-custom', workSessionsDir: 'work-sessions', sessionModel: 'session' },
    repos: {},
  }, null, 2));
  const r = runHook(fx, { session_id: 's1', reason: 'exit' });
  assertEq(r.status, 0, 'the hook exits 0 with a custom scratchpad directory');
  assertEq(readLog(fx, 'scratch-custom').length, 1, 'the log is written under the configured scratchpadDir');
  assert(!existsSync(join(fx.ws, 'workspace-scratchpad')), 'and not under the default name');
  assert(statSync(join(fx.ws, 'scratch-custom')).isDirectory(), 'the directory is created when it is missing');
});

// === A workspace switches the hook off, and only the plugin's copy goes quiet ===
// workspace.disabledHooks counts for the registration the Ulysses plugin
// makes — the run that carries CLAUDE_PLUGIN_ROOT. That run writes no line
// and creates nothing, not even the scratchpad. The same workspace run
// without that variable is the hook it registers itself in settings.json,
// and the list leaves it alone.
withFixture({}, (fx) => {
  const pluginEnv = { ...fx.env, CLAUDE_PLUGIN_ROOT: installed(fx) };
  // Every workspace.json this case writes, so the tree can be put back as it
  // was for the closing "nothing else was written" comparison.
  const writeWorkspace = (workspace) =>
    writeFileSync(join(fx.ws, 'workspace.json'), JSON.stringify({ workspace, repos: {} }, null, 2));
  const listed = { name: 'fixture', disabledHooks: ['session-end'] };

  writeWorkspace(listed);
  const before = snapshot(fx);
  const off = runHook(fx, { session_id: 's1', reason: 'exit' }, pluginEnv);
  assertEq([off.status, off.stdout, off.stderr], [0, '', ''], 'a listed hook exits 0 with no output under the plugin registration');
  assertEq(readLog(fx), [], 'and appends no line');
  assert(!existsSync(join(fx.ws, 'workspace-scratchpad')), 'nor creates the scratchpad');
  assertEq(snapshot(fx), before, 'the disabled run writes nothing at all');

  const own = runHook(fx, { session_id: 's1', reason: 'exit' });
  assertEq([own.status, own.stdout], [0, '{}'], 'a listed hook still runs without CLAUDE_PLUGIN_ROOT');
  assertEq(readLog(fx).map((e) => [e.session_id, e.reason]), [['s1', 'exit']], 'and writes its line');

  // A list that is not a list switches nothing off, whatever runs the hook.
  for (const disabledHooks of ['session-end', null]) {
    writeWorkspace({ name: 'fixture', disabledHooks });
    const bad = runHook(fx, { session_id: 's2', reason: 'exit' }, pluginEnv);
    assertEq(bad.status, 0, `a disabledHooks of ${JSON.stringify(disabledHooks)} is no switch — the hook exits 0`);
  }
  assertEq(readLog(fx).length, 3, 'and each of those runs wrote its line');

  writeWorkspace(listed);
  assertEq(snapshot(fx), before, 'the hook writes nothing but the log');
});

console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
