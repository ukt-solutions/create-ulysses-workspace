#!/usr/bin/env node
// Tests for the workspace-update-check hook.
// Run: node template/_claude/skills/ulysses/hooks/workspace-update-check.test.mjs
//
// The hook's one job is to point the next session at the skill that applies a
// staged payload. The path it names is inside the payload, where the template
// keeps its skills since they became the Ulysses plugin — a session that is
// sent to a file that is not there improvises the update. Each case stages a
// payload the way the CLI does (the template's skills tree under the
// payload's .claude/skills/ulysses/skills/) and asserts both that the hook
// names the plugin path and that the file exists.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// The plugin this hook ships in, and its skills tree — what a payload carries.
const PLUGIN_DIR = resolve(HERE, '..');
const PLUGIN_SKILLS = join(PLUGIN_DIR, 'skills');

let failed = 0;
let passed = 0;
function check(label, ok, extra = '') {
  if (ok) passed++;
  else { failed++; console.error(`  FAIL: ${label}${extra ? `\n    ${extra}` : ''}`); }
}

// A workspace with a staged payload: `initialized` decides whether
// workspace.json reads as an initialized workspace, and the manifest says
// which action the payload is for.
function makeWorkspace({ initialized, action }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wuc-')));
  const payload = join(root, '.workspace-update');
  cpSync(PLUGIN_SKILLS, join(payload, '.claude', 'skills', 'ulysses', 'skills'), { recursive: true });
  writeFileSync(join(payload, '.manifest.json'), JSON.stringify({
    action,
    templateVersion: '0.30.0',
    timestamp: new Date().toISOString(),
    ...(action === 'upgrade' ? { fromVersion: '0.29.0' } : {}),
  }));
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({
    workspace: initialized ? { name: 'fixture', initialized: true, templateVersion: '0.29.0' } : { name: 'fixture' },
    repos: {},
  }, null, 2) + '\n');
  return root;
}

// The hook for a chat at `root`: its exit status and its additionalContext.
function runHook(root) {
  const r = spawnSync(process.execPath, [join(HERE, 'workspace-update-check.mjs')], {
    input: JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart' }),
    encoding: 'utf-8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
  });
  let context = null;
  try { context = JSON.parse(r.stdout).additionalContext ?? ''; } catch { /* no JSON: the case says so */ }
  return { status: r.status, context, stdout: r.stdout, stderr: r.stderr };
}

// Every "Read <path>" the context asks for, and whether each exists in the
// payload it was read from.
function namedSkills(root, context) {
  const paths = [...context.matchAll(/Read (\S+\/SKILL\.md)/g)].map((m) => m[1]);
  return paths.map((rel) => ({ rel, exists: isFile(join(root, rel)) }));
}
const isFile = (path) => {
  try { return statSync(path).isFile(); } catch { return false; }
};

{
  // An init payload on a workspace that was never initialized: the
  // workspace-init skill, inside the payload's plugin tree.
  const init = makeWorkspace({ initialized: false, action: 'init' });
  const initRun = runHook(init);
  check('an init payload exits 0', initRun.status === 0, `stderr: ${initRun.stderr.trim().slice(0, 200)}`);
  check('and says a workspace init payload is pending',
    typeof initRun.context === 'string' && initRun.context.startsWith('MANDATORY:') && initRun.context.includes('workspace init payload'),
    JSON.stringify(initRun.context));
  const initSkills = namedSkills(init, initRun.context ?? '');
  check('it names exactly one skill, the workspace-init skill the payload carries',
    initSkills.length === 1
    && initSkills[0].rel === '.workspace-update/.claude/skills/ulysses/skills/workspace-init/SKILL.md'
    && initSkills[0].exists,
    JSON.stringify(initSkills));
  check('it says not to proceed until initialization is complete', initRun.context.includes('until initialization is complete'));
  rmSync(init, { recursive: true, force: true });

  // An upgrade payload on an initialized workspace: the workspace-update skill.
  const upgrade = makeWorkspace({ initialized: true, action: 'upgrade' });
  const upgradeRun = runHook(upgrade);
  check('an upgrade payload exits 0', upgradeRun.status === 0, `stderr: ${upgradeRun.stderr.trim().slice(0, 200)}`);
  check('and names the from and to versions',
    typeof upgradeRun.context === 'string' && upgradeRun.context.includes('v0.29.0 → v0.30.0'), JSON.stringify(upgradeRun.context));
  const upgradeSkills = namedSkills(upgrade, upgradeRun.context ?? '');
  check('it names exactly one skill, the workspace-update skill the payload carries',
    upgradeSkills.length === 1
    && upgradeSkills[0].rel === '.workspace-update/.claude/skills/ulysses/skills/workspace-update/SKILL.md'
    && upgradeSkills[0].exists,
    JSON.stringify(upgradeSkills));
  rmSync(upgrade, { recursive: true, force: true });

  // An upgrade payload on a workspace.json that does not read as initialized
  // is an init, whatever its manifest says.
  const uninit = makeWorkspace({ initialized: false, action: 'upgrade' });
  const uninitRun = runHook(uninit);
  check('an upgrade payload on an uninitialized workspace points at workspace-init',
    namedSkills(uninit, uninitRun.context ?? '')[0]?.rel === '.workspace-update/.claude/skills/ulysses/skills/workspace-init/SKILL.md',
    JSON.stringify(uninitRun.context));
  rmSync(uninit, { recursive: true, force: true });

  // No payload: nothing to say.
  const quietRoot = realpathSync(mkdtempSync(join(tmpdir(), 'wuc-quiet-')));
  const quiet = runHook(quietRoot);
  check('no payload: exit 0 and an empty response', quiet.status === 0 && quiet.stdout.trim() === '{}', JSON.stringify(quiet.stdout));
  rmSync(quietRoot, { recursive: true, force: true });
}

console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
