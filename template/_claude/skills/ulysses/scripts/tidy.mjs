#!/usr/bin/env node
// What finished work left behind, for /maintenance tidy and the session-start
// line (gh:30): worktrees, branches, empty chat records and old notes.
//
// Usage:
//   node tidy.mjs --root <launcher-root>
//   node tidy.mjs --root <launcher-root> --check
//   node tidy.mjs --root <launcher-root> --apply <id> [--apply <id> ...] [--chat <name>]
//
// The first form removes nothing; it only fetches origin. It prints JSON:
//   finished   what can go: { id, ... }. Losing it loses nothing.
//   notes      files in chat folders untouched for {days}: { id, chat, bytes,
//              modified }. A person decides about each.
//   uncertain  { id, reasons }: never removed by this script.
//   skipped    what could not be looked at, and why.
//   days       the age used.
// --check prints the session-start line when there is enough to tidy, and
// nothing otherwise. It asks no forge.
// --apply removes the named items and prints { done, refused }. It scans
// again first and acts only on what is still finished, or still an old note;
// everything else is refused with the reason. Notes a worktree alone holds
// are copied to the chat's folder first (--chat, by default this chat's).
//
// What counts as finished:
//   worktree   under .claude/worktrees/ of the workspace or one of its repos;
//              nothing uncommitted; its commit is on the default branch or a
//              recorded base, or is exactly what a merged PR held; not locked;
//              no open task claims it; unused for {days}. A branch checked out
//              in it goes with it. One a running chat sits in is not listed,
//              and neither are Claude Code's agent worktrees, which
//              maintenance-audit.mjs judges.
//   branch     here or on the forge: a merged PR has its exact commit as the
//              head, and no PR targets it. The default branch, recorded bases,
//              claimed branches and branches with an open PR are not listed.
//   record     a chat record that holds nothing, with no notes, untouched for
//              {days}, of a chat that is not running. A plan the chat leads
//              counts as something held, and keeps its notes off `notes` too.
//
// Git calls a worktree clean whatever its ignored files hold, so those are
// read here: each one the main checkout does not hold too is named in
// `copies`. Dependency folders are skipped, and in build output only .md files
// count.
//
// Settings, in workspace.json: workspace.tidy = { "threshold": 10, "days": 14 }.
import {
  closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  realpathSync, rmSync, rmdirSync, statSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHATS_DIR, drawerPath, readSessionRegistry, recordPath, whoami } from './chat-record.mjs';
import { WORKSPACE_REPO, baseBranchName, forgeConfigForRepo, mergeModeFor, repoDirFor } from './merge-mode.mjs';
import { defaultBranchFor, slugForBranch } from './task-worktree.mjs';
import { wantsHelp, printUsage } from '../lib/usage.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULTS = { threshold: 10, days: 14 };
const STAMP = '.tidy-check.json';
const PR_LIMIT = 1000;
// Never opened: package managers and tools fill these, and refill them.
const DEPENDENCIES = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.next', '.nuxt', '.turbo', '.cache', '.gradle', 'DerivedData', 'Pods', '.DS_Store']);
// Opened for .md files only: a build refills them, but people also write there.
const BUILD_OUTPUT = new Set(['dist', 'build', 'out', 'target', 'coverage']);
// Past this, a worktree's ignored files are a person's to look at.
const MAX_COPIES = 200;
const MAX_COPY_BYTES = 50 * 1024 * 1024;

const lines = (s) => String(s ?? '').split(/\r?\n/).filter(Boolean);
const positive = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;

function readConfig(root) {
  try { return JSON.parse(readFileSync(join(root, 'workspace.json'), 'utf8')); } catch { return null; }
}

export function tidySettings(config) {
  const set = config?.workspace?.tidy ?? {};
  return {
    threshold: positive(set.threshold) ? set.threshold : DEFAULTS.threshold,
    days: positive(set.days) ? set.days : DEFAULTS.days,
  };
}

// Paths as the filesystem spells them, so a symlinked root or a Windows short
// name still compares; Windows also ignores case.
function realPath(p) {
  let real = resolve(p);
  try { real = realpathSync.native(p); } catch { /* gone: compare it as given */ }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}
function isInside(child, parent) {
  const c = realPath(child);
  const p = realPath(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

// The main checkout: in a linked worktree .git is a file.
function isLauncher(root) {
  try { return lstatSync(join(root, '.git')).isDirectory(); } catch { return false; }
}

// Everything the counts and the scan both read, none of it from the network.
function readState(root, deps = {}) {
  const rootDir = resolve(root);
  const config = readConfig(rootDir);
  const { days, threshold } = tidySettings(config);
  const gitFn = deps.gitFn ?? spawnSync;
  const git = (dir, args, opts = {}) => gitFn('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  const registry = deps.registry ?? readSessionRegistry();
  const chat = deps.chat === undefined ? whoami(rootDir) : deps.chat;
  const now = deps.now ?? Date.now();
  const state = {
    rootDir, config, days, threshold, git, gitFn, chat, now,
    old: (ms) => Number.isFinite(ms) && now - ms >= days * DAY_MS,
    cwds: [deps.cwd ?? process.cwd(), ...registry.map((r) => r.cwd).filter((c) => typeof c === 'string' && c)],
    repos: [WORKSPACE_REPO, ...Object.keys(config?.repos ?? {})]
      .map((repo) => ({ repo, dir: repoDirFor(rootDir, repo) }))
      // A plain directory would have git answer for the workspace around it.
      .filter(({ dir }) => existsSync(join(dir, '.git'))),
    records: [],
    unreadable: new Set(),
  };
  const live = new Set([chat, ...registry.flatMap((r) => [r.sessionId, r.name])].filter(Boolean));
  state.chatsDir = join(rootDir, CHATS_DIR);
  let names = [];
  try { names = readdirSync(state.chatsDir); } catch (err) { if (err.code !== 'ENOENT') state.unreadable.add('*'); }
  for (const file of names.filter((n) => n.endsWith('.json'))) {
    const name = file.slice(0, -'.json'.length);
    try {
      const rec = JSON.parse(readFileSync(join(state.chatsDir, file), 'utf8'));
      if (!Array.isArray(rec.tasks ?? [])) throw new Error('tasks is not a list');
      state.records.push({ name, rec, tasks: rec.tasks ?? [], running: live.has(name) || live.has(rec.sessionId) });
    } catch {
      state.unreadable.add(name);
    }
  }
  state.running = (name) => live.has(name) || state.records.some((r) => r.name === name && r.running);
  state.claimant = (repo, branch, folder) => state.records.find((r) => r.tasks.some((t) => t?.branch
    && (!t.repo || t.repo === repo) && (t.branch === branch || (folder && slugForBranch(t.branch) === folder))))?.name ?? null;
  return state;
}

// The worktrees in the slot that Claude Code, the desktop app and /start-work
// share. One made by hand elsewhere is its maker's business.
function slotWorktrees({ git }, dir) {
  const slot = join(dir, '.claude', 'worktrees');
  if (!existsSync(slot)) return [];
  const all = [];
  for (const line of lines(git(dir, ['worktree', 'list', '--porcelain']).stdout)) {
    const [, key, value] = /^(\S+) ?(.*)$/.exec(line) ?? [];
    if (key === 'worktree') all.push({ path: value, name: basename(value), branch: null });
    else if (key === 'HEAD') all.at(-1).head = value;
    else if (key === 'branch') all.at(-1).branch = value.replace(/^refs\/heads\//, '');
    else if (key === 'locked') all.at(-1).locked = value || true;
    else if (key === 'prunable') all.at(-1).prunable = true;
  }
  return all.filter((w) => realPath(dirname(w.path)) === realPath(slot) && !w.branch?.startsWith('worktree-agent-'));
}

// When a worktree was last used: the newest of its folder and the last entry
// of its HEAD log. Read from files, so that session start can ask it of a
// hundred worktrees. The entry's own time counts, not the log's: git gc
// rewrites every log.
function lastUsed(path) {
  let ms = NaN;
  try {
    ms = statSync(path).mtimeMs;
    const gitDir = /^gitdir: (.+)$/m.exec(readFileSync(join(path, '.git'), 'utf8'))[1].trim();
    const time = /> (\d+) [+-]\d{4}(?:\t|$)/.exec(lines(tail(join(resolve(path, gitDir), 'logs', 'HEAD'))).at(-1) ?? '');
    if (time) ms = Math.max(ms, Number(time[1]) * 1000);
  } catch { /* no log: the folder's time stands */ }
  return ms;
}
function tail(file, bytes = 4096) {
  const size = statSync(file).size;
  const buffer = Buffer.alloc(Math.min(size, bytes));
  const fd = openSync(file, 'r');
  try { readSync(fd, buffer, 0, buffer.length, size - buffer.length); } finally { closeSync(fd); }
  return buffer.toString('utf8');
}

// Every file under a folder as { rel, bytes, ms }, rel with forward slashes.
function filesUnder(dir, rel = '') {
  let entries = [];
  try { entries = readdirSync(join(dir, rel), { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((e) => {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) return filesUnder(dir, path);
    if (!e.isFile() || e.name === '.DS_Store') return [];
    const st = statSync(join(dir, path));
    return [{ rel: path, bytes: st.size, ms: st.mtimeMs }];
  });
}

// Only the notes of a chat that is finished: not running, no open task, and
// leading no plan (/lead). A plan is work in hand, so its folder stays.
function oldNotes(state) {
  let names = [];
  try { names = readdirSync(state.chatsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { /* no chats */ }
  return names
    .filter((name) => !state.running(name) && !state.unreadable.has(name)
      && !state.records.some((r) => r.name === name && (r.tasks.length > 0 || r.rec.plan)))
    .flatMap((name) => filesUnder(join(state.chatsDir, name)).filter((f) => state.old(f.ms)).map((f) => ({
      id: `note:${name}/${f.rel}`, chat: name, bytes: f.bytes, modified: new Date(f.ms).toISOString().slice(0, 10),
    })));
}

const holdsNothing = (v) => v === null || v === undefined || v === ''
  || (typeof v === 'object' && Object.values(v).every(holdsNothing));

function emptyRecords(state) {
  return state.records
    .filter(({ name, rec, running }) => {
      const { chat: _name, sessionId: _id, ...content } = rec;
      return !running && holdsNothing(content) && filesUnder(drawerPath(state.rootDir, name)).length === 0
        && state.old(statSync(recordPath(state.rootDir, name)).mtimeMs);
    })
    .map(({ name }) => ({ id: `record:${name}` }));
}

/** How much looks finished, from local facts alone: a hint, not a verdict. */
export function tidyCount(root, deps = {}) {
  const state = readState(root, deps);
  let worktrees = 0;
  let branches = 0;
  for (const { repo, dir } of state.repos) {
    worktrees += slotWorktrees(state, dir).filter((w) => !w.locked && !w.prunable && !state.claimant(repo, w.branch, w.name)
      && state.old(lastUsed(w.path)) && !state.cwds.some((cwd) => isInside(cwd, w.path))).length;
    // Its remote branch was deleted, which is what a merge usually does.
    branches += lines(state.git(dir, ['for-each-ref', '--format=%(upstream:track)', 'refs/heads']).stdout)
      .filter((track) => track === '[gone]').length;
  }
  return { worktrees, branches, records: emptyRecords(state).length, notes: oldNotes(state).length };
}

/**
 * The line session start prints, or null. At the launcher only, from
 * {threshold} items on, and once a day: a chat that cannot leave the stamp for
 * the next one stays silent. `daily: false` neither reads nor writes it.
 */
export function tidyLine(root, { daily = true, ...deps } = {}) {
  if (!isLauncher(root)) return null;
  const stamp = join(resolve(root), dirname(CHATS_DIR), STAMP);
  const today = new Date(deps.now ?? Date.now()).toDateString();
  if (daily) {
    try { if (JSON.parse(readFileSync(stamp, 'utf8')).day === today) return null; } catch { /* not said yet */ }
  }
  const counts = tidyCount(root, deps);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total < tidySettings(readConfig(root)).threshold) return null;
  if (daily) {
    try {
      mkdirSync(dirname(stamp), { recursive: true });
      writeFileSync(stamp, `${JSON.stringify({ day: today })}\n`);
    } catch { return null; }
  }
  const parts = [[counts.worktrees, 'worktree', 's'], [counts.branches, 'branch', 'es'],
    [counts.records, 'empty chat record', 's'], [counts.notes, 'old note', 's']]
    .filter(([n]) => n > 0).map(([n, what, plural]) => `${n} ${what}${n === 1 ? '' : plural}`);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  return `Tidy: ${list} ${total === 1 ? 'looks' : 'look'} finished. /maintenance tidy checks them and asks before removing anything.`;
}

const sameFile = (a, b) => {
  try { return readFileSync(a).equals(readFileSync(b)); } catch { return false; }
};

// A worktree's status, and the ignored files only it holds. A symlink is no
// content of its own: removing the worktree leaves what it points at.
function contentOf(state, path, mainDir) {
  const res = state.git(path, ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=normal', '--ignored=traditional']);
  if (res.status !== 0) return { problem: 'git cannot read its status' };
  const entries = String(res.stdout).split('\0').filter(Boolean);
  if (entries.some((e) => !e.startsWith('!! '))) return { problem: 'it has uncommitted or untracked files' };
  const copies = [];
  let bytes = 0;
  let problem = null;
  const visit = (rel, inOutput) => {
    const name = basename(rel);
    if (problem || DEPENDENCIES.has(name)) return;
    const full = join(path, rel);
    const st = lstatSync(full);
    if (st.isDirectory()) {
      if (existsSync(join(full, '.git'))) problem = `${rel} is another git repository`;
      else for (const child of readdirSync(full)) visit(`${rel}/${child}`, inOutput || BUILD_OUTPUT.has(name));
    } else if (st.isFile() && !(inOutput && !/\.md$/i.test(name)) && !sameFile(full, join(mainDir, rel))) {
      copies.push(rel);
      bytes += st.size;
      if (copies.length > MAX_COPIES || bytes > MAX_COPY_BYTES) problem = 'it holds too many ignored files to copy';
    }
  };
  try {
    for (const e of entries) visit(e.slice(3).replace(/\/$/, ''), false);
  } catch (err) {
    problem = `its ignored files cannot be read (${err.code ?? err.message})`;
  }
  return { copies: copies.sort(), problem };
}

// The forge's view of one repo, or why there is none.
async function forgeView(state, repo, dir, deps) {
  if (state.config?.workspace?.forge === false) return { why: 'workspace.forge is false, so its pull requests were not read' };
  const mode = mergeModeFor(state.rootDir, repo, { gitFn: state.gitFn });
  if (mode === 'local') return {};
  if (mode === null) return { why: 'its origin is no forge, so there are no pull requests to read' };
  try {
    const fetched = state.git(dir, ['fetch', '--quiet', '--prune', 'origin'], { timeout: 60000 });
    if (fetched.error || fetched.status !== 0) throw new Error(`git fetch failed: ${fetched.error?.message ?? String(fetched.stderr).trim()}`);
    const config = forgeConfigForRepo(state.rootDir, repo, state.config, { gitFn: state.gitFn });
    const forge = await deps.forgeFactory(config, dir);
    return { config, forge, prs: await forge.prList({ state: 'all', limit: PR_LIMIT }) };
  } catch (err) {
    return { why: `the forge could not be read (${err.message})` };
  }
}

async function scanRepo(state, { repo, dir }, deps, out) {
  const { git } = state;
  const view = await forgeView(state, repo, dir, deps);
  if (view.why) out.skipped.push(`${repo}: branches skipped, ${view.why}`);
  const main = defaultBranchFor(state.rootDir, repo, state.gitFn);
  const kept = new Set([main, ...state.records.flatMap((r) => r.tasks)
    .filter((t) => t?.base && (!t.repo || t.repo === repo)).map((t) => baseBranchName(t.base))]);
  const mergedAs = (sha) => view.prs?.find((p) => p.state === 'MERGED' && p.headSha === sha);
  // Whether PRs merge into a branch. A list that was cut off cannot say no.
  const targeted = async (branch) => view.prs.some((p) => p.baseRefName === branch)
    || (view.prs.truncated === true && (await view.forge.prList({ state: 'all', base: branch, limit: 1 })).length > 0);

  const checkedOut = new Set();
  for (const w of slotWorktrees(state, dir)) {
    if (state.cwds.some((cwd) => isInside(cwd, w.path))) continue;
    const id = `worktree:${repo}:${w.name}`;
    if (w.prunable) {
      out.uncertain.push({ id, reasons: ['its folder is gone; git worktree prune clears the entry'] });
      continue;
    }
    const reasons = [];
    const claimant = state.claimant(repo, w.branch, w.name);
    const used = lastUsed(w.path);
    if (claimant) reasons.push(`an open task of the chat "${claimant}"`);
    if (state.unreadable.size > 0) reasons.push('a chat record could not be read, so a task may claim it');
    if (w.locked) reasons.push('it is locked');
    if (!state.old(used)) reasons.push(`used in the last ${state.days} days`);
    const { copies = [], problem } = contentOf(state, w.path, dir);
    if (problem) reasons.push(problem);
    const landed = [...kept].some((b) => [`refs/remotes/origin/${b}`, `refs/heads/${b}`]
      .some((ref) => git(dir, ['merge-base', '--is-ancestor', w.head, ref]).status === 0));
    const pr = mergedAs(w.head);
    if (!landed && !pr) reasons.push(`it has commits that are not on ${main}, and no merged pull request ends at them`);
    if (reasons.length > 0) {
      out.uncertain.push({ id, reasons });
      continue;
    }
    const branch = w.branch && !kept.has(w.branch) && (!view.prs || !(await targeted(w.branch))) ? w.branch : null;
    out.finished.push({
      id, path: w.path, head: w.head, branch, copies, lastUsed: new Date(used).toISOString().slice(0, 10), ...(pr ? { pr: pr.id } : {}),
    });
  }
  for (const line of lines(git(dir, ['worktree', 'list', '--porcelain']).stdout)) {
    if (line.startsWith('branch refs/heads/')) checkedOut.add(line.slice('branch refs/heads/'.length));
  }

  if (!view.prs) return;
  const refs = lines(git(dir, ['for-each-ref', '--format=%(refname) %(objectname) %(committerdate:unix)', 'refs/heads', 'refs/remotes/origin']).stdout);
  for (const line of refs) {
    const [ref, sha, time] = line.split(' ');
    const remote = ref.startsWith('refs/remotes/origin/');
    const branch = ref.replace(remote ? 'refs/remotes/origin/' : 'refs/heads/', '');
    if (branch === 'HEAD' || kept.has(branch) || branch.startsWith('worktree-agent-') || state.claimant(repo, branch)) continue;
    if (!remote && checkedOut.has(branch)) continue;
    const own = view.prs.filter((p) => p.headRefName === branch);
    if (own.some((p) => p.state === 'OPEN')) continue;
    const id = `${remote ? 'remote' : 'branch'}:${repo}:${branch}`;
    const pr = mergedAs(sha);
    const reasons = [];
    if (!pr) {
      if (!state.old(Number(time) * 1000)) continue; // still being worked on
      const other = own.find((p) => p.state === 'MERGED');
      reasons.push(other ? `${other.id} merged with another commit at its tip` : 'no merged pull request ends at its commit');
    }
    if (await targeted(branch)) reasons.push('pull requests target it');
    if (state.unreadable.size > 0) reasons.push('a chat record could not be read, so a task may claim it');
    if (reasons.length > 0) out.uncertain.push({ id, reasons });
    else out.finished.push({ id, branch, head: sha, pr: pr.id, ...(remote ? { forge: view.config } : {}) });
  }
}

async function realDeps(deps) {
  if (deps.forgeFactory && deps.pushEnv) return deps;
  // Loaded when a forge is needed, so that session start never pays for it.
  const { createForge } = await import('./forges/interface.mjs');
  const { pushEnvFor } = await import('./task-pr.mjs');
  return { forgeFactory: (config, cwd) => createForge(config, { cwd }), pushEnv: (config, cwd) => pushEnvFor(config, cwd), ...deps };
}

export async function scan(root, given = {}) {
  const deps = await realDeps(given);
  const state = readState(root, deps);
  if (!state.config) throw new Error(`cannot read ${join(state.rootDir, 'workspace.json')} — is --root the launcher?`);
  if (!isLauncher(state.rootDir)) throw new Error(`${state.rootDir} is a worktree, or no git checkout: pass the launcher as --root`);
  const out = { days: state.days, finished: [], notes: oldNotes(state), uncertain: [], skipped: [] };
  for (const entry of state.repos) await scanRepo(state, entry, deps, out);
  out.finished.push(...emptyRecords(state));
  return out;
}

export async function apply(root, wanted, given = {}) {
  const deps = await realDeps(given);
  const state = readState(root, deps);
  const listed = await scan(root, deps);
  const out = { done: [], refused: [] };
  for (const id of new Set(wanted)) {
    const item = [...listed.finished, ...listed.notes].find((i) => i.id === id);
    try {
      if (!item) {
        const why = listed.uncertain.find((i) => i.id === id)?.reasons.join('; ');
        throw new Error(why ?? 'not on the list any more');
      }
      out.done.push({ id, ...remove(state, item, deps) });
    } catch (err) {
      out.refused.push({ id, reason: err.message });
    }
  }
  return out;
}

function remove(state, item, deps) {
  const [, kind, rest] = /^(\w+):([\s\S]+)$/.exec(item.id);
  if (kind === 'record') return void rmSync(recordPath(state.rootDir, rest));
  if (kind === 'note') return removeNote(state, rest);
  const dir = repoDirFor(state.rootDir, rest.slice(0, rest.indexOf(':')));
  const must = (args, opts) => {
    const res = state.git(dir, args, opts);
    if (res.error || res.status !== 0) throw new Error(`git ${args[0]} failed: ${res.error?.message ?? String(res.stderr).trim()}`);
    return String(res.stdout);
  };
  // Deletes the branch only while it still points at the commit judged.
  const deleteBranch = () => {
    must(['update-ref', '-d', `refs/heads/${item.branch}`, item.head]);
    state.git(dir, ['config', '--remove-section', `branch.${item.branch}`]);
  };
  if (kind === 'branch') return deleteBranch();
  if (kind === 'remote') {
    const ref = `refs/heads/${item.branch}`;
    const tip = must(['ls-remote', 'origin', ref], { timeout: 60000 }).split(/\s/)[0];
    if (tip !== item.head) throw new Error(tip ? 'it moved since the list was made' : 'it is already gone');
    return void must(['push', '--quiet', 'origin', '--delete', ref], { timeout: 60000, env: deps.pushEnv(item.forge, dir) });
  }
  const copiedTo = item.copies.length > 0 ? saveCopies(state, item) : null;
  must(['worktree', 'remove', item.path]);
  if (item.branch) deleteBranch();
  return { ...(copiedTo ? { copiedTo } : {}), ...(item.branch ? { branch: item.branch } : {}) };
}

// Copies are read back before the worktree may go.
function saveCopies(state, item) {
  if (!state.chat) throw new Error('it holds notes to copy first, and there is no chat to copy them to: pass --chat');
  const base = join(drawerPath(state.rootDir, state.chat), `from-${basename(item.path)}`);
  let target = base;
  for (let n = 2; existsSync(target); n += 1) target = `${base}-${n}`;
  for (const rel of item.copies) {
    mkdirSync(dirname(join(target, rel)), { recursive: true });
    copyFileSync(join(item.path, rel), join(target, rel));
    if (!sameFile(join(item.path, rel), join(target, rel))) throw new Error(`${rel} could not be copied`);
  }
  return target;
}

function removeNote(state, rel) {
  rmSync(join(state.chatsDir, rel));
  // The folders it leaves empty go too, up to the chat's own.
  for (let dir = dirname(rel); dir !== '.'; dir = dirname(dir)) {
    try { rmdirSync(join(state.chatsDir, dir)); } catch { break; }
  }
}

function parseArgs(argv) {
  const args = { root: null, check: false, apply: [], chat: undefined };
  const rest = argv.slice(2);
  while (rest.length > 0) {
    const flag = rest.shift();
    if (flag === '--check') { args.check = true; continue; }
    if (!['--root', '--apply', '--chat'].includes(flag)) throw new Error(`unknown argument: ${flag}`);
    const value = rest.shift();
    if (!value) throw new Error(`${flag} needs a value`);
    if (flag === '--apply') args.apply.push(value);
    else args[flag.slice(2)] = value;
  }
  if (!args.root) throw new Error('--root is required');
  return args;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.check) {
    const line = tidyLine(args.root, { daily: false });
    if (line) console.log(line);
    return;
  }
  const deps = args.chat ? { chat: args.chat } : {};
  const result = args.apply.length > 0 ? await apply(args.root, args.apply, deps) : await scan(args.root, deps);
  console.log(JSON.stringify(result, null, 2));
  if (result.refused?.length > 0) process.exitCode = 1;
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try { return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]); } catch { return false; }
}

if (isMainModule(import.meta.url)) {
  try {
    if (wantsHelp(process.argv)) printUsage(import.meta.url);
    else await main();
  } catch (err) {
    console.error(`tidy: ${err.message}`);
    process.exitCode = 2;
  }
}
