#!/usr/bin/env node
// Tests for how the CLI reads its command line: lib/cli-args.mjs on its own,
// then bin/create.mjs run the way a user runs it.
// Run: node lib/cli-args.test.mjs
//
// Only a flag the CLI knows has an effect. --help and --version print and
// exit 0. Any other argument that starts with a dash is refused — the reason
// and the usage on stderr, exit 1 — so a mistyped flag never starts the
// interactive scaffold or an install (ulysses-workspace#269).
//
// Each run of the CLI is in an empty directory with nothing on stdin, and
// what it left there is checked as well: a run that only reports has to
// leave the directory as it was.
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { KNOWN_FLAGS, parseCliArgs, usageText } from './cli-args.mjs';

// Half of this file runs bin/create.mjs, which imports the prompts package;
// without it those checks cannot run.
try {
  createRequire(import.meta.url).resolve('prompts');
} catch {
  console.error('  FAIL: bin/create.mjs imports the prompts package and it is not installed here. Run `npm install` first.');
  process.exit(1);
}

let failed = 0;
let passed = 0;
function check(label, ok) {
  if (ok) { passed++; } else {
    failed++;
    console.error(`  FAIL: ${label}`);
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// `check` for a value that has to equal another, naming both when it does not.
function checkEqual(label, actual, expected) {
  const ok = same(actual, expected);
  check(ok ? label : `${label} (found ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`, ok);
}

// ---- lib/cli-args.mjs ----

checkEqual('KNOWN_FLAGS is the full set of flags the CLI acts on', KNOWN_FLAGS,
  ['--init', '--upgrade', '--migrate', '--allow-downgrade', '--help', '-h', '--version', '-v']);

// What parseCliArgs returns for a command line, in its three fields.
const parsed = ({ help = false, version = false, unknownFlags = [] } = {}) => ({ help, version, unknownFlags });

function parsesTo(argv, expected) {
  checkEqual(`${argv.length > 0 ? argv.join(' ') : '(no arguments)'} parses`, parseCliArgs(argv), expected);
}

// What a command line asks for.
for (const [argv, expected] of [
  [[], parsed()],
  [['--help'], parsed({ help: true })],
  [['-h'], parsed({ help: true })],
  [['--version'], parsed({ version: true })],
  [['-v'], parsed({ version: true })],
  [['--help', '--version'], parsed({ help: true, version: true })],
  [['--init', 'dir'], parsed()],
  [['--upgrade', 'dir', '--allow-downgrade'], parsed()],
  // Deprecated, so it refuses to run, but it is known.
  [['--migrate'], parsed()],
  // A positional value is not a flag.
  [['positional'], parsed()],
]) parsesTo(argv, expected);

// What is unknown: a dash at the start, and no exact match in KNOWN_FLAGS.
for (const [argv, expected] of [
  [['--frobnicate'], parsed({ unknownFlags: ['--frobnicate'] })],
  [['--init', '--bogus'], parsed({ unknownFlags: ['--bogus'] })],
  [['--zeta', 'dir', '--alpha', '--zeta'], parsed({ unknownFlags: ['--zeta', '--alpha', '--zeta'] })],
  [['--helper'], parsed({ unknownFlags: ['--helper'] })],
  [['-'], parsed({ unknownFlags: ['-'] })],
]) parsesTo(argv, expected);

{
  const argv = ['--init', 'dir', '--bogus'];
  parseCliArgs(argv);
  check('parsing leaves the command line as it was', same(argv, ['--init', 'dir', '--bogus']));
}

const CLI = 'npx @ulysses-ai/create-workspace@latest';
const usage = usageText();
const usageLines = usage.split('\n');
const widest = Math.max(...usageLines.map((line) => line.length));

check('the usage gives each mode its own command line',
  [CLI, `${CLI} --init [dir]`, `${CLI} --upgrade [dir] [--allow-downgrade]`, `${CLI} --help`, `${CLI} --version`]
    .every((command) => usageLines.includes(`  ${command}`)));
check('the usage names the interactive form', usage.includes('npm create @ulysses-ai/workspace@latest'));
check(`the usage fits an 80-column terminal (widest line: ${widest})`, widest <= 80);

// ---- bin/create.mjs ----

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'bin', 'create.mjs');
const pkgVersion = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version;

// One run of the CLI in `dir`, with the given arguments and nothing on
// stdin. `leftBehind` names what the run added to the directory. A run
// that could not start gives empty output, so its checks fail on their own.
function runIn(dir, ...args) {
  const before = readdirSync(dir);
  const run = spawnSync(process.execPath, [cli, ...args], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 20000,
  });
  return {
    status: run.status,
    signal: run.signal,
    error: run.error?.message,
    stdout: run.stdout ?? '',
    stderr: run.stderr ?? '',
    leftBehind: readdirSync(dir).filter((name) => !before.includes(name)),
  };
}

// After a run with a failed check, show what the CLI printed.
function report(run, failuresBefore) {
  if (failed === failuresBefore) return;
  console.error(`    exit ${run.status ?? run.signal}`);
  if (run.error) console.error(`    error: ${run.error}`);
  for (const line of run.stdout.slice(-600).split('\n')) console.error(`    | ${line.slice(0, 200)}`);
  if (run.stderr) console.error(`    stderr: ${run.stderr.slice(-400)}`);
}

// The lines a run refuses the command line with.
const complaints = (run) => run.stderr.split(/\r?\n/).filter((line) => line.startsWith('  Unknown option:'));

const base = mkdtempSync(join(tmpdir(), 'cli-args-test-'));

try {
  // ---- --help ----
  for (const flag of ['--help', '-h']) {
    const failuresBefore = failed;
    const run = runIn(base, flag);
    check(`${flag} exits 0 (status ${run.status ?? run.signal})`, run.status === 0);
    check(`${flag} prints the usage`, ['--init', '--upgrade', '--help'].every((word) => run.stdout.includes(word)));
    check(`${flag} reaches no prompt`, !run.stdout.includes('Workspace name'));
    check(`${flag} leaves the directory as it was`, run.leftBehind.length === 0);
    report(run, failuresBefore);
  }

  // ---- --version ----
  for (const flag of ['--version', '-v']) {
    const failuresBefore = failed;
    const run = runIn(base, flag);
    check(`${flag} exits 0 (status ${run.status ?? run.signal})`, run.status === 0);
    check(`${flag} prints the package's version, and nothing else (${run.stdout.trim()})`, run.stdout.trim() === pkgVersion);
    check(`${flag} leaves the directory as it was`, run.leftBehind.length === 0);
    report(run, failuresBefore);
  }

  // ---- The version is the CLI's own, wherever the command runs ----
  // A package.json sitting in the directory the command is run from is
  // somebody else's.
  {
    const failuresBefore = failed;
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'package.json'), JSON.stringify({ name: 'other-package', version: '0.0.0-elsewhere' }));
    const run = runIn(elsewhere, '--version');
    check(`--version reports the package the CLI belongs to, not the one in the current directory (${run.stdout.trim()})`,
      run.status === 0 && run.stdout.trim() === pkgVersion);
    check('and leaves that directory as it was', run.leftBehind.length === 0);
    report(run, failuresBefore);
  }

  // ---- An unknown flag ----
  {
    const failuresBefore = failed;
    const run = runIn(base, '--frobnicate');
    check(`--frobnicate exits 1 (status ${run.status ?? run.signal})`, run.status === 1);
    check('stderr names the flag first', run.stderr.startsWith('  Unknown option: --frobnicate'));
    check('stderr then carries the usage', run.stderr.includes('--init') && run.stderr.includes('--upgrade'));
    check('nothing goes to stdout', run.stdout === '');
    check('no prompt is reached', !run.stdout.includes('Workspace name') && !run.stderr.includes('Workspace name'));
    check('the directory is left as it was', run.leftBehind.length === 0);
    report(run, failuresBefore);
  }

  // ---- Every unknown flag, one line each ----
  {
    const failuresBefore = failed;
    const run = runIn(base, '--frobnicate', 'dir', '--bogus');
    check(`--frobnicate dir --bogus exits 1 (status ${run.status ?? run.signal})`, run.status === 1);
    check('each unknown flag gets a line of its own, in the order given',
      same(complaints(run), ['  Unknown option: --frobnicate', '  Unknown option: --bogus']));
    report(run, failuresBefore);
  }

  // ---- A mistyped flag beside a mode ----
  // Ignored, this would install a workspace in the directory.
  {
    const failuresBefore = failed;
    const run = runIn(base, '--init', '--bogus');
    check(`--init --bogus exits 1 (status ${run.status ?? run.signal})`, run.status === 1);
    check('stderr names --bogus, and not --init', same(complaints(run), ['  Unknown option: --bogus']));
    check('nothing is installed', run.leftBehind.length === 0);
    report(run, failuresBefore);
  }

  // ---- --help and --version together ----
  {
    const failuresBefore = failed;
    const run = runIn(base, '--version', '--help');
    check(`--version --help exits 0 (status ${run.status ?? run.signal})`, run.status === 0);
    check('--help comes first: the usage is printed, not the version',
      run.stdout.includes('Usage:') && run.stdout.trim() !== pkgVersion);
    check('and leaves the directory as it was', run.leftBehind.length === 0);
    report(run, failuresBefore);
  }
} finally {
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (failed > 0) {
  console.error(`${failed} check(s) failed, ${passed} passed`);
  process.exit(1);
}
console.log(`${passed} checks passed`);
