#!/usr/bin/env node
// Unit tests for usage.mjs — the --help that every script with arguments
// answers (gh:305).
// Run: node template/_claude/skills/ulysses/lib/usage.test.mjs

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { wantsHelp, usageIn } from './usage.mjs';

let failed = 0;
let passed = 0;

function assert(cond, msg) {
  if (cond) { passed++; } else { failed++; console.error(`  FAIL: ${msg}`); }
}

function assertEq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { passed++; } else {
    failed++;
    console.error(`  FAIL: ${msg}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

const PLUGIN = fileURLToPath(new URL('..', import.meta.url));
const posix = (path) => path.split(sep).join('/');
const remove = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

console.log('# wantsHelp');

// A command line as a script receives it: the node binary, the script, then
// what was typed after it.
const command = (...args) => ['node', 'script.mjs', ...args];

assertEq(wantsHelp(command('--help')), true, '--help alone');
assertEq(wantsHelp(command('-h')), true, '-h alone');
assertEq(wantsHelp(command('--help', '--write')), true, '--help before other arguments');
assertEq(wantsHelp(command('--write', '--help')), false, '--help after another argument is left to the parser');
assertEq(wantsHelp(command('--description', '-h')), false, 'a value that is exactly -h is a value, not a request');
assertEq(wantsHelp(command('--name', '--help')), false, 'a value that is exactly --help is a value, not a request');
assertEq(wantsHelp(command('--write', '--root')), false, 'a line that asks for nothing else');
assertEq(wantsHelp(command()), false, 'no arguments');

// Matched whole: anything that merely looks like a request for help is an
// argument for the script's own parser to refuse, as it always was.
for (const arg of ['--helper', '--h', '-help', '-H', '--help=1', 'help', 'run --help']) {
  assertEq(wantsHelp(command(arg)), false, `${arg} is not a request for help`);
}

console.log('# usageIn');

// Prose, the Usage block, prose again. Only the block comes back — the text
// after each comment prefix — without the blank line that ends it. The
// indented lines further down belong to the prose after the block.
const header = [
  '// What the script does.',
  '//',
  '// Usage:',
  '//   node a.mjs --write [--root <dir>]',
  '//   node a.mjs --check [--root <dir>]',
  '//',
  '// --check exit codes:',
  '//   0 — all artifacts current',
  '',
].join('\n');
const usage = [
  'Usage:',
  '   node a.mjs --write [--root <dir>]',
  '   node a.mjs --check [--root <dir>]',
].join('\n');
assertEq(usageIn(header), usage, 'reads the block out of a // header');
assertEq(usageIn(header.replace(/\n/g, '\r\n')), usage, 'the same from a CRLF checkout');

// A blank line inside the block stays: the command line, then what each flag
// does.
assertEq(
  usageIn(['// Usage:', '//   node a.mjs [--json]', '//', '//   --json   emit JSON', '//', '// Exit codes: 0, 1, 2', ''].join('\n')),
  ['Usage:', '   node a.mjs [--json]', '', '   --json   emit JSON'].join('\n'),
  'keeps a blank line inside the block',
);

// A continuation line keeps its indentation, so it lines up under the flag
// it continues.
assertEq(
  usageIn(['// Usage:', '//   node a.mjs --merge --prs <file>', '//              [--wait [--timeout <min>]]', '//', '// --merge merges.', ''].join('\n')),
  ['Usage:', '   node a.mjs --merge --prs <file>', '              [--wait [--timeout <min>]]'].join('\n'),
  'a continuation line stays aligned',
);

// The ` * ` lines of a block comment are a header too.
const blockComment = [
  '/**',
  ' * What the script does.',
  ' *',
  ' * Usage:',
  ' *   node b.mjs <project-root> <docs-path> [--exclude a,b]',
  ' *',
  ' * Output: JSON to stdout',
  ' */',
  '',
].join('\n');
assertEq(
  usageIn(blockComment),
  ['Usage:', '   node b.mjs <project-root> <docs-path> [--exclude a,b]'].join('\n'),
  'reads the block out of a block comment',
);

// The block opens with the word; a mention of it is not one.
assertEq(usageIn('// No usage here.\n'), null, 'no block: null');
assertEq(usageIn('// UsageError is what the parser throws.\n'), null, 'Usage as the start of another word is not a block');
assertEq(usageIn('// It prints a usage: line.\n'), null, 'lowercase is not the block');
assertEq(usageIn('// Usage: node c.mjs --write\nimport x;\n'), 'Usage: node c.mjs --write', 'a block of one line, up to the code');

console.log('# a script whose header lost its Usage block says so');

{
  const dir = mkdtempSync(join(tmpdir(), 'usage-none-'));
  const script = join(dir, 'no-usage.mjs');
  writeFileSync(
    script,
    `import { printUsage } from ${JSON.stringify(new URL('./usage.mjs', import.meta.url).href)};\n`
      + '// A header that forgot its usage.\n'
      + 'printUsage(import.meta.url);\n',
  );
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert(r.status !== 0, 'exits non-zero rather than printing nothing');
  assert(r.stderr.includes('no Usage block in the header comment'), 'the error names what is missing');
  assertEq(r.stdout, '', 'nothing on stdout');
  remove(dir);
}

console.log('# every script with arguments answers --help');

// The scripts that read their own arguments — process.argv past the script
// path, which is all a hook or a library ever looks at. A script added later
// is found the same way. Comments do not count: a header may show a command.
function scriptsWithArguments(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      scriptsWithArguments(full, found);
    } else if (entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) {
      const code = readFileSync(full, 'utf8').replace(/\/\/.*$/gm, '');
      if (/process\.argv(?!\[1\])/.test(code)) found.push(full);
    }
  }
  return found.sort();
}

const scripts = scriptsWithArguments(PLUGIN).map((path) => ({
  path,
  name: posix(relative(PLUGIN, path)),
  label: basename(path, '.mjs'),
}));
const discovered = scripts.map((s) => s.name);

// The scripts the change was made for are among them, so the search above
// has not quietly stopped finding anything.
for (const name of [
  'scripts/task-worktree.mjs',
  'scripts/task-pr.mjs',
  'scripts/chat-record.mjs',
  'scripts/capture-context.mjs',
  'scripts/context-footprint.mjs',
  'scripts/build-workspace-context.mjs',
  'scripts/maintenance-audit.mjs',
  'scripts/team-roster.mjs',
  'scripts/generate-claude-local.mjs',
]) {
  assert(discovered.includes(name), `${name} is found`);
}
console.log(`  ${discovered.length} scripts: ${scripts.map((s) => s.label).join(', ')}`);

// Each runs in an empty directory, with an empty root named on the command
// line: whatever it would have written, had it run, lands in one of the two.
const cwd = mkdtempSync(join(tmpdir(), 'usage-cwd-'));
const root = mkdtempSync(join(tmpdir(), 'usage-root-'));
const run = (script, args) => spawnSync(process.execPath, [script, ...args], {
  cwd,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
  timeout: 60000,
});

const usages = new Map();
for (const { path, name, label } of scripts) {
  const help = run(path, ['--help']);
  assertEq(help.status, 0, `${label}: --help exits 0 (stderr: ${help.stderr.slice(0, 200)})`);
  assert(/^Usage\b/.test(help.stdout), `${label}: --help prints the usage on stdout`);
  assert(help.stdout.includes(`${label}.mjs`), `${label}: the usage is this script's own`);
  assert(help.stdout.endsWith('\n') && !help.stdout.endsWith('\n\n'), `${label}: the usage ends with one newline`);
  assertEq(help.stderr, '', `${label}: --help prints nothing on stderr`);
  usages.set(name, help.stdout);

  const short = run(path, ['-h']);
  assertEq(short.status, 0, `${label}: -h exits 0`);
  assertEq(short.stdout, help.stdout, `${label}: -h prints what --help does`);

  // Help as the first argument wins, and nothing else runs: every parser
  // that refuses an unknown flag refuses the rest of this line without it.
  const wins = run(path, ['--help', '--root', root, '--no-such-flag']);
  assertEq(wins.status, 0, `${label}: --help wins over a command line that would not run`);
  assertEq(wins.stdout, help.stdout, `${label}: and prints the same usage`);
  assertEq(wins.stderr, '', `${label}: with nothing on stderr`);
}
assertEq(readdirSync(root), [], '--help wrote nothing to the root it was given');
assertEq(readdirSync(cwd), [], '--help wrote nothing to the directory it ran in');

console.log("# an unknown flag is still the parser's to refuse");

// Each script words its refusal its own way. A script that takes positionals,
// or passes over what it does not know, has no such line and is skipped.
const REFUSALS = ['unknown argument', 'Unknown arg', 'Unknown argument'];
let refusing = 0;
for (const { path, label } of scripts) {
  const wording = REFUSALS.find((text) => readFileSync(path, 'utf8').includes(text + ': ${a}'));
  if (!wording) continue;
  refusing++;
  const r = run(path, ['--helper']);
  assert(r.status > 0, `${label}: --helper exits non-zero`);
  assertEq(r.stderr, `${label}: ${wording}: --helper\n`, `${label}: --helper is refused with the line it always was`);
  assertEq(r.stdout, '', `${label}: and is not answered with the usage`);
}
console.log(`  ${refusing} of ${scripts.length} refuse an unknown flag; the rest take positionals or pass over it`);

console.log('# the usage names every flag the parser reads');

// parseArgs is where a script names its flags. One it compares against that
// the Usage block leaves out is a flag --help would not tell the reader about.
// A flag stands alone in the usage: --wait is not named by --wait-timeout.
for (const { path, name, label } of scripts) {
  const parser = /^(?:export )?function parseArgs\b[\s\S]*?^}/m.exec(readFileSync(path, 'utf8'))?.[0];
  if (!parser) continue;
  const named = new Set(usages.get(name).match(/(?<![\w-])--[a-z0-9-]+/g));
  for (const [, flag] of parser.matchAll(/['"](--[a-z0-9-]+)['"]/g)) {
    assert(named.has(flag), `${label}: the usage names ${flag}`);
  }
}

remove(cwd);
remove(root);

console.log('');
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
