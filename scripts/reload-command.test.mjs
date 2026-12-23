#!/usr/bin/env node
// Tests that the text a user or a session reads never names /reload, a
// command Claude Code does not have.
// Run: node scripts/reload-command.test.mjs
//
// Claude Code has /reload-plugins, which activates a plugin's pending changes
// in the open session — its skills, agents, hooks and MCP servers — and
// /reload-skills, which re-scans the standalone skill directories and does not
// re-register hooks. Ulysses's skills, hooks and agents all live in the plugin
// at .claude/skills/ulysses/, so /reload-plugins is the command to name
// wherever text says to reload. A /reload reads as a command too, and fails
// when typed.
//
// This test reads every file under template/ and docs/ and every .mjs file
// under lib/ — the CLI's printed messages included — and fails on each /reload
// that is not followed by -plugins or -skills. scripts/ is not part of the
// published package.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let failed = 0;
let passed = 0;
function check(label, ok, extra = '') {
  if (ok) passed++;
  else { failed++; console.error(`  FAIL: ${label}${extra ? `\n    ${extra}` : ''}`); }
}

// A /reload that names no command: not /reload-plugins, not /reload-skills,
// and not a longer word either.
const BARE_RELOAD = /\/reload(?![-\w])/g;

// Every file this reads under a repository root, as paths relative to the
// root with forward slashes: all of template/ and docs/ — a skill, a rule, a
// hook, a chapter — and the .mjs sources under lib/, printed messages
// included. A linked folder is not descended into.
function scannedFiles(root) {
  const files = [];
  const walk = (dir, wanted) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel, wanted);
      else if (entry.isFile() && wanted(rel)) files.push(rel);
    }
  };
  const any = () => true;
  walk('template', any);
  walk('docs', any);
  walk('lib', (rel) => rel.endsWith('.mjs'));
  return files.sort();
}

// Each bare /reload in a text, as "line: the words around it". A chapter's
// line runs over a thousand characters, so the line itself is not what is
// printed.
function bareReloads(text) {
  const found = [];
  text.split('\n').forEach((line, n) => {
    for (const m of line.matchAll(BARE_RELOAD)) {
      const from = Math.max(0, m.index - 40);
      found.push(`${n + 1}: ${line.slice(from, m.index + m[0].length + 40).trim()}`);
    }
  });
  return found;
}

// Each bare /reload in the files under a root, sorted, as "path:line: …".
function scan(root) {
  const found = [];
  for (const rel of scannedFiles(root)) {
    for (const hit of bareReloads(readFileSync(join(root, rel), 'utf8'))) found.push(`${rel}:${hit}`);
  }
  return found;
}

// The pattern on its own: how many bare /reload a piece of text holds.
for (const [text, count] of [
  // The bare command as the text has written it: backticked, in a quoted
  // closing line, in a printed message, twice on a line, and alone.
  ['start a new chat or `/reload` to pick them up.', 1],
  ['After the move, restart Claude Code, or run `/reload`, so that the plugin loads', 1],
  ['"Restart Claude Code (or run /reload) so the plugin\'s hooks replace the old registrations."', 1],
  ['console.log(`run /reload, then /workspace-update`);', 1],
  ['or /reload — or /reload.', 2],
  ['/reload', 1],
  // The two commands that exist, and the word without its slash.
  ['run `/reload-plugins` in a session that was already open', 0],
  ['(or run /reload-plugins)', 0],
  ['/reload-plugins', 0],
  ['/reload-skills', 0],
  ['a reload, or a new session, loads it', 0],
  ['reload the page in your real browser', 0],
  ['/reloading', 0],
]) {
  const found = bareReloads(text);
  check(`${count} bare /reload in: ${text}`, found.length === count, `found: ${JSON.stringify(found)}`);
}

// Which files are read: a bare /reload planted in each place that counts is
// reported, at its line with the allowed mention on the line above left
// alone; one planted anywhere else is not.
{
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reload-command-')));
  try {
    const planted = [
      'template/_claude/skills/ulysses/skills/workspace-update/SKILL.md',
      'template/_claude/skills/ulysses/skills/aside/reference.md',
      'template/_claude/rules/git-conventions.md',
      'template/_claude/skills/ulysses/scripts/task-pr.mjs',
      'template/_claude/skills/ulysses/hooks/session-start.mjs',
      'template/_claude/settings.json',
      'template/CLAUDE.md.tmpl',
      'docs/chapters/10-installation-and-upgrades.md',
      'docs/guides/solo-developer.md',
      'lib/upgrade.mjs',
    ];
    const ignored = ['README.md', 'CHANGELOG.md', 'bin/create.mjs', 'scripts/probe.mjs', 'lib/notes.txt'];
    for (const rel of [...planted, ...ignored]) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), 'Run /reload-plugins first.\nThen run /reload.\n');
    }
    const expected = planted.sort().map((rel) => `${rel}:2: Then run /reload.`);
    const found = scan(root);
    check('reads every file under template/ and docs/, and the .mjs files under lib/, and nothing else',
      JSON.stringify(found) === JSON.stringify(expected),
      `reported:\n      ${found.join('\n      ')}`);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// The text this repo ships.
{
  const found = scan(REPO_ROOT);
  check('no /reload outside /reload-plugins and /reload-skills under template/, docs/ or lib/', found.length === 0,
    `found ${found.length}:\n      ${found.join('\n      ')}`);
}

console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
