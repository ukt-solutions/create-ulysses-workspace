#!/usr/bin/env node
// Tests for pre-compact.mjs and post-compact.mjs (gh:241).
// Run: node template/_claude/skills/ulysses/hooks/compaction-hooks.test.mjs
//
// Each hook uses the one channel Claude Code gives its event. pre-compact
// prints plain text, which becomes instructions for the compaction summary;
// JSON there would be read as instructions too, so the output must not be
// JSON. post-compact reaches no one, so it prints nothing and keeps the
// summary it is handed in the chat drawer. session-start's line for the
// `compact` source is tested in session-start.test.mjs.
//
// Each case copies the plugin into a temp workspace the way the CLI installs
// it, and runs the hook as a subprocess with its event's payload on stdin.
// The hooks take the workspace from CLAUDE_PROJECT_DIR, and HOME points into
// the fixture so the session registry read is the fixture's, not the
// machine's.
import { spawnSync } from 'child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

function withWorkspace(workspace, fn) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'compact-hooks-')));
  const ws = join(base, 'ws');
  const home = join(base, 'home');
  mkdirSync(ws);
  mkdirSync(home);
  cpSync(PLUGIN_DIR, join(ws, '.claude', 'skills', 'ulysses'), { recursive: true });
  writeFileSync(join(ws, 'workspace.json'), JSON.stringify({ workspace, repos: {} }, null, 2));
  const env = { ...process.env, CLAUDE_PROJECT_DIR: ws, HOME: home, USERPROFILE: home };
  try {
    fn({ ws, base, env });
  } finally {
    try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
}

function run(fx, hook, payload, env = fx.env) {
  const r = spawnSync(process.execPath, [join(fx.ws, '.claude', 'skills', 'ulysses', 'hooks', `${hook}.mjs`)], {
    cwd: fx.base, env, encoding: 'utf-8', input: JSON.stringify(payload),
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const chats = (fx) => join(fx.ws, 'workspace-scratchpad', 'chats');
const compactions = (dir) => (existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith('compaction-')) : []);

console.log('# pre-compact');

// 1. Plain-text instructions for the summary, under Claude Code's 10,000
// character cap, asking for the "Not yet captured" section.
withWorkspace({ name: 'fixture' }, (fx) => {
  const r = run(fx, 'pre-compact', { session_id: 's1', hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null });
  assertEq(r.status, 0, `the hook exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
  let json = true;
  try { JSON.parse(r.stdout); } catch { json = false; }
  assertEq(json, false, 'its output is plain text, not JSON');
  assert(r.stdout.includes('"Not yet captured"'), 'it asks the summary for a "Not yet captured" section');
  assert(r.stdout.includes('/braindump') && r.stdout.includes('/handoff'), 'and for the capture skills to be recommended');
  assert(r.stdout.length < 10000, `and stays under the 10,000-character cap (${r.stdout.length})`);
});

// 2. Switched off under the plugin registration: no instructions at all.
withWorkspace({ name: 'fixture', disabledHooks: ['pre-compact'] }, (fx) => {
  const env = { ...fx.env, CLAUDE_PLUGIN_ROOT: join(fx.ws, '.claude', 'skills', 'ulysses') };
  const r = run(fx, 'pre-compact', { session_id: 's1', hook_event_name: 'PreCompact', trigger: 'manual', custom_instructions: 'keep it short' }, env);
  assertEq([r.status, r.stdout, r.stderr], [0, '', ''], 'a disabled pre-compact exits 0 and says nothing');
});

console.log('# post-compact');

// 3. The summary lands in the drawer of the chat whose record carries the
// session, and nothing is printed.
withWorkspace({ name: 'fixture' }, (fx) => {
  mkdirSync(chats(fx), { recursive: true });
  writeFileSync(join(chats(fx), 'my-chat.json'), JSON.stringify({
    chat: 'my-chat', sessionId: 's1', scope: { epic: null, labels: [], paths: [] }, concerns: [], tasks: [],
  }));
  const r = run(fx, 'post-compact', {
    session_id: 's1', hook_event_name: 'PostCompact', trigger: 'manual', compact_summary: '  The summary.\n\nNot yet captured: X.  ',
  });
  assertEq([r.status, r.stdout, r.stderr], [0, '', ''], 'the hook exits 0 and prints nothing');
  const drawer = join(chats(fx), 'my-chat');
  const files = compactions(drawer);
  assertEq(files.length, 1, 'one summary file is written to the chat\'s drawer');
  assert(/^compaction-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.md$/.test(files[0] ?? ''), `named by its time, with no colons: ${files[0]}`);
  const body = files[0] ? readFileSync(join(drawer, files[0]), 'utf-8') : '';
  assert(body.startsWith('# Compaction summary\n'), 'the file has a heading');
  assert(body.includes('(manual)'), 'it says what triggered the compaction');
  assert(body.endsWith('The summary.\n\nNot yet captured: X.\n'), 'and carries the summary, trimmed');
});

// 4. A session with no record yet falls back to its id, as session-start
// does, so the summary is still kept.
withWorkspace({ name: 'fixture' }, (fx) => {
  const r = run(fx, 'post-compact', { session_id: 'abc-123', hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'S' });
  assertEq(r.status, 0, 'the hook exits 0 with no chat record');
  assertEq(compactions(join(chats(fx), 'abc-123')).length, 1, 'and keeps the summary under the session id');
});

// 4b. The chat was renamed and compaction comes before any session start has
// seen it. The hook reconciles first, so the record and the existing drawer
// move to the new name and the summary joins them there, rather than a new
// drawer shadowing the old one and stranding its files.
withWorkspace({ name: 'fixture' }, (fx) => {
  mkdirSync(join(chats(fx), 'old-name'), { recursive: true });
  writeFileSync(join(chats(fx), 'old-name.json'), JSON.stringify({
    chat: 'old-name', sessionId: 's1', scope: { epic: null, labels: [], paths: [] }, concerns: [], tasks: [],
  }));
  writeFileSync(join(chats(fx), 'old-name', 'design-x.md'), 'a design\n');
  const sessions = join(fx.env.HOME, '.claude', 'sessions');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, '1.json'), JSON.stringify({ sessionId: 's1', name: 'new-name' }));
  const r = run(fx, 'post-compact', { session_id: 's1', hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'S' });
  assertEq([r.status, r.stdout], [0, ''], 'the hook exits 0 quietly after a rename');
  assertEq(existsSync(join(chats(fx), 'old-name')), false, 'no drawer is left under the old name');
  assertEq(existsSync(join(chats(fx), 'new-name', 'design-x.md')), true, 'the drawer\'s files moved to the new name');
  assertEq(compactions(join(chats(fx), 'new-name')).length, 1, 'and the summary is kept beside them');
  assertEq(existsSync(join(chats(fx), 'new-name.json')) && !existsSync(join(chats(fx), 'old-name.json')), true,
    'the record moved with them');
});

// 5. Nothing to keep: no summary, or no session id. Nothing is written.
withWorkspace({ name: 'fixture' }, (fx) => {
  for (const payload of [
    { session_id: 's1', hook_event_name: 'PostCompact', trigger: 'auto' },
    { session_id: 's1', hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: '   ' },
    { hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'S' },
  ]) {
    const r = run(fx, 'post-compact', payload);
    assertEq([r.status, r.stdout], [0, ''], `the hook exits 0 quietly for ${JSON.stringify(payload)}`);
  }
  assertEq(existsSync(chats(fx)), false, 'and writes nothing');
});

// 6. A drawer that cannot be written is no reason to fail the compaction.
withWorkspace({ name: 'fixture' }, (fx) => {
  mkdirSync(join(fx.ws, 'workspace-scratchpad'), { recursive: true });
  writeFileSync(chats(fx), 'a file where the chats directory should be\n');
  const r = run(fx, 'post-compact', { session_id: 's1', hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'S' });
  assertEq([r.status, r.stdout, r.stderr], [0, '', ''], 'the hook still exits 0, silently');
});

// 7. Switched off under the plugin registration: nothing written.
withWorkspace({ name: 'fixture', disabledHooks: ['post-compact'] }, (fx) => {
  const env = { ...fx.env, CLAUDE_PLUGIN_ROOT: join(fx.ws, '.claude', 'skills', 'ulysses') };
  const r = run(fx, 'post-compact', { session_id: 's1', hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'S' }, env);
  assertEq([r.status, r.stdout, r.stderr], [0, '', ''], 'a disabled post-compact exits 0 and says nothing');
  assertEq(existsSync(chats(fx)), false, 'and keeps no summary');
});

console.log('');
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
