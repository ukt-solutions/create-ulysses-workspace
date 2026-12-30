#!/usr/bin/env node
// Tests for tidy.mjs (gh:30): what counts as finished, what stays uncertain,
// and that nothing is removed before the notes only it holds are copied.
// Run: node template/_claude/skills/ulysses/scripts/tidy.test.mjs
//
// Every case runs real git in a temp workspace: a launcher repo, a bare
// repository standing in for the forge, and a clone of it at repos/app. Only
// three things are stand-ins: the forge's PR list, the registry of running
// chats, and the clock — "now" is a month ahead, so what a case creates is
// old unless the case asks for the real time.
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scan, apply, tidyCount, tidyLine, tidySettings } from './tidy.mjs';

let failed = 0;
let passed = 0;
function check(label, ok, extra) {
  if (ok) passed += 1;
  else { failed += 1; console.error(`  FAIL: ${label}${extra === undefined ? '' : `\n    ${JSON.stringify(extra)}`}`); }
}

const DAY = 24 * 60 * 60 * 1000;
const LATER = Date.now() + 30 * DAY;
const ORIGIN_URL = 'https://github.com/acme/app.git';

function git(cwd, ...args) {
  const res = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
  return String(res.stdout).trim();
}
function write(root, rel, content = 'x\n') {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}
function commit(cwd, rel, message = rel) {
  write(cwd, rel, `${message}\n`);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

const made = [];
function workspace({ config = {}, repo = {} } = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'tidy-')));
  made.push(base);
  const root = join(base, 'ws');
  const bare = join(base, 'origin.git');
  const app = join(root, 'repos', 'app');
  mkdirSync(root);
  git(base, 'init', '-q', '-b', 'main', 'ws');
  write(root, 'workspace.json', JSON.stringify({ workspace: { name: 't', ...config }, repos: { app: { branch: 'main', ...repo } } }));
  write(root, '.gitignore', 'repos\nworkspace-scratchpad/\n.claude/worktrees/\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  git(base, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(base, 'clone', '-q', bare, app);
  git(app, 'checkout', '-q', '-B', 'main');
  write(app, '.gitignore', 'notes/\nnode_modules/\ndist/\n.env\n.claude/worktrees/\n');
  commit(app, 'README.md', 'init');
  git(app, 'push', '-q', '-u', 'origin', 'main');
  return { root, app, bare };
}
const slot = (repoDir, name) => join(repoDir, '.claude', 'worktrees', name);
function worktree(repoDir, name, { branch = `claude/${name}`, detach = false, from = 'main' } = {}) {
  const path = slot(repoDir, name);
  git(repoDir, 'worktree', 'add', '-q', ...(detach ? ['--detach', path] : ['--no-track', '-b', branch, path]), from);
  return path;
}
function record(root, chat, extra = {}) {
  write(root, `workspace-scratchpad/chats/${chat}.json`, JSON.stringify({
    chat, sessionId: `id-${chat}`, scope: { epic: null, labels: [], paths: [] }, concerns: [], tasks: [], ...extra,
  }));
}

// The forge: a PR list filtered the way both adapters filter it. git answers
// for real, except that the clone's origin reads as a GitHub URL.
const pr = (number, headRefName, headSha, extra = {}) => ({
  id: `acme/app#${number}`, number, title: `pr ${number}`, url: `https://x/${number}`, headRefName, headSha,
  baseRefName: 'main', mergedAt: '2026-01-01T00:00:00Z', state: 'MERGED', ...extra,
});
function deps(prs = [], { registry = [], now = LATER, truncated = false, chat = 'me', ...rest } = {}) {
  return {
    now, registry, chat, cwd: tmpdir(),
    gitFn: (cmd, args, opts) => (args.includes('get-url')
      ? { status: 0, stdout: `${ORIGIN_URL}\n`, stderr: '' }
      : spawnSync(cmd, args, opts)),
    forgeFactory: () => ({
      prList: async ({ state, base, limit }) => {
        const list = prs.filter((p) => (state === 'all' || p.state === state.toUpperCase()) && (!base || p.baseRefName === base)).slice(0, limit);
        // A cut-off list is missing the PRs the case marks `beyond`.
        if (truncated && !base) {
          const kept = list.filter((p) => !p.beyond);
          Object.defineProperty(kept, 'truncated', { value: true });
          return kept;
        }
        return list;
      },
    }),
    pushEnv: () => undefined,
    ...rest,
  };
}
const ids = (list) => list.map((i) => i.id).sort();
const find = (list, id) => list.find((i) => i.id === id);

console.log('# a worktree whose only unsaved content is gitignored');
{
  const { root, app } = workspace();
  const wt = worktree(app, 'quiet-fox');
  write(wt, 'notes/idea.md', 'the only copy\n');
  check('git itself calls the worktree clean', git(wt, 'status', '--porcelain') === '');
  const id = 'worktree:app:quiet-fox';
  const item = find((await scan(root, deps())).finished, id);
  check('it is finished, with the note named as one to copy', JSON.stringify(item?.copies) === '["notes/idea.md"]', item);
  check('and its branch goes with it', item?.branch === 'claude/quiet-fox', item);

  // The copy cannot be made: a file stands where the drawer has to be.
  write(root, 'workspace-scratchpad/chats/me', 'in the way');
  const blocked = await apply(root, [id], deps());
  check('a note that cannot be copied keeps its worktree', existsSync(join(wt, 'notes/idea.md')) && blocked.done.length === 0 && blocked.refused.length === 1, blocked);
  rmSync(join(root, 'workspace-scratchpad/chats/me'));

  const nameless = await apply(root, [id], deps([], { chat: null }));
  check('with no chat to copy to, the worktree stays', existsSync(wt) && nameless.refused.length === 1, nameless);

  const done = await apply(root, [id], deps());
  const copy = join(root, 'workspace-scratchpad/chats/me/from-quiet-fox/notes/idea.md');
  check('the note is copied to the chat folder', existsSync(copy) && readFileSync(copy, 'utf8') === 'the only copy\n', done);
  check('and only then the worktree and its branch go', !existsSync(wt) && git(app, 'branch', '--list', 'claude/*') === '' && done.done[0]?.id === id, done);
}

console.log('# what else a gitignored file can be');
{
  const { root, app } = workspace();
  write(app, 'notes/shared.md', 'same\n');
  write(app, '.env', 'A=1\n');
  const wt = worktree(app, 'calm-owl');
  write(wt, 'notes/shared.md', 'same\n');
  write(wt, '.env', 'A=2\n');
  write(wt, 'node_modules/pkg/README.md', 'dependency\n');
  write(wt, 'dist/app.js', 'built\n');
  write(wt, 'dist/draft.md', 'a note in an odd place\n');
  const item = find((await scan(root, deps())).finished, 'worktree:app:calm-owl');
  check('a file the main checkout holds too is safe; one that differs is not; dependencies and build output are neither, but a note among the output is',
    JSON.stringify(item?.copies) === '[".env","dist/draft.md"]', item);

  const nested = worktree(app, 'with-repo');
  git(nested, 'init', '-q', 'notes/clone');
  const r = await scan(root, deps());
  check('a repository inside an ignored folder makes the worktree uncertain',
    /another git repository/.test(find(r.uncertain, 'worktree:app:with-repo')?.reasons.join()), r.uncertain);
}

console.log('# worktree gates');
{
  const { root, app } = workspace();
  worktree(app, 'detached', { detach: true });
  write(worktree(app, 'dirty'), 'new.txt');
  commit(worktree(app, 'own-work'), 'work.txt');
  const squashed = commit(worktree(app, 'squashed', { branch: 'feature/squashed' }), 'squashed.txt');
  const moved = commit(worktree(app, 'moved-on', { branch: 'feature/moved-on' }), 'one.txt');
  commit(slot(app, 'moved-on'), 'two.txt');
  worktree(app, 'locked');
  git(app, 'worktree', 'lock', slot(app, 'locked'));
  worktree(app, 'feature-claimed', { branch: 'feature/claimed' });
  record(root, 'busy', { tasks: [{ workItem: null, branch: 'feature/claimed', repo: 'app' }] });
  const live = worktree(app, 'in-use');
  worktree(app, 'agent-1', { branch: 'worktree-agent-1' });
  git(app, 'worktree', 'add', '-q', '-b', 'elsewhere', join(root, 'repos', 'elsewhere'), 'main');
  worktree(root, 'chat-of-the-workspace');
  const prs = [pr(1, 'feature/squashed', squashed), pr(2, 'feature/moved-on', moved)];
  const registry = [{ sessionId: 'z', name: 'z', cwd: join(live, 'src') }];
  mkdirSync(join(live, 'src'));

  const r = await scan(root, deps(prs, { registry }));
  const trees = (list) => ids(list).filter((id) => id.startsWith('worktree:'));
  check('finished: nothing of its own, on a branch or detached, in any repo, or exactly what a merged PR held',
    JSON.stringify(trees(r.finished)) === JSON.stringify(['worktree:.:chat-of-the-workspace', 'worktree:app:detached', 'worktree:app:squashed']), r);
  check('uncertain: the rest; a running chat, an agent and a hand-made worktree are not listed at all',
    JSON.stringify(trees(r.uncertain)) === JSON.stringify(['worktree:app:dirty', 'worktree:app:feature-claimed', 'worktree:app:locked', 'worktree:app:moved-on', 'worktree:app:own-work']), r);
  const why = (name) => find(r.uncertain, `worktree:app:${name}`)?.reasons.join('; ') ?? '';
  check('each with its reason', /uncommitted/.test(why('dirty')) && /commits/.test(why('own-work')) && /commits/.test(why('moved-on'))
    && /locked/.test(why('locked')) && /busy/.test(why('feature-claimed')), r.uncertain);

  const fresh = await scan(root, deps(prs, { registry, now: Date.now() }));
  check('used in the last 14 days: uncertain, with the reason', trees(fresh.finished).length === 0
    && /14 days/.test(find(fresh.uncertain, 'worktree:app:detached')?.reasons.join()), fresh);

  write(root, 'workspace-scratchpad/chats/broken.json', '{ not json');
  const unknown = await scan(root, deps(prs, { registry }));
  check('one unreadable chat record leaves nothing finished', unknown.finished.length === 0 && /could not be read/.test(find(unknown.uncertain, 'worktree:app:detached')?.reasons.join()), unknown);
}

console.log('# branches');
{
  const { root, app, bare } = workspace();
  const push = (name, from = 'main') => {
    git(app, 'checkout', '-q', '-b', name, from);
    const sha = commit(app, `${name.replace(/\//g, '-')}.txt`);
    git(app, 'push', '-q', '-u', 'origin', name);
    git(app, 'checkout', '-q', 'main');
    return sha;
  };
  const merged = push('feature/merged');
  const grown = push('feature/grown');
  git(app, 'checkout', '-q', 'feature/grown');
  commit(app, 'later.txt');
  git(app, 'push', '-q');
  git(app, 'checkout', '-q', 'main');
  const next = push('next');
  const base = push('integration/base');
  const open = push('feature/open');
  push('feature/no-pr');
  record(root, 'worker', { tasks: [{ workItem: null, branch: 'feature/x', repo: 'app', base: 'integration/base' }] });
  const prs = [
    pr(1, 'feature/merged', merged), pr(2, 'feature/grown', grown),
    pr(3, 'next', next), pr(4, 'feature/into-next', 'f00', { baseRefName: 'next', beyond: true }),
    pr(5, 'integration/base', base), pr(6, 'feature/open', open, { state: 'OPEN', mergedAt: null }),
  ];
  const branches = (list) => ids(list).filter((id) => !id.startsWith('worktree:'));
  const want = JSON.stringify(['branch:app:feature/merged', 'remote:app:feature/merged']);
  const r = await scan(root, deps(prs));
  check('finished: only the branch a merged PR held with that exact commit, here and on the forge', JSON.stringify(branches(r.finished)) === want, r.finished);
  const why = (id) => find(r.uncertain, id)?.reasons.join('; ') ?? '';
  check('a branch that grew after its merge is uncertain', /other commit/.test(why('remote:app:feature/grown')) && /other commit/.test(why('branch:app:feature/grown')), r.uncertain);
  check('one that other PRs target is uncertain, though it merged', /target/.test(why('remote:app:next')), r.uncertain);
  check('one without a PR is uncertain', /no merged pull request/.test(why('remote:app:feature/no-pr')), r.uncertain);
  check('a recorded base, the default branch and an open PR are not listed',
    ![...r.finished, ...r.uncertain].some((i) => /integration\/base|:main$|feature\/open/.test(i.id)), r);

  const cut = await scan(root, deps(prs, { truncated: true }));
  check('a PR list that was cut off does not make a targeted branch finished', JSON.stringify(branches(cut.finished)) === want, cut);

  const off = await scan(root, deps(prs, { forgeFactory: () => ({ prList: async () => { throw new Error('offline'); } }) }));
  check('no answer from the forge: no branch is finished, and the scan says so', branches(off.finished).length === 0 && /offline/.test(off.skipped.join()), off);

  // Someone pushes between the list and the yes: git's own answer, asked
  // right before the delete, is what counts.
  const other = join(dirname(root), 'other');
  git(dirname(root), 'clone', '-q', '-b', 'feature/merged', bare, other);
  const late = deps(prs);
  const realGit = late.gitFn;
  late.gitFn = (cmd, args, opts) => {
    if (args.includes('ls-remote') && !existsSync(join(other, 'late.txt'))) {
      commit(other, 'late.txt');
      git(other, 'push', '-q');
    }
    return realGit(cmd, args, opts);
  };
  const raced = await apply(root, ['remote:app:feature/merged'], late);
  check('a forge branch that moved since the list is kept', raced.done.length === 0 && /moved/.test(raced.refused[0]?.reason) && git(bare, 'branch', '--list', 'feature/merged') !== '', raced);
  git(bare, 'update-ref', 'refs/heads/feature/merged', merged);

  const done = await apply(root, ['branch:app:feature/merged', 'remote:app:feature/merged', 'remote:app:next', 'remote:app:gone'], deps(prs));
  check('apply deletes the finished ones, here and on the forge', git(bare, 'branch', '--list', 'feature/merged') === '' && git(app, 'branch', '--list', 'feature/merged') === '' && done.done.length === 2, done);
  check('and refuses one that is uncertain, or that it does not know, with the reason',
    /target/.test(done.refused.find((x) => x.id.endsWith(':next'))?.reason) && /not on the list/.test(done.refused.find((x) => x.id.endsWith(':gone'))?.reason), done.refused);
  check('the uncertain branch is still on the forge', git(bare, 'branch', '--list', 'next') !== '');
}
{
  // The push helper is the real one here: a workspace that runs its forge
  // operations as another identity deletes the branch as that identity too.
  const tokenCommand = [process.execPath, '-e', 'console.log("identity-token")'];
  const { root, app, bare } = workspace({ config: { forge: { type: 'github', writeIdentity: { tokenCommand, operations: 'all' } } } });
  git(app, 'checkout', '-q', '-b', 'feature/theirs');
  const sha = commit(app, 'theirs.txt');
  git(app, 'push', '-q', '-u', 'origin', 'feature/theirs');
  git(app, 'checkout', '-q', 'main');
  const real = deps([pr(1, 'feature/theirs', sha)]);
  delete real.pushEnv;
  const fakeGit = real.gitFn;
  let token = null;
  real.gitFn = (cmd, args, opts) => {
    if (args.includes('push')) token = opts.env?.GH_TOKEN ?? null;
    return fakeGit(cmd, args, opts);
  };
  const r = await apply(root, ['remote:app:feature/theirs'], real);
  check('a forge branch is deleted under the identity the workspace runs as', token === 'identity-token' && git(bare, 'branch', '--list', 'feature/theirs') === '', { token, r });
}
{
  const { root } = workspace({ config: { forge: false } });
  const r = await scan(root, deps([], { forgeFactory: () => { throw new Error('asked the forge'); } }));
  check('workspace.forge false: the forge is not asked, and the scan says so', /forge/.test(r.skipped.join()), r);
}
{
  const { root } = workspace({ repo: { merge: 'local' } });
  const r = await scan(root, deps([], { forgeFactory: () => { throw new Error('asked the forge'); } }));
  check('a local-mode repo is not asked about on the forge', r.uncertain.every((i) => !i.id.startsWith('remote:')) && !/asked the forge/.test(r.skipped.join()), r);
}

console.log('# chat records and notes');
{
  const { root } = workspace();
  record(root, 'empty');
  record(root, 'scoped', { scope: { epic: 'x', labels: [], paths: [] } });
  record(root, 'extra', { something: 'else' });
  record(root, 'running');
  record(root, 'me');
  record(root, 'closed');
  record(root, 'working', { tasks: [{ workItem: 'gh:1', branch: 'feature/a', repo: 'app' }] });
  write(root, 'workspace-scratchpad/chats/running/plan.md');
  write(root, 'workspace-scratchpad/chats/closed/plan.md', 'old plan\n');
  write(root, 'workspace-scratchpad/chats/closed/deep/research.md');
  write(root, 'workspace-scratchpad/chats/working/plan.md');
  write(root, 'workspace-scratchpad/chats/no-record/notes.md');
  const registry = [{ sessionId: 'id-running', name: 'running', cwd: root }];
  const r = await scan(root, deps([], { registry }));
  check('finished: only the empty record of a chat that is not running', JSON.stringify(ids(r.finished)) === '["record:empty"]', r.finished);
  check('old notes: the folders of chats that are not running and have no open task', JSON.stringify(ids(r.notes)) === JSON.stringify([
    'note:closed/deep/research.md', 'note:closed/plan.md', 'note:no-record/notes.md']), r.notes);
  check('nothing is old on the day it was written', (await scan(root, deps([], { registry, now: Date.now() }))).notes.length === 0);

  const done = await apply(root, ['record:empty', 'note:closed/plan.md', 'note:working/plan.md', 'note:../../../workspace.json'], deps([], { registry }));
  const chats = join(root, 'workspace-scratchpad/chats');
  check('apply removes what was asked for', !existsSync(join(chats, 'empty.json')) && !existsSync(join(chats, 'closed/plan.md')) && done.done.length === 2, done);
  check('and nothing else', existsSync(join(chats, 'closed/deep/research.md')) && existsSync(join(chats, 'working/plan.md')) && existsSync(join(root, 'workspace.json')) && done.refused.length === 2, done);
}

console.log('# a chat that leads a plan is not finished');
{
  const { root } = workspace();
  const chats = join(root, 'workspace-scratchpad/chats');
  record(root, 'lead-bare', { plan: 'faster-checkout' });
  record(root, 'leading', { plan: 'gift-notes' });
  record(root, 'released');
  write(root, 'workspace-scratchpad/chats/leading/plan-notes.md');
  write(root, 'workspace-scratchpad/chats/leading/deep/research.md');
  write(root, 'workspace-scratchpad/chats/closed/old.md');
  const r = await scan(root, deps());
  check('finished: a record that leads a plan holds something, so only the others are offered', JSON.stringify(ids(r.finished)) === '["record:released"]', r.finished);
  check('old notes: the folder of a chat that leads a plan is left alone, like one with an open task', JSON.stringify(ids(r.notes)) === '["note:closed/old.md"]', r.notes);

  const done = await apply(root, ['record:lead-bare', 'note:leading/plan-notes.md'], deps());
  check('and --apply refuses both', done.done.length === 0 && done.refused.length === 2 && done.refused.every((x) => /not on the list/.test(x.reason))
    && existsSync(join(chats, 'lead-bare.json')) && existsSync(join(chats, 'leading', 'plan-notes.md')), done);

  // Released, they are finished work again.
  for (const chat of ['lead-bare', 'leading']) {
    const file = join(chats, `${chat}.json`);
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    delete rec.plan;
    writeFileSync(file, JSON.stringify(rec));
  }
  const after = await scan(root, deps());
  check('once the plan is released, the record and the notes are on the lists again',
    ids(after.finished).join() === 'record:lead-bare,record:released'
      && ids(after.notes).join() === 'note:closed/old.md,note:leading/deep/research.md,note:leading/plan-notes.md', after);
}

console.log('# where it runs');
{
  const { root } = workspace();
  const inside = worktree(root, 'a-chat');
  let error = null;
  try { await scan(inside, deps()); } catch (err) { error = err.message; }
  check('a worktree of the workspace is refused as the root', /worktree/.test(error) && /launcher/.test(error), error);
}

console.log('# the session-start line');
{
  const { root, app } = workspace({ config: { tidy: { threshold: 3, days: 14 } } });
  const at = (now, extra = {}) => ({ now, registry: [], ...extra });
  worktree(app, 'one');
  worktree(app, 'two');
  check('below the threshold: silent', tidyLine(root, at(LATER)) === null);
  record(root, 'old');
  write(root, 'workspace-scratchpad/chats/old/a.md');
  const counts = tidyCount(root, at(LATER));
  check('the count is worktrees, branches, records and notes', JSON.stringify(counts) === '{"worktrees":2,"branches":0,"records":0,"notes":1}', counts);
  check('nothing counts while it is new', JSON.stringify(tidyCount(root, at(Date.now()))) === '{"worktrees":0,"branches":0,"records":0,"notes":0}');
  const line = tidyLine(root, at(LATER));
  check('at the threshold: the numbers and the command', line === 'Tidy: 2 worktrees and 1 old note look finished. /maintenance tidy checks them and asks before removing anything.', line);
  check('a second chat on the same day hears nothing', tidyLine(root, at(LATER)) === null);
  check('unless it asks', tidyLine(root, at(LATER, { daily: false })) !== null);
  check('the next day it is said again', tidyLine(root, at(LATER + DAY)) !== null);
  check('a chat inside a worktree is not told', tidyLine(slot(app, 'one'), at(LATER, { daily: false })) === null);

  // The remote branch of a merged PR is deleted, and the fetch that notices
  // leaves the local one tracking nothing.
  git(app, 'push', '-q', '-u', 'origin', 'main:done', 'main:kept');
  git(app, 'branch', '-q', '--track', 'done', 'origin/done');
  git(app, 'branch', '-q', '--track', 'kept', 'origin/kept');
  git(app, 'push', '-q', 'origin', '--delete', 'done');
  check('a local branch whose remote is gone counts', tidyCount(root, at(LATER)).branches === 1, tidyCount(root, at(LATER)));
  record(root, 'busy', { tasks: [{ workItem: null, branch: 'claude/one', repo: 'app' }] });
  check('a claimed worktree does not', tidyCount(root, at(LATER)).worktrees === 1);

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const pad = join(root, 'workspace-scratchpad');
    rmSync(join(pad, '.tidy-check.json'));
    chmodSync(pad, 0o555);
    check('silent when it cannot remember having spoken', tidyLine(root, at(LATER + 2 * DAY)) === null);
    chmodSync(pad, 0o755);
  }
}
{
  const s = (tidy) => tidySettings({ workspace: { tidy } });
  check('settings default to 10 items and 14 days', JSON.stringify(s(undefined)) === '{"threshold":10,"days":14}');
  check('each can be set alone', JSON.stringify(s({ days: 30 })) === '{"threshold":10,"days":30}');
  check('and a value that is no positive number is ignored', JSON.stringify(s({ threshold: '5', days: 0 })) === '{"threshold":10,"days":14}' && JSON.stringify(s('x')) === '{"threshold":10,"days":14}');
}

for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
