#!/usr/bin/env node
// Tests for tracker-setup.mjs (gh:231). Run: node tracker-setup.test.mjs
//
// The adapter calls go to a recording fake, so no forge is reached. The CLI
// is run once against a workspace with no tracker, to check that it refuses
// before calling anything.

import { parseArgs, runSetup } from './tracker-setup.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let passed = 0;
let failed = 0;
function assertEq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) passed++;
  else {
    failed++;
    console.error(`  FAIL: ${label}\n    expected: ${e}\n    actual:   ${a}`);
  }
}
function assertThrows(fn, pattern, label) {
  try {
    fn();
    failed++;
    console.error(`  FAIL: ${label} (did not throw)`);
  } catch (err) {
    if (pattern.test(err.message)) passed++;
    else {
      failed++;
      console.error(`  FAIL: ${label}\n    message: ${err.message}`);
    }
  }
}
const argv = (...rest) => ['node', 'tracker-setup.mjs', ...rest];

function fakeTracker() {
  const calls = [];
  return {
    calls,
    ensureLabels: async () => { calls.push(['ensureLabels']); },
    ensureMilestone: async (m) => { calls.push(['ensureMilestone', m]); },
    createEpic: async (e) => { calls.push(['createEpic', e]); return { name: e.name, native: false }; },
    listEpics: async () => { calls.push(['listEpics']); return [{ name: 'auth' }, { name: 'billing' }]; },
  };
}

// parseArgs: each --description belongs to the item just before it, and a
// title or description that looks like neither — spaces, an em dash, a
// Windows path — passes through untouched.
{
  const args = parseArgs(argv(
    '--root', 'C:\\work\\ws', '--labels',
    '--milestone', 'Backlog', '--description', 'Triage later',
    '--milestone', 'v0.1 — Alpha',
    '--epic', 'auth', '--description', 'Authentication work',
    '--list-epics',
  ));
  assertEq(args, {
    root: 'C:\\work\\ws',
    labels: true,
    milestones: [{ title: 'Backlog', description: 'Triage later' }, { title: 'v0.1 — Alpha' }],
    epics: [{ name: 'auth', description: 'Authentication work' }],
    listEpics: true,
  }, 'parseArgs pairs each --description with the item before it');
}

assertThrows(() => parseArgs(argv('--description', 'x')), /right after/, 'a --description with nothing before it is refused');
assertThrows(() => parseArgs(argv('--epic', 'a', '--labels', '--description', 'x')), /right after/, 'a --description after another flag is refused, not given to the epic');
assertThrows(() => parseArgs(argv('--milestone', 'A', '--root', '.', '--description', 'd')), /right after/, 'a --description after --root is refused, not given to the milestone');
assertThrows(() => parseArgs(argv('--epic', 'a', '--description', 'x', '--description', 'y')), /twice/, 'a second --description for one item is refused');
assertThrows(() => parseArgs(argv('--milestone')), /needs a value/, 'a flag without its value is refused');
assertThrows(() => parseArgs(argv('--milestone', '--labels')), /needs a value/, 'a flag cannot take the next flag as its value');
assertThrows(() => parseArgs(argv('--root', '.')), /nothing to do/, 'no action is a usage error');
assertThrows(() => parseArgs(argv('--labels', '--bogus')), /unknown argument/, 'an unknown argument is refused');

// runSetup: labels, then milestones, then epics, then the list — and a
// milestone or epic without a description is sent without the key.
{
  const tracker = fakeTracker();
  const summary = await runSetup(tracker, parseArgs(argv(
    '--list-epics', '--epic', 'auth', '--milestone', 'Backlog', '--description', 'Triage later', '--labels',
  )));
  assertEq(tracker.calls, [
    ['ensureLabels'],
    ['ensureMilestone', { title: 'Backlog', description: 'Triage later' }],
    ['createEpic', { name: 'auth' }],
    ['listEpics'],
  ], 'runSetup calls the adapter in a fixed order');
  assertEq(summary, { labels: true, milestones: ['Backlog'], epics: ['auth'], epicNames: ['auth', 'billing'] },
    'runSetup reports what it did');
}

{
  const tracker = fakeTracker();
  const summary = await runSetup(tracker, parseArgs(argv('--labels')));
  assertEq(summary, { labels: true, milestones: [], epics: [] }, 'without --list-epics the summary has no epicNames');
}

// The CLI refuses a workspace with no tracker before calling anything.
{
  const root = mkdtempSync(join(tmpdir(), 'tracker-setup-'));
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace: { name: 'x' } }));
  const script = fileURLToPath(new URL('./tracker-setup.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--root', root, '--labels'], { encoding: 'utf8' });
  assertEq(run.status, 1, 'a workspace with no tracker exits 1');
  assertEq(/configures no tracker/.test(run.stderr), true, 'and says why');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
