#!/usr/bin/env node
// Tests for chat-record.mjs
// Run: node template/_claude/skills/ulysses/scripts/chat-record.test.mjs
//
// Every case builds its own fixture under tmpdir. Nothing reads the real
// workspace or the real session registry.

import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  recordPath, drawerPath, emptyRecord, readRecord, writeRecord,
  listRecords, reconcile, parseArgs, resolveChatName,
  addTask, removeTask, setScope, whoami, findOwner,
  PLANS_DIR, planPath, isPlanTopic, setPlan, clearPlan,
} from './chat-record.mjs';

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed += 1; } else { failed += 1; console.error(`  FAIL: ${msg}`); }
}
function assertEq(a, e, msg) {
  const x = JSON.stringify(a); const y = JSON.stringify(e);
  if (x === y) { passed += 1; } else { failed += 1; console.error(`  FAIL: ${msg}\n    expected: ${y}\n    actual:   ${x}`); }
}
function throws(fn, msg) {
  try { fn(); failed += 1; console.error(`  FAIL: ${msg} (did not throw)`); } catch { passed += 1; }
}
function throwsSaying(fn, text, msg) {
  try {
    fn(); failed += 1; console.error(`  FAIL: ${msg} (did not throw)`);
  } catch (err) {
    assert(String(err.message).includes(text), `${msg} (said: ${err.message})`);
  }
}
function messageOf(fn) {
  try { fn(); return null; } catch (err) { return err.message; }
}
const root = () => mkdtempSync(join(tmpdir(), 'chat-record-'));
// A plan file where the record's plan points.
const writePlan = (r, topic) => {
  mkdirSync(join(r, PLANS_DIR), { recursive: true });
  writeFileSync(planPath(r, topic), '---\nname: A plan\n---\n\n## Outcome\n\nDone.\n');
};
// A record file as it is on disk, to see whether anything was written to it.
const onDisk = (r, chat) => readFileSync(recordPath(r, chat), 'utf8');
const clean = (r) => rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

console.log('# write and read round-trip');
{
  const r = root();
  try {
    const rec = emptyRecord('alpha', 'sid-1');
    rec.tasks.push({ workItem: 'gh:1', branch: 'feature/x', repo: 'app' });
    writeRecord(r, rec);
    const back = readRecord(r, 'alpha');
    assertEq(back.sessionId, 'sid-1', 'sessionId round-trips');
    assertEq(back.tasks.length, 1, 'tasks round-trip');
    assert(recordPath(r, 'alpha').includes(join('workspace-scratchpad', 'chats')), 'lives under scratchpad/chats');
  } finally { clean(r); }
}

console.log('# a rename moves the record and keeps its state');
{
  const r = root();
  try {
    const rec = emptyRecord('old-name', 'sid-7');
    rec.concerns.push('engine');
    rec.tasks.push({ workItem: 'gh:9', branch: 'feature/y', repo: 'app' });
    writeRecord(r, rec);

    const res = reconcile(r, { sessionId: 'sid-7', name: 'new-name' });
    assertEq(res.renamed, { from: 'old-name', to: 'new-name' }, 'rename reported with correct from');
    assert(!existsSync(recordPath(r, 'old-name')), 'old record file is gone');
    const moved = readRecord(r, 'new-name');
    assertEq(moved.sessionId, 'sid-7', 'sessionId preserved across rename');
    assertEq(moved.concerns, ['engine'], 'concerns survive the rename');
    assertEq(moved.tasks.length, 1, 'tasks survive the rename');
    assertEq(moved.chat, 'new-name', 'chat field updated');
  } finally { clean(r); }
}

console.log('# the drawer follows the rename');
{
  const r = root();
  try {
    writeRecord(r, emptyRecord('before', 'sid-8'));
    mkdirSync(drawerPath(r, 'before'), { recursive: true });
    writeFileSync(join(drawerPath(r, 'before'), 'braindump_idea.md'), 'thinking\n');

    reconcile(r, { sessionId: 'sid-8', name: 'after' });
    assert(existsSync(join(drawerPath(r, 'after'), 'braindump_idea.md')), 'drawer contents moved with the rename');
    assert(!existsSync(drawerPath(r, 'before')), 'old drawer is gone');
  } finally { clean(r); }
}

console.log('# a first-seen chat gets a record created');
{
  const r = root();
  try {
    const res = reconcile(r, { sessionId: 'sid-new', name: 'fresh' });
    assert(res.created === true, 'created flag set');
    const rec = readRecord(r, 'fresh');
    assertEq(rec.sessionId, 'sid-new', 'new record carries the sessionId');
    assertEq(rec.tasks, [], 'new record starts with no tasks');
  } finally { clean(r); }
}

console.log('# an unchanged name is a no-op');
{
  const r = root();
  try {
    writeRecord(r, emptyRecord('same', 'sid-2'));
    const res = reconcile(r, { sessionId: 'sid-2', name: 'same' });
    assertEq(res.renamed, null, 'no rename reported');
    assertEq(res.created, false, 'nothing created');
  } finally { clean(r); }
}

console.log('# a cleared chat goes on with the record under its name');
{
  const r = root();
  try {
    const tasks = [{ workItem: 'gh:1', branch: 'feature/x', repo: 'app' }];
    writeRecord(r, { ...emptyRecord('lead', 'sid-before'), tasks });
    const res = reconcile(r, { sessionId: 'sid-after', name: 'lead', cleared: true });
    assertEq(res, { renamed: null, created: false, pruned: [] }, 'nothing is created or renamed');
    assertEq(readRecord(r, 'lead'), { ...emptyRecord('lead', 'sid-after'), tasks }, 'the record keeps what it held, under the new session id');
    assertEq(reconcile(r, { sessionId: 'sid-first', name: 'other', cleared: true }).created, true, 'a cleared chat with no record gets a new one');
    assertEq(readRecord(r, 'lead').tasks, tasks, 'and another chat\'s record is left alone');
  } finally { clean(r); }
}

console.log('# stale records are pruned only when the live set is supplied');
{
  const r = root();
  try {
    writeRecord(r, emptyRecord('mine', 'sid-live'));
    writeRecord(r, emptyRecord('ghost', 'sid-dead'));

    // Without a live set, pruning must not be guessed at.
    const noSet = reconcile(r, { sessionId: 'sid-live', name: 'mine' });
    assertEq(noSet.pruned, [], 'no pruning without a live set');
    assert(existsSync(recordPath(r, 'ghost')), 'ghost survives when the live set is unknown');

    const withSet = reconcile(r, { sessionId: 'sid-live', name: 'mine', liveSessionIds: ['sid-live'] });
    assertEq(withSet.pruned, ['ghost'], 'stale record pruned');
    assert(!existsSync(recordPath(r, 'ghost')), 'ghost file removed');
    assert(existsSync(recordPath(r, 'mine')), 'live record untouched');
  } finally { clean(r); }
}

console.log('# concurrent chats do not collide');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-a', name: 'chat-a' });
    reconcile(r, { sessionId: 'sid-b', name: 'chat-b' });
    const all = listRecords(r).map((x) => x.chat).sort();
    assertEq(all, ['chat-a', 'chat-b'], 'both records coexist, one file each');
  } finally { clean(r); }
}

console.log('# a corrupt record does not throw');
{
  const r = root();
  try {
    mkdirSync(join(r, 'workspace-scratchpad', 'chats'), { recursive: true });
    writeFileSync(recordPath(r, 'broken'), '{ not json');
    assertEq(readRecord(r, 'broken'), null, 'corrupt record reads as null');
    assertEq(listRecords(r), [], 'corrupt record is skipped in listings');
  } finally { clean(r); }
}


console.log('# task lifecycle');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-t', name: 'worker' });

    const added = addTask(r, 'worker', { workItem: 'gh:1', branch: 'feature/a', repo: 'app' });
    assertEq(added.action, 'added', 'a new task reports action "added"');
    addTask(r, 'worker', { workItem: 'gh:2', branch: 'feature/b', repo: 'app' });
    assertEq(readRecord(r, 'worker').tasks.length, 2, 'two tasks recorded');

    // Re-recording the same work item + repo + branch is idempotent —
    // /start-work is not guaranteed to run exactly once per task.
    const again = addTask(r, 'worker', { workItem: 'gh:1', branch: 'feature/a', repo: 'app' });
    assertEq(again.action, 'unchanged', 're-adding the same triple reports action "unchanged"');
    assertEq(readRecord(r, 'worker').tasks.length, 2, 'no duplicate created');

    // A second branch for the same issue in the same repo is added
    // alongside, never a replacement (gh:206): each branch is its own
    // worktree and its own PR.
    const second = addTask(r, 'worker', { workItem: 'gh:1', branch: 'feature/a-alt', repo: 'app' });
    assertEq(second.action, 'added', 'a second branch for the same issue is added, not a swap');
    assertEq(
      readRecord(r, 'worker').tasks.filter((t) => t.workItem === 'gh:1' && t.repo === 'app').map((t) => t.branch),
      ['feature/a', 'feature/a-alt'],
      'both branches of the issue in the repo are kept',
    );

    // The same issue against two repos is a legitimate multi-repo task.
    addTask(r, 'worker', { workItem: 'gh:1', branch: 'feature/a', repo: 'api' });
    assertEq(readRecord(r, 'worker').tasks.length, 4, 'same issue in a second repo is a separate task');

    // --branch narrows removal to one branch of the item/repo.
    const one = removeTask(r, 'worker', { workItem: 'gh:1', repo: 'app', branch: 'feature/a' });
    assertEq(one.action, 'removed', 'a real removal reports action "removed"');
    assertEq(one.removed, 1, 'one branch removed');
    assert(
      !readRecord(r, 'worker').tasks.some((t) => t.branch === 'feature/a' && t.repo === 'app'),
      'the named branch is gone',
    );
    assert(
      readRecord(r, 'worker').tasks.some((t) => t.workItem === 'gh:1' && t.branch === 'feature/a-alt' && t.repo === 'app'),
      'the other branch of the issue survives',
    );
    assert(
      readRecord(r, 'worker').tasks.some((t) => t.workItem === 'gh:1' && t.repo === 'api'),
      'the other repo\'s task survives',
    );

    // No --branch removes every branch of the item/repo.
    const rest = removeTask(r, 'worker', { workItem: 'gh:1', repo: 'app' });
    assertEq(rest.removed, 1, 'the remaining branch of the item/repo removed');
    assert(
      !readRecord(r, 'worker').tasks.some((t) => t.workItem === 'gh:1' && t.repo === 'app'),
      'nothing of the item/repo remains',
    );
    assertEq(readRecord(r, 'worker').tasks.length, 2, 'gh:2 and the api entry remain');

    const noop = removeTask(r, 'worker', { workItem: 'nope' });
    assertEq(noop.action, 'unchanged', 'removing an absent task reports action "unchanged"');
    assertEq(noop.removed, 0, 'removing an absent task is a no-op');
  } finally { clean(r); }
}

console.log('# remove-all: --work-item with no branch takes every branch across repos');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-rm', name: 'remover' });
    addTask(r, 'remover', { workItem: 'gh:3', branch: 'feature/one', repo: 'app' });
    addTask(r, 'remover', { workItem: 'gh:3', branch: 'feature/two', repo: 'app' });
    addTask(r, 'remover', { workItem: 'gh:3', branch: 'feature/two', repo: 'api' });
    addTask(r, 'remover', { workItem: 'gh:4', branch: 'feature/other', repo: 'app' });

    // With --repo: every branch of the item in that repo.
    const inRepo = removeTask(r, 'remover', { workItem: 'gh:3', repo: 'app' });
    assertEq(inRepo.action, 'removed', 'removal across branches reports action "removed"');
    assertEq(inRepo.removed, 2, 'both branches in the repo removed at once');
    assertEq(
      readRecord(r, 'remover').tasks.filter((t) => t.workItem === 'gh:3').map((t) => t.repo),
      ['api'],
      'the item\'s entry in the other repo survives',
    );

    // Without --repo: every branch of the item everywhere.
    const everywhere = removeTask(r, 'remover', { workItem: 'gh:3' });
    assertEq(everywhere.removed, 1, 'the last entry of the item removed');
    assert(
      !readRecord(r, 'remover').tasks.some((t) => t.workItem === 'gh:3'),
      'nothing of the item remains',
    );
    assertEq(readRecord(r, 'remover').tasks.length, 1, 'the unrelated task survives');
  } finally { clean(r); }
}

console.log('# tasks without a tracker: workItem null, keyed by branch + repo');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-n', name: 'nowork' });

    const added = addTask(r, 'nowork', { branch: 'feature/local', repo: 'app' });
    assertEq(added.action, 'added', 'a task with no work item is recorded');
    assertEq(
      readRecord(r, 'nowork').tasks,
      [{ workItem: null, branch: 'feature/local', repo: 'app' }],
      'the entry carries workItem: null',
    );

    // Re-recording the same branch + repo is idempotent, exactly as
    // re-recording a tracked task is — /start-work is not always run exactly
    // once, with or without a tracker.
    const again = addTask(r, 'nowork', { branch: 'feature/local', repo: 'app' });
    assertEq(again.action, 'unchanged', 'identity without a work item is branch + repo');
    assertEq(readRecord(r, 'nowork').tasks.length, 1, 'no duplicate created');
    addTask(r, 'nowork', { branch: 'feature/other', repo: 'app' });
    assertEq(readRecord(r, 'nowork').tasks.length, 2, 'a second branch in the same repo is a separate task');

    // Branch-only removal needs no repo — the branch names the task in any
    // repo — and takes a tracked entry on the branch as readily as a
    // tracker-less one: the branch is the one thing every entry has.
    addTask(r, 'nowork', { workItem: 'gh:5', branch: 'feature/other', repo: 'app' });
    const rm = removeTask(r, 'nowork', { branch: 'feature/local' });
    assertEq(rm.action, 'removed', 'remove works without a work item, by branch');
    assertEq(
      readRecord(r, 'nowork').tasks,
      [{ workItem: null, branch: 'feature/other', repo: 'app' }, { workItem: 'gh:5', branch: 'feature/other', repo: 'app' }],
      'only the matching branch removed',
    );
    const both = removeTask(r, 'nowork', { branch: 'feature/other' });
    assertEq(both.removed, 2, 'the tracker-less entry and the tracked one on the branch are both removed');
    assertEq(
      both.removedTasks,
      [{ workItem: null, branch: 'feature/other', repo: 'app' }, { workItem: 'gh:5', branch: 'feature/other', repo: 'app' }],
      'removedTasks names both, in record order',
    );
    assertEq(readRecord(r, 'nowork').tasks, [], 'no entry on the branch survives a branch-only removal');

    throws(() => removeTask(r, 'nowork', {}), 'removeTask needs a work item or a branch');
  } finally { clean(r); }
}

console.log('# remove by branch alone takes an entry that has a work item');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-b1', name: 'worker' });
    const task = { workItem: 'gh:7', branch: 'feature/x', repo: 'app' };
    addTask(r, 'worker', task);
    const res = removeTask(r, 'worker', { branch: 'feature/x' });
    assertEq(res.action, 'removed', 'a branch alone removes an entry that has a work item');
    assertEq(res.removed, 1, 'one entry removed');
    assertEq(res.removedTasks, [task], 'removedTasks carries the entry as it was recorded');
    assertEq(readRecord(r, 'worker').tasks, [], 'nothing of it stays on the record');
  } finally { clean(r); }
}

console.log('# remove by branch alone takes every entry on the branch, and only those');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-b2', name: 'worker' });
    const onBranch = [
      { workItem: 'gh:7', branch: 'feature/x', repo: 'app' },
      { workItem: 'gh:7', branch: 'feature/x', repo: 'api' },
      { workItem: 'gh:8', branch: 'feature/x', repo: 'app' },
      { workItem: null, branch: 'feature/x', repo: 'app' },
    ];
    const offBranch = [
      { workItem: 'gh:7', branch: 'feature/y', repo: 'app' },
      { workItem: null, branch: 'feature/y', repo: 'api' },
    ];
    // Alternated, so that record order is not the order of either answer.
    for (const t of [onBranch[0], offBranch[0], onBranch[1], offBranch[1], onBranch[2], onBranch[3]]) {
      addTask(r, 'worker', t);
    }

    const res = removeTask(r, 'worker', { branch: 'feature/x' });
    assertEq(res.action, 'removed', 'removal by branch reports action "removed"');
    assertEq(res.removed, 4, 'every entry on the branch goes, across repos and work items');
    assertEq(res.removedTasks, onBranch, 'removedTasks lists exactly what went, in record order');
    assertEq(readRecord(r, 'worker').tasks, offBranch, 'the entries on other branches stay');
    assertEq(res.record.tasks, offBranch, 'the returned record agrees with the disk');
  } finally { clean(r); }
}

console.log('# remove by branch and repo takes only that repo\'s entries');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-b3', name: 'worker' });
    const inApi = [
      { workItem: 'gh:9', branch: 'feature/x', repo: 'api' },
      { workItem: null, branch: 'feature/x', repo: 'api' },
    ];
    const elsewhere = [
      { workItem: 'gh:9', branch: 'feature/x', repo: 'app' },
      { workItem: null, branch: 'feature/x', repo: '.' },
    ];
    for (const t of [inApi[0], elsewhere[0], inApi[1], elsewhere[1]]) addTask(r, 'worker', t);

    const res = removeTask(r, 'worker', { branch: 'feature/x', repo: 'api' });
    assertEq(res.action, 'removed', 'removal by branch and repo reports action "removed"');
    assertEq(res.removed, 2, 'the branch\'s entries in that repo are removed');
    assertEq(res.removedTasks, inApi, 'removedTasks lists exactly those');
    assertEq(readRecord(r, 'worker').tasks, elsewhere, 'the same branch in other repos stays');
  } finally { clean(r); }
}

console.log('# a given work item still selects only its own entries');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-b4', name: 'worker' });
    const gh1 = [
      { workItem: 'gh:1', branch: 'feature/x', repo: 'app' },
      { workItem: 'gh:1', branch: 'feature/x', repo: 'api' },
      { workItem: 'gh:1', branch: 'feature/y', repo: 'app' },
    ];
    const others = [
      { workItem: 'gh:2', branch: 'feature/x', repo: 'app' },
      { workItem: null, branch: 'feature/x', repo: 'app' },
    ];
    for (const t of [gh1[0], others[0], gh1[1], others[1], gh1[2]]) addTask(r, 'worker', t);

    const narrowed = removeTask(r, 'worker', { workItem: 'gh:1', branch: 'feature/x' });
    assertEq(narrowed.removedTasks, [gh1[0], gh1[1]], 'a work item and a branch take that item\'s entries on that branch');
    assertEq(
      readRecord(r, 'worker').tasks,
      [others[0], others[1], gh1[2]],
      'another work item\'s entry on the same branch stays',
    );

    const every = removeTask(r, 'worker', { workItem: 'gh:2' });
    assertEq(every.removedTasks, [others[0]], 'a work item alone takes that item\'s entries');
    assertEq(readRecord(r, 'worker').tasks, [others[1], gh1[2]], 'the other entries on the same branch stay');

    // A blank work item is given, not absent: it matches nothing, and never
    // falls through to the branch.
    const blank = removeTask(r, 'worker', { workItem: '', branch: 'feature/x' });
    assertEq([blank.action, blank.removed, blank.removedTasks], ['unchanged', 0, []], 'a blank work item removes nothing');
    assertEq(readRecord(r, 'worker').tasks, [others[1], gh1[2]], 'the tracker-less entry on the branch stays');
  } finally { clean(r); }
}

console.log('# removedTasks carries each entry as recorded, its base included');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-b5', name: 'worker' });
    const task = { workItem: 'gh:42', branch: 'feature/x', repo: 'app' };
    addTask(r, 'worker', { ...task, base: 'origin/integration/w' });
    addTask(r, 'worker', { ...task, workItem: null, base: 'integration/w' });
    const res = removeTask(r, 'worker', { branch: 'feature/x' });
    assertEq(res.removedTasks, [
      { ...task, base: 'integration/w' },
      { ...task, workItem: null, base: 'integration/w' },
    ], 'each taken entry comes back whole');
  } finally { clean(r); }
}

console.log('# --remove-task CLI: a removal is silent; one that removes nothing says so on stderr');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-b6', name: 'worker' });
    addTask(r, 'worker', { workItem: 'gh:70', branch: 'feature/x', repo: 'app' });
    addTask(r, 'worker', { workItem: 'gh:70', branch: 'feature/y', repo: 'app' });
    const script = fileURLToPath(new URL('./chat-record.mjs', import.meta.url));
    const remove = (...selector) => spawnSync(process.execPath,
      [script, '--root', r, '--remove-task', '--chat', 'worker', ...selector], { encoding: 'utf8' });
    // A stdout that is not JSON shows up as itself in the assertion.
    const json = (run) => { try { return JSON.parse(run.stdout); } catch { return run.stdout; } };

    const first = remove('--branch', 'feature/x', '--repo', 'app');
    assertEq(first.status, 0, 'a removal by branch exits 0');
    assertEq(first.stderr, '', 'a removal prints nothing on stderr');
    assertEq([json(first).action, json(first).removed, json(first).removedTasks],
      ['removed', 1, [{ workItem: 'gh:70', branch: 'feature/x', repo: 'app' }]], 'stdout is the JSON of the removal');
    assertEq(readRecord(r, 'worker').tasks,
      [{ workItem: 'gh:70', branch: 'feature/y', repo: 'app' }], 'the entry is off the record on disk');

    const again = remove('--branch', 'feature/x', '--repo', 'app');
    assertEq(again.status, 0, 'the same call again still exits 0');
    assertEq(again.stderr,
      'chat-record: nothing removed: no task of chat "worker" matches --branch "feature/x" --repo "app"\n',
      'a call that removes nothing names its selectors on stderr');
    assertEq(json(again), {
      record: readRecord(r, 'worker'), action: 'unchanged', removed: 0, removedTasks: [],
    }, 'and prints the unchanged result as JSON');

    // Only the selectors given, always in the order --work-item, --branch,
    // --repo, whatever order the flags had on the command line.
    assertEq(remove('--repo', 'app', '--branch', 'feature/x', '--work-item', 'gh:70').stderr,
      'chat-record: nothing removed: no task of chat "worker" matches --work-item "gh:70" --branch "feature/x" --repo "app"\n',
      'every selector, in that order');
    assertEq(remove('--work-item', 'gh:999').stderr,
      'chat-record: nothing removed: no task of chat "worker" matches --work-item "gh:999"\n',
      'a work item alone');
    const blank = remove('--work-item', '', '--branch', 'feature/y');
    assertEq([blank.status, json(blank).action, blank.stderr],
      [0, 'unchanged', 'chat-record: nothing removed: no task of chat "worker" matches --work-item "" --branch "feature/y"\n'],
      'a blank --work-item is given, not absent: it removes nothing, and the quotes show it is blank');

    // A selector flag with no value would read as "not given" and widen the
    // removal to every work item on the branch. It is refused first.
    addTask(r, 'worker', { workItem: 'gh:71', branch: 'feature/y', repo: 'app' });
    const refused = remove('--branch', 'feature/y', '--repo', 'app', '--work-item');
    assertEq([refused.status, refused.stdout, refused.stderr],
      [2, '', 'chat-record: --remove-task: --work-item needs a value\n'],
      'a selector flag with no value exits 2 and names the flag');
    assertEq(readRecord(r, 'worker').tasks, [
      { workItem: 'gh:70', branch: 'feature/y', repo: 'app' },
      { workItem: 'gh:71', branch: 'feature/y', repo: 'app' },
    ], 'and the record on disk is untouched');
  } finally { clean(r); }
}

console.log('# a task may target the workspace repo (repo: ".")');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-w', name: 'wsworker' });
    addTask(r, 'wsworker', { workItem: 'gh:6', branch: 'feature/ws', repo: '.' });
    assertEq(
      readRecord(r, 'wsworker').tasks,
      [{ workItem: 'gh:6', branch: 'feature/ws', repo: '.' }],
      'repo "." round-trips through the record',
    );
    // Identity is workItem + repo + branch, so the same issue against "." and
    // a project repo are two entries — a multi-repo task including the
    // workspace itself.
    addTask(r, 'wsworker', { workItem: 'gh:6', branch: 'feature/ws', repo: 'app' });
    assertEq(readRecord(r, 'wsworker').tasks.length, 2, '"." and a project repo are distinct targets');
    assertEq(removeTask(r, 'wsworker', { workItem: 'gh:6', repo: '.' }).removed, 1, 'remove targets the "." entry only');
    assert(
      readRecord(r, 'wsworker').tasks.some((t) => t.workItem === 'gh:6' && t.repo === 'app'),
      'the project-repo entry survives',
    );
  } finally { clean(r); }
}

console.log('# scope declaration');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-s', name: 'scoped' });
    setScope(r, 'scoped', { epic: 'engine', labels: ['llm-quality'], paths: ['src/metrics/**'] });
    const rec = readRecord(r, 'scoped');
    assertEq(rec.scope.epic, 'engine', 'epic recorded');
    assertEq(rec.scope.labels, ['llm-quality'], 'labels recorded');
    assertEq(rec.scope.paths, ['src/metrics/**'], 'paths recorded');
  } finally { clean(r); }
}

console.log('# task ops refuse to invent a record');
{
  const r = root();
  try {
    throws(() => addTask(r, 'ghost', { workItem: 'gh:1', branch: 'b' }), 'addTask on a missing record throws');
    throws(() => removeTask(r, 'ghost', { workItem: 'gh:1' }), 'removeTask on a missing record throws');
    reconcile(r, { sessionId: 'x', name: 'real' });
    throws(() => addTask(r, 'real', { workItem: 'gh:1' }), 'addTask requires a branch');
  } finally { clean(r); }
}

console.log('# resolveChatName: a registry without a name must not rename to the UUID');
{
  const r = root();
  try {
    writeRecord(r, emptyRecord('real-name', 'sid-9'));
    assertEq(resolveChatName(r, { sessionId: 'sid-9', registryName: null }), 'real-name', 'existing record name beats the raw id');
    assertEq(resolveChatName(r, { sessionId: 'sid-9', registryName: 'from-registry' }), 'from-registry', 'registry name beats everything');
    assertEq(resolveChatName(r, { sessionId: 'sid-fresh', registryName: null }), 'sid-fresh', 'a new unnamed chat falls back to its id');
    assertEq(resolveChatName(r, { sessionId: 'sid-fresh', registryName: 'named-anyway' }), 'named-anyway', 'a named new chat uses the name');
  } finally { clean(r); }
}

console.log('# parseArgs validation');
{
  throws(() => parseArgs(['node', 's']), 'a mode is required');
  throws(() => parseArgs(['node', 's', '--reconcile']), '--reconcile needs session-id and name');
  throws(() => parseArgs(['node', 's', '--bogus']), 'unknown flag rejected');
  throws(() => parseArgs(['node', 's', '--add-task', '--chat', 'c']), '--add-task needs a branch');
  throws(() => parseArgs(['node', 's', '--remove-task']), '--remove-task needs chat and a selector');
  throws(() => parseArgs(['node', 's', '--remove-task', '--chat', 'c']), '--remove-task needs work-item or branch');
  // A selector flag given with no value is refused by name. Each case is
  // otherwise a valid call, so the missing value is its only fault: read as
  // "not given" it would widen the removal.
  throwsSaying(() => parseArgs(['node', 's', '--remove-task', '--chat', 'c', '--branch', 'b', '--work-item']),
    '--work-item needs a value', 'a --work-item with no value is refused');
  throwsSaying(() => parseArgs(['node', 's', '--remove-task', '--chat', 'c', '--work-item', 'gh:1', '--branch']),
    '--branch needs a value', 'a --branch with no value is refused');
  throwsSaying(() => parseArgs(['node', 's', '--remove-task', '--chat', 'c', '--branch', 'b', '--repo']),
    '--repo needs a value', 'a --repo with no value is refused');
  const empty = parseArgs(['node', 's', '--remove-task', '--chat', 'c', '--work-item', '', '--branch', 'b', '--repo', '']);
  assertEq([empty.workItem, empty.branch, empty.repo], ['', 'b', ''], 'an empty string is still a value');
  assertEq(
    parseArgs(['node', 's', '--remove-task', '--chat', 'c', '--work-item', 'gh:1', '--branch', '']).branch,
    '',
    'an empty --branch beside a work item is still a value',
  );
  const noTracker = parseArgs(['node', 's', '--add-task', '--chat', 'c', '--branch', 'feature/x', '--repo', 'app']);
  assertEq([noTracker.mode, noTracker.chat, noTracker.branch, noTracker.repo, noTracker.workItem],
    ['add-task', 'c', 'feature/x', 'app', null], '--work-item is optional on --add-task');
  const rmBranch = parseArgs(['node', 's', '--remove-task', '--chat', 'c', '--branch', 'feature/x']);
  assertEq([rmBranch.mode, rmBranch.branch], ['remove-task', 'feature/x'], '--remove-task can select by branch alone');
  const ok = parseArgs(['node', 's', '--root', '/tmp/x', '--reconcile', '--session-id', 'i', '--name', 'n']);
  assertEq([ok.root, ok.mode, ok.sessionId, ok.name], ['/tmp/x', 'reconcile', 'i', 'n'], 'valid args parse');
  assertEq(parseArgs(['node', 's', '--root', '/tmp/x', '--whoami']).mode, 'whoami', '--whoami parses as a mode');
  throws(() => parseArgs(['node', 's', '--owner']), '--owner requires a work item');
  const own = parseArgs(['node', 's', '--owner', 'gh:42']);
  assertEq([own.mode, own.workItem], ['owner', 'gh:42'], '--owner parses with its work item');
}

console.log('# whoami resolves this chat\'s record from the session id');
{
  const r = root();
  try {
    writeRecord(r, emptyRecord('alpha', 'sid-live'));
    writeRecord(r, emptyRecord('beta', 'sid-other'));
    assertEq(whoami(r, { env: { CLAUDE_CODE_SESSION_ID: 'sid-live' } }), 'alpha', 'a sessionId match resolves the record name');
    assertEq(whoami(r, { env: { CLAUDE_CODE_SESSION_ID: 'sid-none' } }), null, 'no matching record is null');
    assertEq(whoami(r, { env: {} }), null, 'an unset env var is null, not a guess');
  } finally { clean(r); }
}

console.log('# whoami CLI: bare name on stdout, silence and exit 1 without a match');
{
  const r = root();
  try {
    writeRecord(r, emptyRecord('alpha', 'sid-live'));
    const script = fileURLToPath(new URL('./chat-record.mjs', import.meta.url));
    const out = execFileSync(process.execPath, [script, '--root', r, '--whoami'], {
      encoding: 'utf-8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'sid-live' },
    });
    assertEq(out.trim(), 'alpha', 'CLI prints the bare record name');

    let exit = null;
    let silent = '';
    try {
      silent = execFileSync(process.execPath, [script, '--root', r, '--whoami'], {
        encoding: 'utf-8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'sid-none' },
      });
    } catch (err) {
      exit = err.status;
      silent = err.stdout;
    }
    assertEq(exit, 1, 'no match exits 1');
    assertEq(String(silent), '', 'no match prints nothing');
  } finally { clean(r); }
}

console.log('# findOwner: the chat a work item\'s tasks belong to (gh:188)');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-o1', name: 'owner' });
    addTask(r, 'owner', { workItem: 'gh:40', branch: 'feature/shared', repo: 'app' });
    addTask(r, 'owner', { workItem: 'gh:40', branch: 'feature/shared', repo: '.' });
    reconcile(r, { sessionId: 'sid-b', name: 'bystander' });
    addTask(r, 'bystander', { workItem: 'gh:41', branch: 'feature/other', repo: 'app' });

    assertEq(
      findOwner(r, 'gh:40'),
      { chat: 'owner', branches: [{ branch: 'feature/shared', repos: ['app', '.'] }] },
      'the owning chat, its branch, and every repo of that branch',
    );
    assertEq(findOwner(r, 'gh:999'), null, 'an unowned work item is null');
    assertEq(findOwner(r, null), null, 'a missing work item is null');

    // One issue on two branches: the answer carries both, each with its own
    // repos — the first must not hide the second (gh:206).
    addTask(r, 'owner', { workItem: 'gh:42', branch: 'feature/one', repo: 'app' });
    addTask(r, 'owner', { workItem: 'gh:42', branch: 'feature/two', repo: 'app' });
    addTask(r, 'owner', { workItem: 'gh:42', branch: 'feature/two', repo: 'api' });
    assertEq(
      findOwner(r, 'gh:42'),
      { chat: 'owner', branches: [
        { branch: 'feature/one', repos: ['app'] },
        { branch: 'feature/two', repos: ['app', 'api'] },
      ] },
      'every branch of the issue, each with its own repos',
    );

    // A tracker-less task carries workItem null — it is never an owner hit.
    reconcile(r, { sessionId: 'sid-n', name: 'nowork' });
    addTask(r, 'nowork', { branch: 'feature/local', repo: 'app' });
    assertEq(findOwner(r, 'feature/local'), null, 'a branch is not a work item — no false match');
  } finally { clean(r); }
}

console.log('# findOwner: a stray duplicate answers with the most recent record');
{
  const r = root();
  try {
    // An adoption that kept the old entry leaves two records listing the
    // task; the chat that touched its record last is the live owner.
    const older = emptyRecord('older', 'sid-old');
    older.tasks.push({ workItem: 'gh:50', branch: 'feature/dup', repo: 'app' });
    writeRecord(r, older);
    const newer = emptyRecord('newer', 'sid-new');
    newer.tasks.push({ workItem: 'gh:50', branch: 'feature/dup', repo: 'app' });
    writeRecord(r, newer);
    // Force the ordering — write mtimes can tie on coarse filesystems.
    const day = 24 * 60 * 60 * 1000;
    const ago = (d) => new Date(Date.now() - d * day);
    utimesSync(recordPath(r, 'older'), ago(7), ago(7));
    assertEq(findOwner(r, 'gh:50').chat, 'newer', 'the most recently modified record wins');
    utimesSync(recordPath(r, 'newer'), ago(14), ago(14));
    assertEq(findOwner(r, 'gh:50').chat, 'older', 'touching the older record flips the answer');
  } finally { clean(r); }
}

console.log('# --owner CLI: JSON on stdout, silence and exit 1 without an owner');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-c', name: 'cliowner' });
    addTask(r, 'cliowner', { workItem: 'gh:60', branch: 'feature/cli-owner', repo: 'app' });
    const script = fileURLToPath(new URL('./chat-record.mjs', import.meta.url));
    const out = JSON.parse(execFileSync(process.execPath, [script, '--root', r, '--owner', 'gh:60'], { encoding: 'utf8' }));
    assertEq(
      out,
      { chat: 'cliowner', branches: [{ branch: 'feature/cli-owner', repos: ['app'] }] },
      'CLI prints the owner payload',
    );

    let exit = null;
    let silent = '';
    try {
      silent = execFileSync(process.execPath, [script, '--root', r, '--owner', 'gh:999'], { encoding: 'utf8' });
    } catch (err) {
      exit = err.status;
      silent = err.stdout;
    }
    assertEq(exit, 1, 'no owner exits 1');
    assertEq(String(silent), '', 'no owner prints nothing');
  } finally { clean(r); }
}

console.log('# nothing is written outside the given root (gh:142 regression)');
{
  const r = root();
  const elsewhere = mkdtempSync(join(tmpdir(), 'chat-cwd-'));
  const original = process.cwd();
  try {
    process.chdir(elsewhere);
    reconcile(r, { sessionId: 'sid-z', name: 'zed' });
    assert(existsSync(recordPath(r, 'zed')), 'record written under the given root');
    assertEq(readdirSync(elsewhere), [], 'nothing written into cwd');
  } finally {
    process.chdir(original);
    clean(r); clean(elsewhere);
  }
}

console.log('# a task entry keeps the base it merges into (gh:313)');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-1', name: 'worker' });
    const task = { workItem: 'gh:42', branch: 'feature/x', repo: 'app' };
    assertEq(addTask(r, 'worker', task).action, 'added', 'recorded without a base');
    assertEq('base' in readRecord(r, 'worker').tasks[0], false, 'no base, no key');
    assertEq(findOwner(r, 'gh:42').branches, [{ branch: 'feature/x', repos: ['app'] }], 'findOwner says nothing about bases when there are none');
    assertEq(addTask(r, 'worker', { ...task, base: 'origin/integration/w' }).action, 'updated', 'the same task given a base is updated');
    assertEq(readRecord(r, 'worker').tasks, [{ ...task, base: 'integration/w' }], 'one entry, holding the branch rather than the remote ref');
    assertEq(addTask(r, 'worker', task).action, 'unchanged', 'recording it again without a base');
    assertEq(readRecord(r, 'worker').tasks[0].base, 'integration/w', 'keeps the base it has');
    addTask(r, 'worker', { ...task, repo: '.' });
    assertEq(findOwner(r, 'gh:42').branches, [{ branch: 'feature/x', repos: ['app', '.'], bases: { app: 'integration/w' } }], 'findOwner names the base per repo');
    assertEq(removeTask(r, 'worker', task).action, 'removed', 'removal needs no base');
  } finally { clean(r); }
  assertEq(parseArgs(['node', 's', '--add-task', '--chat', 'c', '--branch', 'b', '--base', 'integration/w']).base, 'integration/w', '--base parses');
  throws(() => parseArgs(['node', 's', '--remove-task', '--chat', 'c', '--branch', 'b', '--base', 'x']), '--base belongs to --add-task');
}

console.log('# a record with no plan has no plan key');
{
  const keys = ['chat', 'sessionId', 'scope', 'concerns', 'tasks'];
  assertEq(Object.keys(emptyRecord('alpha', 'sid-1')), keys, 'an empty record has the keys it always had');
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-p', name: 'plain' });
    assertEq(Object.keys(readRecord(r, 'plain')), keys, 'a new record on disk has no plan key');
    const rec = emptyRecord('kept', 'sid-k');
    rec.concerns.push('engine');
    writeRecord(r, rec);
    assertEq(Object.keys(readRecord(r, 'kept')), keys, 'a written record gains none');
    clearPlan(r, 'plain');
    assertEq(Object.keys(readRecord(r, 'plain')), keys, 'and a clear that clears nothing adds none');
  } finally { clean(r); }
}

console.log('# isPlanTopic and planPath');
{
  assertEq(PLANS_DIR, join('workspace-scratchpad', 'plans'), 'plans live under scratchpad/plans');
  const r = root();
  try {
    const p = planPath(r, 'faster-checkout');
    assertEq(p, join(resolve(r), 'workspace-scratchpad', 'plans', 'faster-checkout.md'), 'the plan is {topic}.md there, under the root');
    assert(isAbsolute(p), 'and the path is absolute');
  } finally { clean(r); }
  for (const topic of ['a', '0', 'checkout', 'faster-checkout', 'faster.checkout', 'v2', 'a-1.b-2', 'checkout-v2']) {
    assertEq(isPlanTopic(topic), true, `${JSON.stringify(topic)} is a plan topic`);
  }
  // Separators stay out, so do "..", spaces, quotes, newlines and upper case.
  for (const value of [
    '', '-checkout', 'checkout-', '.checkout', 'checkout.', 'a--b', 'a-.b', 'a..b', 'a.b.', 'a.b-',
    'Checkout', 'CHECKOUT', 'café', 'two words', ' lead', 'lead ', 'a_b', 'a/b', 'a\\b', '..', '../etc',
    'a:b', 'a"b', "a'b", 'tab\t', 'line\nbreak', 'checkout\n', 'checkout\r\n', 'checkout\r',
  ]) {
    assertEq(isPlanTopic(value), false, `${JSON.stringify(value)} is not a plan topic`);
  }
  for (const value of [null, undefined, 42, true, {}, ['a'], new String('a')]) {
    assertEq(isPlanTopic(value), false, `a ${value === null ? 'null' : typeof value} is not a plan topic`);
  }
}

console.log('# setPlan records the plan a chat leads');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-lead', name: 'lead' });
    writePlan(r, 'faster-checkout');
    const res = setPlan(r, 'lead', 'faster-checkout');
    assertEq([res.action, res.record.plan], ['set', 'faster-checkout'], 'a new lead reports action "set"');
    assertEq(res.record, readRecord(r, 'lead'), 'the returned record is the one on disk');
    assertEq(readRecord(r, 'lead').plan, 'faster-checkout', 'the record holds the topic');

    const again = setPlan(r, 'lead', 'faster-checkout');
    assertEq([again.action, again.record], ['unchanged', res.record], 'leading the same plan again reports action "unchanged"');
  } finally { clean(r); }
}

console.log('# setPlan refuses, and writes nothing');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-a', name: 'alpha' });
    writePlan(r, 'faster-checkout');
    let before = onDisk(r, 'alpha');

    for (const bad of ['', 'Faster-Checkout', 'two words', 'a/b', '..', 'a..b', 'line\nbreak', null, undefined, 7]) {
      throwsSaying(() => setPlan(r, 'alpha', bad), 'is not a plan topic', `the topic ${JSON.stringify(bad)} is refused`);
      assertEq(onDisk(r, 'alpha'), before, `and the record is untouched (${JSON.stringify(bad)})`);
    }

    throwsSaying(() => setPlan(r, 'ghost', 'faster-checkout'), 'no chat record for "ghost"', 'a chat with no record is refused');
    assert(!existsSync(recordPath(r, 'ghost')), 'and no record is made for it');
    assertEq(onDisk(r, 'alpha'), before, 'and the other record is untouched');

    throwsSaying(() => setPlan(r, 'alpha', 'gift-notes'), planPath(r, 'gift-notes'), 'a plan with no file is refused, naming the path it looked for');
    assertEq(onDisk(r, 'alpha'), before, 'and the record is untouched');

    // A plan has one lead. Which chat leads it is the operator's decision.
    reconcile(r, { sessionId: 'sid-b', name: 'beta' });
    setPlan(r, 'beta', 'faster-checkout');
    const beta = onDisk(r, 'beta');
    const said = messageOf(() => setPlan(r, 'alpha', 'faster-checkout'));
    assert(said?.includes('"beta"') && said.includes('--clear-plan first') && said.includes('operator'),
      `a plan another chat leads is refused, naming that chat, how it is released and whose decision it is (said: ${said})`);
    assertEq([onDisk(r, 'alpha'), onDisk(r, 'beta')], [before, beta], 'and neither record is touched');

    // A chat leads one plan.
    writePlan(r, 'gift-notes');
    // On a file system that ignores case, "Beta" finds the record of "beta".
    // A record filed under another spelling of its name stands in for that.
    writeFileSync(recordPath(r, 'other-spelling'), JSON.stringify({ ...readRecord(r, 'beta'), chat: 'beta' }));
    assertEq(setPlan(r, 'other-spelling', 'faster-checkout').action, 'unchanged', 'a chat is not refused its own plan over the spelling of its name');
    rmSync(recordPath(r, 'other-spelling'));

    const other = messageOf(() => setPlan(r, 'beta', 'gift-notes'));
    assert(other?.includes('"faster-checkout"') && other.includes('Release it with --clear-plan first'),
      `a chat that leads another plan is refused, naming that plan (said: ${other})`);
    assertEq(onDisk(r, 'beta'), beta, 'and its record is untouched');
  } finally { clean(r); }
}

console.log('# a refusal writes nothing where there was no record at all');
{
  const r = root();
  try {
    writePlan(r, 'faster-checkout');
    throws(() => setPlan(r, 'ghost', 'faster-checkout'), 'setPlan on a missing record throws');
    throws(() => clearPlan(r, 'ghost'), 'clearPlan on a missing record throws');
    assert(!existsSync(join(r, 'workspace-scratchpad', 'chats')), 'the chats folder is not made');
  } finally { clean(r); }
}

console.log('# clearPlan takes the plan off');
{
  const r = root();
  try {
    reconcile(r, { sessionId: 'sid-c', name: 'lead' });
    const none = clearPlan(r, 'lead');
    assertEq([none.action, none.plan], ['unchanged', null], 'a chat that leads no plan reports action "unchanged" with plan null');
    assertEq('plan' in none.record, false, 'and gains no plan key');

    writePlan(r, 'faster-checkout');
    setPlan(r, 'lead', 'faster-checkout');
    const off = clearPlan(r, 'lead');
    assertEq([off.action, off.plan], ['cleared', 'faster-checkout'], 'clearing reports action "cleared" with the topic it took off');
    assertEq('plan' in off.record, false, 'the returned record has no plan key');
    assertEq('plan' in readRecord(r, 'lead'), false, 'nor has the record on disk');
    assertEq(readRecord(r, 'lead').tasks, [], 'and the rest of the record is as it was');

    assertEq(clearPlan(r, 'lead').action, 'unchanged', 'clearing again reports action "unchanged"');
    assertEq(readRecord(r, 'lead'), off.record, 'and writes nothing');

    // Released, the plan can be led by another chat.
    reconcile(r, { sessionId: 'sid-d', name: 'next' });
    assertEq(setPlan(r, 'next', 'faster-checkout').action, 'set', 'a released plan can be led by another chat');
    // A value that is no topic still comes off, rather than being left on the record.
    const rec = readRecord(r, 'next');
    rec.plan = 'Not a topic';
    writeRecord(r, rec);
    assertEq(clearPlan(r, 'next').plan, 'Not a topic', 'a value that is no topic is taken off too');
    assertEq('plan' in readRecord(r, 'next'), false, 'and is gone');
  } finally { clean(r); }
}

console.log('# the plan survives a rename, twice in a row');
{
  const r = root();
  try {
    writePlan(r, 'faster-checkout');
    reconcile(r, { sessionId: 'sid-r', name: 'one' });
    setPlan(r, 'one', 'faster-checkout');
    reconcile(r, { sessionId: 'sid-r', name: 'two' });
    assert(!existsSync(recordPath(r, 'one')), 'the first rename moved the record');
    assertEq(readRecord(r, 'two').plan, 'faster-checkout', 'the plan came with it');
    reconcile(r, { sessionId: 'sid-r', name: 'three' });
    assert(!existsSync(recordPath(r, 'two')), 'and so did the second');
    assertEq([readRecord(r, 'three').chat, readRecord(r, 'three').plan], ['three', 'faster-checkout'], 'the plan is still on it');
    reconcile(r, { sessionId: 'sid-r', name: 'three' });
    assertEq(readRecord(r, 'three').plan, 'faster-checkout', 'a start under the same name keeps it');
    assertEq(listRecords(r).map((x) => x.plan), ['faster-checkout'], 'one record, one lead');
  } finally { clean(r); }
}

console.log('# the plan is kept through task and scope changes');
{
  const r = root();
  try {
    writePlan(r, 'faster-checkout');
    reconcile(r, { sessionId: 'sid-k', name: 'worker' });
    setPlan(r, 'worker', 'faster-checkout');
    const plan = () => readRecord(r, 'worker').plan;
    addTask(r, 'worker', { workItem: 'gh:1', branch: 'feature/a', repo: 'app' });
    assertEq(plan(), 'faster-checkout', 'addTask keeps the plan');
    addTask(r, 'worker', { workItem: 'gh:1', branch: 'feature/a', repo: 'app' });
    assertEq(plan(), 'faster-checkout', 'and so does adding the same task again');
    setScope(r, 'worker', { epic: 'storefront', labels: ['feat'], paths: [] });
    assertEq(plan(), 'faster-checkout', 'setScope keeps the plan');
    removeTask(r, 'worker', { workItem: 'gh:1' });
    assertEq(plan(), 'faster-checkout', 'removeTask keeps the plan');
    removeTask(r, 'worker', { workItem: 'gh:9' });
    assertEq(plan(), 'faster-checkout', 'and so does a removal that takes nothing');
    // The other way round: a task is still found beside a plan.
    addTask(r, 'worker', { workItem: 'gh:2', branch: 'feature/b', repo: 'app' });
    assertEq(findOwner(r, 'gh:2').chat, 'worker', 'the tasks on a record with a plan are still found');
  } finally { clean(r); }
}

console.log('# plan CLI: --set-plan and --clear-plan print their result as JSON');
{
  const r = root();
  try {
    writePlan(r, 'faster-checkout');
    reconcile(r, { sessionId: 'sid-cli', name: 'lead' });
    const script = fileURLToPath(new URL('./chat-record.mjs', import.meta.url));
    const run = (...args) => spawnSync(process.execPath, [script, '--root', r, ...args], { encoding: 'utf8' });
    // A stdout that is not JSON shows up as itself in the assertion.
    const json = (res) => { try { return JSON.parse(res.stdout); } catch { return res.stdout; } };

    const set = run('--set-plan', 'faster-checkout', '--chat', 'lead');
    assertEq([set.status, set.stderr], [0, ''], 'a set exits 0 and prints nothing on stderr');
    assertEq(json(set), { record: readRecord(r, 'lead'), action: 'set' }, 'stdout is the JSON of the set');
    assertEq(readRecord(r, 'lead').plan, 'faster-checkout', 'the plan is on the record on disk');

    const again = run('--set-plan', 'faster-checkout', '--chat', 'lead');
    assertEq([again.status, json(again).action, json(again).record.plan], [0, 'unchanged', 'faster-checkout'],
      'setting the same plan again reports action "unchanged"');

    const clear = run('--clear-plan', '--chat', 'lead');
    assertEq([clear.status, clear.stderr], [0, ''], 'a clear exits 0 and prints nothing on stderr');
    assertEq(json(clear), { record: readRecord(r, 'lead'), action: 'cleared', plan: 'faster-checkout' }, 'stdout is the JSON of the clear');
    assertEq('plan' in readRecord(r, 'lead'), false, 'the key is off the record on disk');

    const cleared = run('--clear-plan', '--chat', 'lead');
    assertEq([cleared.status, json(cleared).action, json(cleared).plan], [0, 'unchanged', null],
      'clearing again reports action "unchanged" with plan null');
  } finally { clean(r); }
}

console.log('# plan CLI: a refusal exits 2, says why on stderr, and leaves the records as they were');
{
  const r = root();
  try {
    writePlan(r, 'faster-checkout');
    reconcile(r, { sessionId: 'sid-x', name: 'holder' });
    reconcile(r, { sessionId: 'sid-y', name: 'asker' });
    setPlan(r, 'holder', 'faster-checkout');
    const before = [onDisk(r, 'holder'), onDisk(r, 'asker')];
    const script = fileURLToPath(new URL('./chat-record.mjs', import.meta.url));
    const run = (...args) => spawnSync(process.execPath, [script, '--root', r, ...args], { encoding: 'utf8' });

    const held = run('--set-plan', 'faster-checkout', '--chat', 'asker');
    assertEq([held.status, held.stdout], [2, ''], 'a plan another chat leads: exit 2, nothing on stdout');
    assert(held.stderr.startsWith('chat-record: ') && held.stderr.includes('"holder"') && held.stderr.includes('--clear-plan first'),
      `and stderr names the chat and how it releases the plan: ${held.stderr}`);
    const missing = run('--set-plan', 'gift-notes', '--chat', 'asker');
    assertEq(missing.status, 2, 'a plan with no file exits 2');
    assert(missing.stderr.includes(planPath(r, 'gift-notes')), `and stderr names the path it looked for: ${missing.stderr}`);
    const badTopic = run('--set-plan', 'Not A Topic', '--chat', 'asker');
    assertEq(badTopic.status, 2, 'a topic that is not one exits 2');
    const other = run('--set-plan', 'faster-checkout', '--chat', 'holder');
    assertEq(other.status, 0, 'control: the chat that leads the plan may say so again');

    writePlan(r, 'gift-notes');
    const twice = run('--set-plan', 'gift-notes', '--chat', 'holder');
    assertEq(twice.status, 2, 'a second plan for one chat exits 2');
    assert(twice.stderr.includes('"faster-checkout"'), `and stderr names the plan it leads: ${twice.stderr}`);

    const noChat = run('--set-plan', 'faster-checkout', '--chat', 'ghost');
    assertEq(noChat.status, 2, 'a chat with no record exits 2');
    const noChatClear = run('--clear-plan', '--chat', 'ghost');
    assertEq(noChatClear.status, 2, 'and so does clearing one');
    assert(!existsSync(recordPath(r, 'ghost')), 'with no record made for it');

    assertEq([onDisk(r, 'holder'), onDisk(r, 'asker')], before, 'and both records are as they were');
  } finally { clean(r); }
}

console.log('# plan CLI: a flag given without its value is an error');
{
  const r = root();
  try {
    writePlan(r, 'faster-checkout');
    reconcile(r, { sessionId: 'sid-v', name: 'lead' });
    const script = fileURLToPath(new URL('./chat-record.mjs', import.meta.url));
    const run = (...args) => spawnSync(process.execPath, [script, '--root', r, ...args], { encoding: 'utf8' });
    const before = onDisk(r, 'lead');
    for (const [args, line] of [
      [['--set-plan'], '--set-plan: --set-plan needs a value'],
      [['--set-plan', 'faster-checkout', '--chat'], '--set-plan: --chat needs a value'],
      [['--set-plan', 'faster-checkout'], '--set-plan requires --chat'],
      [['--clear-plan', '--chat'], '--clear-plan: --chat needs a value'],
      [['--clear-plan'], '--clear-plan requires --chat'],
    ]) {
      const res = run(...args);
      assertEq([res.status, res.stdout, res.stderr], [2, '', `chat-record: ${line}\n`], `${args.join(' ')} is refused`);
    }
    assertEq(onDisk(r, 'lead'), before, 'and the record is as it was');

    // What --help prints: the two command lines, beside the others.
    const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
    assertEq([help.status, help.stderr], [0, ''], '--help exits 0');
    assert(/^Usage:\n/.test(help.stdout) && /--set-plan +<topic> --chat <n>/m.test(help.stdout) && /--clear-plan +--chat <n>/m.test(help.stdout),
      `the usage names both modes: ${help.stdout}`);

    const set = parseArgs(['node', 's', '--set-plan', 'faster-checkout', '--chat', 'lead']);
    assertEq([set.mode, set.plan, set.chat], ['set-plan', 'faster-checkout', 'lead'], '--set-plan parses with its topic and chat');
    const clear = parseArgs(['node', 's', '--clear-plan', '--chat', 'lead']);
    assertEq([clear.mode, clear.chat], ['clear-plan', 'lead'], '--clear-plan parses with its chat');
    throwsSaying(() => parseArgs(['node', 's']), '--set-plan <topic>', "the 'is required' message names the plan modes");
  } finally { clean(r); }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
