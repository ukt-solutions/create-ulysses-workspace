#!/usr/bin/env node
// The /migrate-sessions skill restores its drain script from the workspace's
// own git history (step 2 of "Restore the drain script"). This runs the
// skill's own command, as SKILL.md spells it, against real repositories
// built the ways a workspace reaches 1.0 (gh:264).
// Run: node scripts/migrate-sessions-history.test.mjs

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKILL = join(REPO, 'template', '_claude', 'skills', 'ulysses', 'skills', 'migrate-sessions', 'SKILL.md');

let passed = 0;
let failed = 0;
function check(label, ok, detail = '') {
  if (ok) passed++;
  else { failed++; console.error(`  FAIL: ${label}${detail ? `\n    ${detail}` : ''}`); }
}

// The command is the one fenced `git log` line of step 2; its words are split
// as a shell would, single quotes taken off.
const line = readFileSync(SKILL, 'utf8').split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('git log -1') && l.includes('migrate-sessions.mjs'));
check('SKILL.md carries the step 2 command', line !== undefined);
const argv = (line ?? '').match(/'[^']*'|\S+/g)?.map((w) => w.replace(/^'(.*)'$/, '$1')) ?? [];

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'msh-'));
  const git = (...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  const commit = (message, files = {}, removed = []) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
      git('add', path);
    }
    for (const path of removed) git('rm', '-q', path);
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { dir, git, commit };
}
const SCRIPT = '.claude/scripts/migrate-sessions.mjs';
const GATED = '// --remove-shell --allow-unbacked\n';
const found = (dir) => {
  const r = spawnSync(argv[0], ['-C', dir, ...argv.slice(1)], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : `error: ${r.stderr}`;
};

// One update branch takes the workspace from a version that has the script to
// one that has dropped it, and lands with a merge commit. The script exists
// on the side branch alone.
{
  const { dir, git, commit } = repo();
  commit('workspace on an early version', { 'workspace.json': '{}\n' });
  git('checkout', '-q', '-b', 'chore/template-update');
  const added = commit('update to a version with the drain script', { [SCRIPT]: GATED });
  commit('update to 1.0, which drops it', {}, [SCRIPT]);
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'Merge the template update', 'chore/template-update');
  check('an update merged with a merge commit: the script on the side branch is found', found(dir) === added, `got ${found(dir)}, want ${added}`);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// The script lived on the first-parent line: the newest commit that touched
// it is still the one found.
{
  const { dir, commit } = repo();
  commit('workspace', { 'workspace.json': '{}\n' });
  commit('the drain script arrives', { [SCRIPT]: '// old\n' });
  const latest = commit('the drain script gains its gates', { [SCRIPT]: GATED });
  commit('update to 1.0, which drops it', {}, [SCRIPT]);
  check('history on the first-parent line: the newest commit with the script is found', found(dir) === latest, `got ${found(dir)}, want ${latest}`);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// A squash-merged update leaves the script nowhere in history: nothing is
// found, and the skill goes on to step 5.
{
  const { dir, git, commit } = repo();
  commit('workspace', { 'workspace.json': '{}\n' });
  git('checkout', '-q', '-b', 'chore/template-update');
  commit('update to a version with the drain script', { [SCRIPT]: GATED });
  commit('update to 1.0, which drops it', {}, [SCRIPT]);
  git('checkout', '-q', 'main');
  git('merge', '-q', '--squash', 'chore/template-update');
  commit('Template update (squashed)');
  git('branch', '-q', '-D', 'chore/template-update');
  check('an update squash-merged: nothing is found', found(dir) === '', `got ${found(dir)}`);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
