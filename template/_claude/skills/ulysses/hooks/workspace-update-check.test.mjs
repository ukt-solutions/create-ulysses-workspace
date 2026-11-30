#!/usr/bin/env node
// Tests for the workspace-update-check hook.
// Run: node template/_claude/skills/ulysses/hooks/workspace-update-check.test.mjs
//
// The hook's one job is to point the next session at the skill that applies a
// staged payload. The path it names is inside the payload, where the template
// keeps its skills since they became the Ulysses plugin — a session that is
// sent to a file that is not there improvises the update. And the session
// reads that file with the Read tool, where no plugin-root variable is
// substituted: a skill whose commands rely on one arrives as `/scripts/...`
// and fails. So the cases stage payloads the way the CLI really does — one by
// --init itself, one by the stager --upgrade uses — and assert three things
// about the init branch: that the hook names the plugin path, that the file
// exists in the staged payload, and that the file's commands resolve.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// The CLI pieces that stage a payload and install the plugin. This test ships
// nowhere (the package leaves *.test.mjs out), so it may reach across to them.
import { stagePayload } from '../../../../../lib/payload.mjs';
import { initWorkspace } from '../../../../../lib/init.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// The template version this checkout ships — what the stager writes into a
// payload's manifest.
const TEMPLATE_VERSION = JSON.parse(readFileSync(new URL('../../../../../package.json', import.meta.url), 'utf8')).version;

let failed = 0;
let passed = 0;
function check(label, ok, extra = '') {
  if (ok) passed++;
  else { failed++; console.error(`  FAIL: ${label}${extra ? `\n    ${extra}` : ''}`); }
}

const INIT_SKILL = '.workspace-update/.claude/skills/ulysses/skills/workspace-init/SKILL.md';
const UPDATE_SKILL = '.workspace-update/.claude/skills/ulysses/skills/workspace-update/SKILL.md';
const PLUGIN_ROOT_VARIABLE = '${CLAUDE_PLUGIN_ROOT}';

const isFile = (path) => {
  try { return statSync(path).isFile(); } catch { return false; }
};

// A new, empty directory.
function emptyRoot(label) {
  return realpathSync(mkdtempSync(join(tmpdir(), `wuc-${label}-`)));
}

// Run a function with what it narrates dropped: --init reports as it goes.
async function quietly(fn) {
  const orig = { log: console.log, error: console.error };
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = orig.log;
    console.error = orig.error;
  }
}

// The hook for a chat at `root`: its exit status and its additionalContext.
function runHook(root, event = 'SessionStart', extra = {}) {
  const r = spawnSync(process.execPath, [join(HERE, 'workspace-update-check.mjs')], {
    input: JSON.stringify({ session_id: 's1', hook_event_name: event, ...extra }),
    encoding: 'utf-8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
  });
  let context = null;
  try { context = JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? ''; } catch { /* no JSON: the case says so */ }
  return { status: r.status, context, stdout: r.stdout, stderr: r.stderr };
}

// Every "Read <path>" the context asks for, and whether each exists in the
// payload it was read from.
function namedSkills(root, context) {
  const paths = [...context.matchAll(/Read (\S+\/SKILL\.md)/g)].map((m) => m[1]);
  return paths.map((rel) => ({ rel, exists: isFile(join(root, rel)) }));
}

// The skill file the hook names, as the session reads it: its text.
const readNamed = (root, skill) => readFileSync(join(root, skill.rel), 'utf8');

// The workspace paths a skill file runs with node, as it names them.
const scriptPaths = (text) => [...text.matchAll(/node (\.claude\/skills\/ulysses\/scripts\/[A-Za-z0-9_./-]+\.mjs)/g)].map((m) => m[1]);

// ---- the init branch: --init, then the hook ----
// The blocker this guards against: the payload's workspace-init skill was
// written with the plugin-root variable in its commands. Read as a file, they
// ran as `/scripts/...` and every one failed.
{
  const root = emptyRoot('init');
  await quietly(() => initWorkspace(root));
  const run = runHook(root);

  check('after --init, the hook exits 0', run.status === 0, `stderr: ${run.stderr.trim().slice(0, 200)}`);
  check('and says a workspace init payload is pending',
    typeof run.context === 'string' && run.context.startsWith('MANDATORY:') && run.context.includes('workspace init payload'),
    JSON.stringify(run.context));
  check('it says not to proceed until initialization is complete', run.context.includes('until initialization is complete'));

  // The same hook runs before every tool call (gh:239): there its context must
  // name PreToolUse, or Claude Code does not read it.
  const pre = runHook(root, 'PreToolUse');
  const preOut = (() => { try { return JSON.parse(pre.stdout); } catch { return {}; } })();
  check('on PreToolUse the context is nested under hookSpecificOutput naming PreToolUse',
    preOut.hookSpecificOutput?.hookEventName === 'PreToolUse' && preOut.hookSpecificOutput.additionalContext.startsWith('MANDATORY:'),
    pre.stdout.slice(0, 200));
  const startOut = (() => { try { return JSON.parse(run.stdout); } catch { return {}; } })();
  check('on SessionStart it names SessionStart', startOut.hookSpecificOutput?.hookEventName === 'SessionStart', run.stdout.slice(0, 200));

  // The path the hook names exists in the staged payload.
  const skills = namedSkills(root, run.context ?? '');
  check('init path: it names exactly one skill, the workspace-init skill of the staged payload',
    skills.length === 1 && skills[0].rel === INIT_SKILL && skills[0].exists,
    JSON.stringify(skills));

  // That file is read as a file, so it must not depend on substitution.
  const text = readNamed(root, skills[0]);
  check('init path: the skill it names carries no plugin-root variable',
    !text.includes(PLUGIN_ROOT_VARIABLE),
    `${text.split('\n').filter((line) => line.includes(PLUGIN_ROOT_VARIABLE)).length} line(s) still use it`);
  check('init path: the skill it names names its scripts by workspace path',
    scriptPaths(text).length > 0, 'no workspace-relative script command found in it');

  // And every script it names is where --init put the plugin.
  const missing = scriptPaths(text).filter((rel) => !isFile(join(root, rel)));
  check('init path: every script the skill names is at that path in the workspace --init leaves',
    missing.length === 0, `missing: ${missing.join(', ')}`);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---- the upgrade branch: a payload the stager stages, on an initialized workspace ----
{
  const root = emptyRoot('upgrade');
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({
    workspace: { name: 'fixture', initialized: true, templateVersion: '0.29.0' },
    repos: {},
  }, null, 2) + '\n');
  stagePayload(root, { action: 'upgrade', fromVersion: '0.29.0' });
  const run = runHook(root);

  check('an upgrade payload exits 0', run.status === 0, `stderr: ${run.stderr.trim().slice(0, 200)}`);
  check('and names the from and to versions',
    typeof run.context === 'string' && run.context.includes(`v0.29.0 → v${TEMPLATE_VERSION}`), JSON.stringify(run.context));
  const skills = namedSkills(root, run.context ?? '');
  check('upgrade path: it names exactly one skill, the workspace-update skill of the staged payload',
    skills.length === 1 && skills[0].rel === UPDATE_SKILL && skills[0].exists,
    JSON.stringify(skills));
  check('upgrade path: the skill it names carries no plugin-root variable either',
    !readNamed(root, skills[0]).includes(PLUGIN_ROOT_VARIABLE));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// An upgrade payload on a workspace.json that does not read as initialized is
// an init, whatever its manifest says.
{
  const root = emptyRoot('uninit');
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace: { name: 'fixture' }, repos: {} }, null, 2) + '\n');
  stagePayload(root, { action: 'upgrade', fromVersion: '0.29.0' });
  const run = runHook(root);
  check('an upgrade payload on an uninitialized workspace points at workspace-init',
    namedSkills(root, run.context ?? '')[0]?.rel === INIT_SKILL, JSON.stringify(run.context));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// No payload: nothing to say.
{
  const root = emptyRoot('quiet');
  const run = runHook(root);
  check('no payload: exit 0 and an empty response', run.status === 0 && run.stdout.trim() === '{}', JSON.stringify(run.stdout));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---- staleness: staged before this chat began, not merely old (gh:247) ----
{
  const root = mkdtempSync(join(tmpdir(), 'wuc-stale-'));
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace: { name: 'x', initialized: true, templateVersion: '0.1.0' } }));
  mkdirSync(join(root, '.workspace-update'), { recursive: true });
  const staged = new Date(Date.now() - 60 * 60000).toISOString(); // an hour ago: "stale" under the old 5-minute rule
  writeFileSync(join(root, '.workspace-update', '.manifest.json'), JSON.stringify({ action: 'upgrade', fromVersion: '0.1.0', templateVersion: '0.2.0', timestamp: staged }));
  const transcript = (startedMsAgo) => {
    const p = join(root, `t-${startedMsAgo}.jsonl`);
    writeFileSync(p, JSON.stringify({ type: 'queue-operation', timestamp: new Date(Date.now() - startedMsAgo).toISOString() }) + '\n{"type":"user"}\n');
    return p;
  };
  const inProgress = runHook(root, 'PreToolUse', { transcript_path: transcript(3 * 60 * 60000) });
  check('a payload this chat staged an hour ago is pending, not "a previous session"',
    inProgress.context.startsWith('MANDATORY:') && !inProgress.context.includes('previous session') && !inProgress.context.includes('URGENT'),
    inProgress.context.slice(0, 160));
  const leftOver = runHook(root, 'SessionStart', { transcript_path: transcript(5 * 60000) });
  check('a payload staged before this chat began is called out as left over',
    leftOver.context.includes('URGENT') && leftOver.context.includes('previous session'), leftOver.context.slice(0, 160));
  const unknown = runHook(root, 'PreToolUse', { transcript_path: join(root, 'missing.jsonl') });
  check('with no readable transcript nothing is claimed about a previous session',
    unknown.context.startsWith('MANDATORY:') && !unknown.context.includes('previous session'), unknown.context.slice(0, 160));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
