#!/usr/bin/env node
// The chat record: one file per long-lived chat, holding what that chat owns.
//
// The framework assumed one task spanning many chats and built a folder and a
// tracker file around it. Practice is one chat spanning many tasks (gh:132).
// The durable per-chat state is small — a declared scope, the concerns it
// subscribes to, the tasks currently open under it, and the plan the chat
// leads — and it is machine-local, because chats are.
//
// Keyed on sessionId, filed under the chat name. Claude Code lets a session be
// renamed at any time, so a record keyed only by name is orphaned by a rename
// and a record keyed only by id is unreadable. The session registry carries
// both, so the record carries both: the filename stays legible, and
// reconcile() renames it when the chat's name changes.
//
// Lives in workspace-scratchpad/ because it is machine-local and regenerable —
// losing it costs a re-declaration of scope and of the plan a chat leads, not
// the work.
//
// Usage:
//   node chat-record.mjs --root <dir> --list
//   node chat-record.mjs --root <dir> --read  <chat-name>
//   node chat-record.mjs --root <dir> --reconcile --session-id <id> --name <n>
//   node chat-record.mjs --root <dir> --whoami
//   node chat-record.mjs --root <dir> --owner <work-item>
//   node chat-record.mjs --root <dir> --add-task    --chat <n> --branch <b> [--repo <r>] [--work-item <id>] [--base <b>]
//   node chat-record.mjs --root <dir> --remove-task --chat <n> (--work-item <id> [--branch <b>] | --branch <b>) [--repo <r>]
//   node chat-record.mjs --root <dir> --set-plan    <topic> --chat <n>
//   node chat-record.mjs --root <dir> --clear-plan  --chat <n>
//
// --base names the branch the task merges into in that repo, when it is not
// the repo's default (gh:313): an integration branch. /complete-work rebases
// onto it and opens the PR against it.
//
// --add-task / --remove-task report `action`: "added" | "updated" (the same
// task given another base) | "unchanged" for --add-task, "removed" |
// "unchanged" for --remove-task, which also reports `removed`, the count of
// entries it took off, and `removedTasks`, those entries as recorded. A work
// item alone takes every branch of the item; a branch alone takes every
// entry on it, whatever their work items; given together, each narrows the
// match. A removal that takes nothing still exits 0 — teardown is re-run
// after a partial failure — and says so in one line on stderr, naming the
// selectors given. --whoami prints this chat's record name by matching
// $CLAUDE_CODE_SESSION_ID against the records' sessionId, nothing and exit
// 1 when there is no match: the `Chat record:` hook line can be missing
// after context compaction, and this is the recovery path. --owner prints
// the chat a work item's open task belongs to as `{ chat, branches }` — one
// `{ branch, repos }` per branch the item is open on, with a `bases` map
// from repo to base when any entry has one — and nothing with exit 1 when no
// record lists it: /start-work uses it to offer adopting a task another chat
// started (gh:188).
//
// --set-plan / --clear-plan record which plan a chat leads (/lead), as `plan`
// on the record: the topic of workspace-scratchpad/plans/{topic}.md. A chat
// leads one plan, and a plan has one chat. --set-plan reports `action`: "set" |
// "unchanged" when the chat already leads it. It refuses, and writes nothing,
// when another chat leads the plan — it has to be released there with
// --clear-plan first, which is the operator's decision — or when this chat
// leads another. --clear-plan reports "cleared", with the topic it took off
// as `plan`, or "unchanged" with `plan: null`.

import {
  readFileSync, writeFileSync, existsSync, mkdirSync,
  readdirSync, renameSync, rmSync, realpathSync, statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { baseBranchName } from './merge-mode.mjs';
import { wantsHelp, printUsage } from '../lib/usage.mjs';

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch { return false; }
}

const CHATS_DIR = join('workspace-scratchpad', 'chats');
const PLANS_DIR = join('workspace-scratchpad', 'plans');

function chatsDir(root) {
  return join(resolve(root), CHATS_DIR);
}

function recordPath(root, chatName) {
  return join(chatsDir(root), `${chatName}.json`);
}

// The chat drawer: in-progress designs, braindumps and research that should not
// reach other chats until promoted. This is why local-only-* piles up at
// workspace roots today — capture skills invoked from the launcher have nowhere
// chat-scoped to write.
function drawerPath(root, chatName) {
  return join(chatsDir(root), chatName);
}

function emptyRecord(chatName, sessionId) {
  return {
    chat: chatName,
    sessionId,
    scope: { epic: null, labels: [], paths: [] },
    concerns: [],
    tasks: [],
  };
}

function readRecord(root, chatName) {
  const p = recordPath(root, chatName);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf-8'));
  } catch {
    // A corrupt record is machine-local and regenerable. Refusing to start a
    // session over it would be worse than losing a scope declaration.
    return null;
  }
}

function writeRecord(root, record) {
  if (!record || !record.chat) throw new Error('writeRecord: record.chat is required');
  const dir = chatsDir(root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(recordPath(root, record.chat), `${JSON.stringify(record, null, 2)}\n`);
  return recordPath(root, record.chat);
}

function listRecords(root) {
  const dir = chatsDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .map((n) => readRecord(root, n.slice(0, -5)))
    .filter(Boolean);
}

/**
 * Bring the records on disk into line with the live session.
 *
 * - A record whose `sessionId` matches but whose filename does not is renamed:
 *   the chat was renamed, and the state follows it.
 * - `cleared` says the chat was just cleared: Claude Code gave it a new
 *   session id and left its name, so the record filed under that name is this
 *   chat's own and goes on under the new id, instead of an empty one
 *   replacing it.
 * - A record with no matching live session is stale. When `liveSessionIds` is
 *   supplied it is pruned; when it is not, pruning is skipped entirely rather
 *   than guessed at — deleting state on incomplete information is worse than
 *   leaving it.
 */
function reconcile(root, { sessionId, name, liveSessionIds = null, cleared = false } = {}) {
  if (!sessionId || !name) throw new Error('reconcile: sessionId and name are required');
  const result = { renamed: null, created: false, pruned: [] };

  const existing = listRecords(root);
  const mine = existing.find((r) => r.sessionId === sessionId);

  if (mine && mine.chat !== name) {
    const oldName = mine.chat;
    const from = recordPath(root, oldName);
    const to = recordPath(root, name);

    mine.chat = name;
    writeRecord(root, mine);
    if (existsSync(from) && from !== to) rmSync(from);

    // The drawer travels with the record. A rename that leaves captures behind
    // under the old name strands them somewhere nothing looks.
    const drawerFrom = drawerPath(root, oldName);
    const drawerTo = drawerPath(root, name);
    if (existsSync(drawerFrom) && !existsSync(drawerTo)) renameSync(drawerFrom, drawerTo);

    result.renamed = { from: oldName, to: name };
  } else if (!mine) {
    const former = cleared ? readRecord(root, name) : null;
    writeRecord(root, former ? { ...former, chat: name, sessionId } : emptyRecord(name, sessionId));
    result.created = !former;
  }

  if (Array.isArray(liveSessionIds)) {
    for (const r of listRecords(root)) {
      if (r.sessionId === sessionId) continue;
      if (!liveSessionIds.includes(r.sessionId)) {
        rmSync(recordPath(root, r.chat), { force: true });
        result.pruned.push(r.chat);
      }
    }
  }
  return result;
}


// Claude Code's session registry: one file per running process, carrying both
// the stable sessionId and the current, renameable name.
//
// Note what this is NOT: a list of chats that exist. It holds only processes
// running right now, so a chat the operator closed looks exactly like one that
// never existed. That is why reconcile() will not prune from it unless a caller
// explicitly says to.
function readSessionRegistry(homeDir = homedir()) {
  const dir = join(homeDir, '.claude', 'sessions');
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const rec = JSON.parse(readFileSync(join(dir, name), 'utf-8'));
      if (rec && rec.sessionId) out.push(rec);
    } catch { /* a half-written registry file is not our problem to fix */ }
  }
  return out;
}

/**
 * Decide the name a chat's record should live under. The registry's name
 * wins when it has one; otherwise an existing record for the same
 * sessionId keeps its own name — a chat the registry has not named yet
 * must not have its named record relabeled with the raw UUID. A genuinely
 * new, unnamed chat falls back to the id so a record still exists.
 */
function resolveChatName(root, { sessionId, registryName = null } = {}) {
  if (registryName) return registryName;
  const existing = listRecords(root).find((r) => r.sessionId === sessionId);
  return existing ? existing.chat : sessionId;
}


// A task is a branch plus the repo it lands in, plus the tracker issue when
// the workspace has one. It is created on demand and disappears when it
// merges — nothing about it is durable except the issue and the commits, so
// the record holds only the pointer, never a copy of the issue.
//
// Identity is workItem + repo + branch (gh:206). The same issue can
// legitimately be open against two repos in a multi-repo task, and equally
// on two branches of the same repo — a second attempt, a scoped alternative
// — each with its own worktree and its own PR, so a different branch is
// added alongside rather than replacing what was there, and re-recording
// the same triple is a no-op. /start-work is not always run exactly once. A
// task recorded without a tracker (gh:173) carries `workItem: null` and is
// keyed by branch + repo instead — the branch is the only identity it has —
// so add always takes the branch: it is the one dimension every entry has.
//
// The base is an attribute of the entry, not part of its identity (gh:313):
// recording a task again with another base moves it there, and recording it
// without one leaves the base it has. An entry with no base merges into the
// repo's default branch and carries no `base` key.
function addTask(root, chatName, { workItem = null, branch, repo = null, base = null } = {}) {
  if (!branch) throw new Error('addTask: branch is required');
  const rec = readRecord(root, chatName);
  if (!rec) throw new Error(`addTask: no chat record for "${chatName}"`);
  const i = rec.tasks.findIndex(
    (t) => (t.workItem ?? null) === workItem && (t.repo ?? null) === repo && t.branch === branch,
  );
  const baseBranch = base ? baseBranchName(base) : null;
  let action = 'unchanged';
  if (i < 0) {
    rec.tasks.push({ workItem, branch, repo, ...(baseBranch ? { base: baseBranch } : {}) });
    action = 'added';
  } else if (baseBranch && rec.tasks[i].base !== baseBranch) {
    rec.tasks[i].base = baseBranch;
    action = 'updated';
  }
  writeRecord(root, rec);
  return { record: rec, action };
}

// Removal selects by the same identity, one dimension at a time. Without a
// work item the branch is the selector — the one dimension every entry has —
// and it takes every entry on it, whatever their work items (an id or null),
// narrowed to one repo when one is given. With a work item only that item's
// entries match, and a given branch or repo narrows within them.
// `--work-item` with neither takes every branch of the item across repos.
// The entries taken off come back in `removedTasks`, in record order and as
// recorded; it is empty when nothing matched.
function removeTask(root, chatName, { workItem = null, branch = null, repo = null } = {}) {
  if (workItem === null && !branch) throw new Error('removeTask: workItem or branch is required');
  const rec = readRecord(root, chatName);
  if (!rec) throw new Error(`removeTask: no chat record for "${chatName}"`);
  const selected = (t) => (workItem === null || (t.workItem ?? null) === workItem)
    && (branch === null || t.branch === branch)
    && (repo === null || (t.repo ?? null) === repo);
  const removedTasks = [];
  const kept = [];
  for (const t of rec.tasks) (selected(t) ? removedTasks : kept).push(t);
  rec.tasks = kept;
  writeRecord(root, rec);
  const removed = removedTasks.length;
  return { record: rec, action: removed > 0 ? 'removed' : 'unchanged', removed, removedTasks };
}

// The record name for the chat running now. The SessionStart hook injects
// a `Chat record:` line, but compaction can drop it; the sessionId the
// hook keyed on is stable, so matching it against the records recovers the
// name without guessing. Null when the env var is unset or nothing matches.
function whoami(root, { env = process.env } = {}) {
  const sid = env.CLAUDE_CODE_SESSION_ID;
  if (!sid) return null;
  const mine = listRecords(root).find((r) => r.sessionId === sid);
  return mine ? mine.chat : null;
}

// The chat a work item's open task belongs to (gh:188). /start-work on an
// issue that already has a task needs the owner before it can ask the
// operator whether to adopt the task or leave it — and the record name
// returned here is the session-registry name SendMessage reaches a chat
// by, so it doubles as the address for "ask the owner". Records are scanned
// most-recently-modified first, so a stray duplicate answers with the chat
// that touched its record last. Null when no record lists the work item.
//
// One issue may be open on several branches (gh:206), so the answer carries
// one `{ branch, repos }` per branch — a multi-repo task is several entries
// sharing a branch — rather than one flattened branch that would hide the
// rest behind whichever entry happened to come first. A branch with a repo
// that merges somewhere other than its default also carries `bases`, repo →
// base, so a chat adopting the task records the same base.
function findOwner(root, workItem) {
  if (!workItem) return null;
  const dir = chatsDir(root);
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return null; // no records at all
  }
  names.sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs);
  for (const name of names) {
    const rec = readRecord(root, name.slice(0, -5));
    const hits = rec && Array.isArray(rec.tasks)
      ? rec.tasks.filter((t) => (t.workItem ?? null) === workItem)
      : [];
    if (hits.length === 0) continue;
    const branches = [];
    for (const t of hits) {
      let b = branches.find((x) => x.branch === t.branch);
      if (!b) { b = { branch: t.branch, repos: [] }; branches.push(b); }
      if (!b.repos.includes(t.repo)) b.repos.push(t.repo);
      if (t.base) b.bases = { ...b.bases, [t.repo]: t.base };
    }
    return { chat: rec.chat, branches };
  }
  return null;
}

// Scope is what a chat declares it owns. The Aug 26 coordination burst had
// sessions declaring this by hand in chat messages; recording it makes it
// answerable without asking.
function setScope(root, chatName, { epic = null, labels = [], paths = [] } = {}) {
  const rec = readRecord(root, chatName);
  if (!rec) throw new Error(`setScope: no chat record for "${chatName}"`);
  rec.scope = { epic, labels, paths };
  writeRecord(root, rec);
  return rec;
}

// A chat that leads a plan (/lead) records its topic as `plan`. The plan is a
// file of its own, outside the drawer: a drawer moves when its chat is
// renamed, and a plan can pass to another chat. A chat leads one plan and a
// plan has one chat, so taking one that is led is refused and writes nothing.
// Whether it changes hands is the operator's decision, not a script's.
//
// A topic is lower case letters and digits, separated by "." or "-": no path
// separator, "..", space, quote, newline or upper case reaches a file name.
function planPath(root, topic) {
  return join(resolve(root), PLANS_DIR, `${topic}.md`);
}

function isPlanTopic(value) {
  return typeof value === 'string' && /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(value);
}

function setPlan(root, chatName, topic) {
  if (!isPlanTopic(topic)) throw new Error(`setPlan: "${String(topic)}" is not a plan topic`);
  const rec = readRecord(root, chatName);
  if (!rec) throw new Error(`setPlan: no chat record for "${chatName}"`);
  const path = planPath(root, topic);
  if (!existsSync(path)) throw new Error(`setPlan: no plan at ${path}`);
  const holder = listRecords(root).find((r) => r.chat !== rec.chat && r.plan === topic);
  if (holder) {
    throw new Error(`setPlan: the plan "${topic}" is led by the chat "${holder.chat}". `
      + 'It has to be released there with --clear-plan first; that is the operator\'s decision');
  }
  const current = rec.plan || null;
  if (current === topic) return { record: rec, action: 'unchanged' };
  if (current) {
    throw new Error(`setPlan: the chat "${chatName}" already leads the plan "${current}". Release it with --clear-plan first`);
  }
  rec.plan = topic;
  writeRecord(root, rec);
  return { record: rec, action: 'set' };
}

function clearPlan(root, chatName) {
  const rec = readRecord(root, chatName);
  if (!rec) throw new Error(`clearPlan: no chat record for "${chatName}"`);
  const plan = rec.plan || null;
  if (plan === null) return { record: rec, action: 'unchanged', plan };
  delete rec.plan;
  writeRecord(root, rec);
  return { record: rec, action: 'cleared', plan };
}

function parseArgs(argv) {
  const args = {
    root: '.', mode: null, chat: null, sessionId: null, name: null, workItem: null, branch: null, repo: null, base: null,
    plan: null,
  };
  const rest = argv.slice(2);
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--root') { args.root = rest[++i]; continue; }
    if (a === '--list') { args.mode = 'list'; continue; }
    if (a === '--read') { args.mode = 'read'; args.chat = rest[++i]; continue; }
    if (a === '--reconcile') { args.mode = 'reconcile'; continue; }
    if (a === '--whoami') { args.mode = 'whoami'; continue; }
    if (a === '--owner') { args.mode = 'owner'; args.workItem = rest[++i]; continue; }
    if (a === '--add-task') { args.mode = 'add-task'; continue; }
    if (a === '--remove-task') { args.mode = 'remove-task'; continue; }
    if (a === '--set-plan') { args.mode = 'set-plan'; args.plan = rest[++i]; continue; }
    if (a === '--clear-plan') { args.mode = 'clear-plan'; continue; }
    if (a === '--chat') { args.chat = rest[++i]; continue; }
    if (a === '--work-item') { args.workItem = rest[++i]; continue; }
    if (a === '--branch') { args.branch = rest[++i]; continue; }
    if (a === '--repo') { args.repo = rest[++i]; continue; }
    if (a === '--base') { args.base = rest[++i]; continue; }
    if (a === '--session-id') { args.sessionId = rest[++i]; continue; }
    if (a === '--name') { args.name = rest[++i]; continue; }
    throw new Error(`unknown argument: ${a}`);
  }
  if (!args.mode) {
    throw new Error('one of --list, --read <chat>, --reconcile, --whoami, --owner <work-item>, '
      + '--add-task, --remove-task, --set-plan <topic>, --clear-plan is required');
  }
  if (args.mode === 'owner' && !args.workItem) {
    throw new Error('--owner requires a work item');
  }
  if (args.mode === 'reconcile' && (!args.sessionId || !args.name)) {
    throw new Error('--reconcile requires --session-id and --name');
  }
  if (args.mode === 'add-task' && (!args.chat || !args.branch)) {
    throw new Error('--add-task requires --chat and --branch (--work-item is optional — omitted without a tracker)');
  }
  if (args.base && args.mode !== 'add-task') throw new Error('--base is only valid with --add-task');
  if (args.mode === 'remove-task') {
    // A selector flag given with no value leaves its field undefined, which
    // is not the null of "not given". Read as absent it would widen the
    // removal — any work item, any branch, any repo — so it is refused by
    // name. An empty string is a value.
    for (const [flag, field] of [['--work-item', 'workItem'], ['--branch', 'branch'], ['--repo', 'repo']]) {
      if (args[field] === undefined) throw new Error(`--remove-task: ${flag} needs a value`);
    }
  }
  if (args.mode === 'remove-task' && (!args.chat || (!args.workItem && !args.branch))) {
    throw new Error('--remove-task requires --chat and --work-item or --branch');
  }
  // --set-plan with no topic, or either of the two with no --chat, is refused
  // the same way: by the name of the flag.
  if (args.mode === 'set-plan') {
    if (args.plan === undefined) throw new Error('--set-plan: --set-plan needs a value');
    if (args.chat === undefined) throw new Error('--set-plan: --chat needs a value');
    if (!args.chat) throw new Error('--set-plan requires --chat');
  }
  if (args.mode === 'clear-plan') {
    if (args.chat === undefined) throw new Error('--clear-plan: --chat needs a value');
    if (!args.chat) throw new Error('--clear-plan requires --chat');
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv);
  if (args.mode === 'whoami') {
    // A bare name, not JSON: the caller wants something to put on a command
    // line. No match prints nothing and exits 1 — the caller decides what
    // an unidentified chat means.
    const name = whoami(args.root);
    if (name === null) process.exit(1);
    process.stdout.write(`${name}\n`);
    return;
  }
  if (args.mode === 'owner') {
    // Same exit-1 contract as --whoami: no owning chat prints nothing, and
    // the caller (a /start-work adoption check) treats that as "no task
    // exists for this issue yet".
    const owner = findOwner(args.root, args.workItem);
    if (owner === null) process.exit(1);
    process.stdout.write(`${JSON.stringify(owner, null, 2)}\n`);
    return;
  }
  let out;
  if (args.mode === 'list') out = listRecords(args.root);
  else if (args.mode === 'read') out = readRecord(args.root, args.chat);
  else if (args.mode === 'add-task') {
    out = addTask(args.root, args.chat, { workItem: args.workItem ?? null, branch: args.branch, repo: args.repo, base: args.base });
  } else if (args.mode === 'remove-task') {
    out = removeTask(args.root, args.chat, { workItem: args.workItem ?? null, branch: args.branch, repo: args.repo });
    if (out.removed === 0) {
      // Exit 0 all the same: teardown is re-run after a partial failure, and
      // an entry that is already gone must not turn the re-run into a
      // failure. So the line is what tells a first run that nothing matched
      // — wrong selectors, or a task that was never recorded. It names the
      // selectors given, in a fixed order, each value in double quotes so
      // that a blank one shows.
      const given = [
        ['--work-item', args.workItem ?? null], ['--branch', args.branch ?? null], ['--repo', args.repo ?? null],
      ].filter(([, v]) => v !== null).map(([flag, v]) => `${flag} ${JSON.stringify(v)}`).join(' ');
      process.stderr.write(`chat-record: nothing removed: no task of chat "${args.chat}" matches ${given}\n`);
    }
  } else if (args.mode === 'set-plan') out = setPlan(args.root, args.chat, args.plan);
  else if (args.mode === 'clear-plan') out = clearPlan(args.root, args.chat);
  else out = reconcile(args.root, { sessionId: args.sessionId, name: args.name });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

if (isMainModule(import.meta.url)) {
  try {
    if (wantsHelp(process.argv)) printUsage(import.meta.url);
    else main();
  } catch (err) {
    process.stderr.write(`chat-record: ${err.message}\n`);
    process.exit(2);
  }
}

export {
  recordPath, drawerPath, emptyRecord, readRecord, writeRecord,
  listRecords, reconcile, parseArgs, readSessionRegistry, resolveChatName,
  addTask, removeTask, setScope, whoami, findOwner, CHATS_DIR,
  PLANS_DIR, planPath, isPlanTopic, setPlan, clearPlan,
};
