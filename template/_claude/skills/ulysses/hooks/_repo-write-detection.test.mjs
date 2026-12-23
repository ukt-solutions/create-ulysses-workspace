#!/usr/bin/env node
// Unit tests for repo-write-detection.mjs.
// Run: node template/_claude/skills/ulysses/hooks/_repo-write-detection.test.mjs
//
// Three layers:
//  - the pure isTaskWorktreeWrite predicate (path arithmetic, incl.
//    symlinked workspaces and traversal attempts);
//  - spawn-level runs of the real hook, covering the entry guard through a
//    symlinked hook path (gh:132 round 2, N1) and the Bash carve-out's
//    judge-what-remains semantics (N2);
//  - a chat opened inside a leftover session worktree: the launcher is
//    found from the filesystem, and the warning carries one line pointing
//    at /migrate-sessions;
//  - a workspace that switches the hook off from workspace.json.
//
// Every spawn names the workspace in the child's CLAUDE_PROJECT_DIR: the hook
// takes its root from there, never from its own location.
import { spawnSync } from 'node:child_process';
import {
  cpSync, mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync, realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTaskWorktreeWrite, leftoverSessionLauncher } from './repo-write-detection.mjs';

let failed = 0;
let passed = 0;

function check(actual, expected, label, detail) {
  if (actual === expected) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${label}\n    detail: ${detail}\n    expected: ${expected}, got: ${actual}`);
  }
}

// === Pure predicate ===
const root = '/w';

check(isTaskWorktreeWrite(root, join(root, 'repos', 'app', '.claude', 'worktrees', 'feature-x', 'src', 'a.ts')), true, 'file inside a task worktree', 'deep file');
check(isTaskWorktreeWrite(root, join(root, 'repos', 'app', '.claude', 'worktrees', 'feature-x')), true, 'the worktree directory itself', 'worktree root');
check(isTaskWorktreeWrite(root, join(root, 'repos', 'my-repo', '.claude', 'worktrees', 'bugfix-y', 'lib', 'b.js')), true, 'different repo name', 'second repo');

check(isTaskWorktreeWrite(root, join(root, 'repos', 'app', 'src', 'a.ts')), false, 'write to the source clone', 'repos/app/src');
check(isTaskWorktreeWrite(root, join(root, 'repos', 'app', '.claude', 'settings.json')), false, 'write to a repo .claude file', 'not under worktrees');
check(isTaskWorktreeWrite(root, join(root, 'repos', '.claude', 'worktrees', 'x', 'f')), false, 'missing repo segment', 'no repo between repos/ and .claude');
check(isTaskWorktreeWrite(root, join(root, 'repos', 'app', '.claude', 'worktrees')), false, 'the worktrees dir itself', 'no slug segment');
check(isTaskWorktreeWrite(root, join(root, 'work-sessions', 'alpha', 'workspace', 'f.md')), false, 'a path under a leftover work-sessions folder', 'not a task path');
check(isTaskWorktreeWrite(root, join(root, 'workspace-context', 'notes.md')), false, 'context write', 'unrelated');
check(isTaskWorktreeWrite(root, join('/elsewhere', 'repos', 'app', '.claude', 'worktrees', 'x', 'f')), false, 'outside the given root', 'other tree');
check(isTaskWorktreeWrite(root, ''), false, 'empty path', 'empty');
check(isTaskWorktreeWrite(root, null), false, 'null path', 'null');
check(isTaskWorktreeWrite('', join(root, 'repos', 'app', '.claude', 'worktrees', 'x', 'f')), false, 'empty root', 'no root');

// Raw strings, not join(): join would normalize ".." away before the
// predicate's resolve() ever sees it, and the lexical normalization is
// exactly what must keep these out.
check(isTaskWorktreeWrite(root, '/w/repos/app/.claude/worktrees/x/../../../src/a.ts'), false, '.. climbs out of the worktree', 'traversal');
check(isTaskWorktreeWrite(root, '/w/repos/../secret.txt'), false, '.. right after repos', 'traversal at repos');

// The workspace repo's own task worktrees: {root}/.claude/worktrees/{slug}/
// (gh:146) — same carve-out as project worktrees, one level up.
check(isTaskWorktreeWrite(root, join(root, '.claude', 'worktrees', 'feature-x', 'src', 'a.ts')), true, 'file inside a workspace task worktree', 'deep file');
check(isTaskWorktreeWrite(root, join(root, '.claude', 'worktrees', 'feature-x')), true, 'the workspace worktree directory itself', 'worktree root');
check(isTaskWorktreeWrite(root, join(root, '.claude', 'worktrees')), false, 'the workspace worktrees dir itself', 'no slug segment');
check(isTaskWorktreeWrite(root, join(root, '.claude')), false, '.claude itself', 'not inside a worktree');
check(isTaskWorktreeWrite(root, join(root, '.claude', 'rules', 'x.md')), false, 'a .claude path outside worktrees', 'rules file');
check(isTaskWorktreeWrite(root, join(root, '.claude', 'skills', 'ulysses', 'hooks', 'hook.mjs')), false, 'a plugin hook file still warnable', 'plugin hooks dir');
check(isTaskWorktreeWrite(root, root), false, 'the root itself', 'root');
check(isTaskWorktreeWrite(root, '/w/.claude/worktrees/x/../../../secret.txt'), false, '.. climbs out of the workspace worktree', 'traversal');

// A relative string is resolved against cwd before judging — during this
// test run cwd is not /w, so it must not blind-match.
check(isTaskWorktreeWrite(root, 'repos/app/.claude/worktrees/x/f'), false, 'relative path is resolved, not blind-matched', 'relative');

// === Spawn-level: the hook through a symlinked workspace (N1) ===
// The fixture copies the Ulysses plugin into .claude/skills/ulysses/ — where
// the CLI installs it — rather than symlinking it, and every run hands the
// hook its workspace as CLAUDE_PROJECT_DIR, the variable Claude Code sets.
const HERE = dirname(fileURLToPath(import.meta.url));
// The plugin this hook ships in (template/_claude/skills/ulysses/, next to
// this file's directory), where a workspace installs it, and this hook there.
const PLUGIN_DIR = resolve(HERE, '..');
const installed = (root, ...rel) => join(root, '.claude', 'skills', 'ulysses', ...rel);
const hookAt = (...roots) => installed(...roots, 'hooks', 'repo-write-detection.mjs');

function makeFixture() {
  // realpath: macOS tmpdir() is a /var → /private/var symlink. The root
  // reaches the hook as it is spelled here, and the launcher the warning
  // names is derived from it — compared below against git's real spelling.
  const fx = realpathSync(mkdtempSync(join(tmpdir(), 'rwd-fx-')));
  cpSync(PLUGIN_DIR, installed(fx), { recursive: true });
  return fx;
}

// Run the hook for a chat opened in `cwd`: that directory is the workspace.
// `env` adds to the environment; `withoutProjectDir` drops the variable, for
// the one case that checks the hook falls back to where it was started.
function runHook(scriptPath, payload, cwd, { env = {}, withoutProjectDir = false } = {}) {
  const hookEnv = { ...process.env, ...env };
  if (!withoutProjectDir) hookEnv.CLAUDE_PROJECT_DIR = cwd;
  return spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    cwd,
    env: hookEnv,
    timeout: 30000,
  });
}

const WARN = "You're on main";
const fx = makeFixture();
try {
  const hook = hookAt(fx);
  const sourceEdit = { tool_name: 'Edit', tool_input: { file_path: join(fx, 'repos', 'app', 'src', 'x.ts') } };

  // Direct spawn: a source-clone Edit from the launcher must warn.
  const direct = runHook(hook, sourceEdit, fx);
  check(direct.status, 0, 'hook exits 0 (direct)', 'direct spawn');
  check(String(direct.stdout).includes(WARN), true, 'source-clone edit warns (direct)', 'direct spawn');
  check(String(direct.stdout).includes('add the repo to that task'), true, 'the warning offers the running task before a new one (gh:313)', 'direct spawn');

  // Symlinked spawn: import.meta.url realpaths through the link while
  // argv[1] keeps it — the entry guard must realpath both (N1).
  let link = null;
  try {
    const linkParent = mkdtempSync(join(tmpdir(), 'rwd-link-'));
    link = join(linkParent, 'ws-link');
    symlinkSync(fx, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (['EPERM', 'EACCES', 'EINVAL', 'ENOSYS'].includes(err.code)) {
      console.log('  (skip: symlink unavailable on this machine — direct spawn case above still ran)');
    } else {
      throw err;
    }
  }
  if (link) {
    const viaLink = runHook(hookAt(link), sourceEdit, link);
    check(viaLink.status, 0, 'hook exits 0 (via symlink)', 'symlinked spawn');
    check(String(viaLink.stdout).includes(WARN), true, 'source-clone edit warns through a symlinked hook path', 'symlinked spawn — entry guard realpaths argv[1]');

    // N8: the predicate must agree across the symlinked and real roots.
    const wtDir = join(fx, 'repos', 'app', '.claude', 'worktrees', 'x');
    mkdirSync(wtDir, { recursive: true });
    check(isTaskWorktreeWrite(link, join(fx, 'repos', 'app', '.claude', 'worktrees', 'x', 'new.ts')), true, 'symlinked root, real worktree path', 'root through link');
    check(isTaskWorktreeWrite(fx, join(link, 'repos', 'app', '.claude', 'worktrees', 'x', 'new.ts')), true, 'real root, symlinked worktree path', 'file through link');
    check(isTaskWorktreeWrite(link, join(fx, 'repos', 'app', 'src', 'y.ts')), false, 'symlinked root still rejects the source clone', 'not a worktree');
  }

  // === Spawn-level: the Bash carve-out judges what remains (N2) ===
  mkdirSync(join(fx, 'repos', 'app', '.claude', 'worktrees', 'x'), { recursive: true });
  const wt = join(fx, 'repos', 'app', '.claude', 'worktrees', 'x');

  const mixed = runHook(hook, { tool_name: 'Bash', tool_input: { command: `rm -rf "${wt}/src" && rm -rf "${fx}/repos/app/src"` } }, fx);
  check(String(mixed.stdout).includes(WARN), true, 'worktree + source clone in one command warns', 'judged on the source-clone token');

  const cpOut = runHook(hook, { tool_name: 'Bash', tool_input: { command: `cp "${wt}/a" .claude/settings.json` } }, fx);
  check(String(cpOut.stdout).includes(WARN), true, 'copying out of a worktree into .claude warns', 'judged on the .claude token');

  const pure = runHook(hook, { tool_name: 'Bash', tool_input: { command: `rm -rf "${wt}/src"` } }, fx);
  check(String(pure.stdout).includes(WARN), false, 'a pure task-worktree command does not warn', 'nothing left to judge');

  const editInWt = runHook(hook, { tool_name: 'Edit', tool_input: { file_path: join(wt, 'src', 'a.ts') } }, fx);
  check(String(editInWt.stdout).includes(WARN), false, 'an Edit inside a worktree does not warn', 'single task path exempt');

  // === Spawn-level: the workspace repo's own task worktrees (gh:146) ===
  const wsWt = join(fx, '.claude', 'worktrees', 'ws-task');
  mkdirSync(wsWt, { recursive: true });

  const wsEdit = runHook(hook, { tool_name: 'Edit', tool_input: { file_path: join(wsWt, 'README.md') } }, fx);
  check(String(wsEdit.stdout).includes(WARN), false, 'an Edit inside a workspace task worktree does not warn', 'single workspace task path exempt');

  const rulesEdit = runHook(hook, { tool_name: 'Edit', tool_input: { file_path: join(fx, '.claude', 'rules', 'x.md') } }, fx);
  check(String(rulesEdit.stdout).includes(WARN), true, 'an Edit to a .claude/rules file still warns', 'not under worktrees');

  const wsMixed = runHook(hook, { tool_name: 'Bash', tool_input: { command: `rm -rf "${wsWt}/src" && rm -rf "${fx}/.claude/rules/x.md"` } }, fx);
  check(String(wsMixed.stdout).includes(WARN), true, 'workspace worktree + .claude path in one command warns', 'judged on the .claude token');

  // === Spawn-level: helper scripts are not template writes ===
  // The scripts the skills run live under .claude/, so without this
  // carve-out every call from the workspace root would read as a template
  // write. The Ulysses plugin's scripts count, at their installed path and
  // as an update stages them inside the payload; so does a script from a
  // scripts directory the workspace keeps of its own. Anything else under
  // .claude/ still warns. A path is read with either separator, as Windows
  // spells it in a command — checked here on every platform by handing the
  // hook a backslash-spelled path.
  const inWindowsSpelling = (p) => p.split(sep).join('\\');
  for (const script of [
    join(fx, '.claude', 'skills', 'ulysses', 'scripts', 'build-workspace-context.mjs'),
    join(fx, '.workspace-update', '.claude', 'skills', 'ulysses', 'scripts', 'classify-update.mjs'),
    join(fx, '.claude', 'scripts', 'own-helper.mjs'),
  ]) {
    const r = runHook(hook, { tool_name: 'Bash', tool_input: { command: `node "${script}" --root .` } }, fx);
    check(String(r.stdout).includes(WARN), false, `a helper script at ${relative(fx, script)} does not warn`, 'judged on the .claude token');
    const w = runHook(hook, { tool_name: 'Bash', tool_input: { command: `node "${inWindowsSpelling(script)}" --root .` } }, fx);
    check(String(w.stdout).includes(WARN), false, `a helper script at ${relative(fx, script)} spelled with backslashes does not warn`, 'judged on the .claude token');
  }
  // Running a file is not writing it (gh:245): a node command that runs
  // any file under .claude/ is not judged — what a script writes cannot be
  // read off its words — while one that redirects into .claude/ still warns.
  for (const other of [join(fx, '.claude', 'skills', 'some-skill', 'run.mjs')].flatMap((p) => [p, inWindowsSpelling(p)])) {
    const runs = runHook(hook, { tool_name: 'Bash', tool_input: { command: `node "${other}"` } }, fx);
    check(String(runs.stdout).includes(WARN), false, 'running a file under .claude/ is not a write', 'judged by writes, not mentions');
    const redirects = runHook(hook, { tool_name: 'Bash', tool_input: { command: `node "${other}" > .claude/out.json` } }, fx);
    check(String(redirects.stdout).includes(WARN), true, 'redirecting into .claude/ warns', 'the redirect target is a write');
  }

  // === Spawn-level: judged by writes, not by mentions (gh:245) ===
  // The commands that warned in the 0.32 dogfood, as Claude Code hands them
  // to hooks: a leading \`cd <cwd> &&\` is stripped, so they start with
  // assignments. Neither writes the launcher.
  const sanctioned = [
    'R=repos/app; S=.claude/skills/ulysses/scripts; git -C $R pull --ff-only -q; node -e "import(\'x\')"; git -C $R log --oneline -1',
    `S=.claude/skills/ulysses/scripts; node $S/task-worktree.mjs --root . --create --repo app --branch 'release/x' && cd "${wt}" && npm version 1.0.0 --no-git-tag-version && git commit -qam 'chore: release'`,
    "SP=/tmp/sp && cat > $SP/issue.md <<'EOF'\nThe launcher's repos/app and .claude/rules/x.md are named here, in data.\nEOF\ngh issue create --body-file $SP/issue.md",
    'gh pr checks 170 --repo acme/app | sort | uniq -c',
    'git checkout -- .claude/skills/ulysses/skills/workspace-update && git clean -f -- .claude/skills/ulysses/skills/workspace-update && git pull --ff-only -q',
    'ls repos/ .claude/ && cat workspace-context/index.md | head -3',
  ];
  for (const command of sanctioned) {
    const r = runHook(hook, { tool_name: 'Bash', tool_input: { command } }, fx);
    check(String(r.stdout).includes(WARN), false, `no warning for a command that writes nothing at the launcher: ${command.slice(0, 60)}`, 'judged by writes');
  }
  // Writes the old prefix check let through, and writes behind a variable,
  // a cd or a Windows spelling, all warn.
  const writes = [
    'git status && rm -rf repos/app/src',
    'echo hi > .claude/settings.json',
    'R=repos/app; rm -rf $R/src',
    'cd repos/app && touch new.txt',
    'git -C repos/app commit -m x',
    'git -C repos/app checkout -b feature/x',
    'rm -rf .claude\\rules\\x.md',
    "sed -i '' 's/a/b/' workspace-context/shared/x.md",
  ];
  for (const command of writes) {
    const r = runHook(hook, { tool_name: 'Bash', tool_input: { command } }, fx);
    check(String(r.stdout).includes(WARN), true, `a launcher write warns: ${command}`, 'judged by writes');
  }
  // Review of #171: what the reading must not trip on, and must not miss.
  mkdirSync(join(fx, '.claude', 'kept'), { recursive: true });
  writeFileSync(join(fx, '.claude', 'kept', 'x.md'), 'x\n');
  const quiet = [
    'WT=$(node s.mjs); git -C "$WT" commit -m x',
    'tmp=$(mktemp -d); cd $tmp; git init; git add .; git commit -m x; rm -rf .claude',
    'git -C repos/app stash list && git -C repos/app stash push -u -m start-work-x && git -C repos/app stash drop stash@{0}',
    'git -C repos/app apply --check fix.patch',
    'git checkout .claude/kept/x.md',
    'cd ~ && rm -rf .claude/settings.json',
    "tee /tmp/x <<< hi",
  ];
  for (const command of quiet) {
    const r = runHook(hook, { tool_name: 'Bash', tool_input: { command } }, fx);
    check(String(r.stdout).includes(WARN), false, `no warning: ${command.slice(0, 70)}`, 'unresolved, discarded or outside the launcher');
  }
  const caught = [
    'if [ -d repos/app/x ]; then rm -rf repos/app/x; fi',
    '{ rm .claude/y; }',
    '( cd .claude && rm y )',
    'git -C repos/app \\\n  commit -m x',
    'tee /tmp/x <<< hi\nrm .claude/y',
    'git commit -m "fix <<EOF handling" -q || true\nrm .claude/x',
    'find .claude/rules -name "*.md" -delete',
    'chmod -x .claude/hooks.sh',
    'cp -t .claude/rules notes.md',
  ];
  for (const command of caught) {
    const r = runHook(hook, { tool_name: 'Bash', tool_input: { command } }, fx);
    check(String(r.stdout).includes(WARN), true, `a launcher write warns: ${command.replace(/\n/g, '⏎').slice(0, 70)}`, 'judged by writes');
  }

  // Git writes at the launcher warn only on its default branch with an
  // origin: /workspace-init commits on chore/workspace-init, and a workspace
  // with no origin commits its updates in place.
  {
    const gfx = makeFixture();
    const g = (...a) => spawnSync('git', ['-C', gfx, ...a], { encoding: 'utf8' });
    g('init', '-q', '-b', 'main');
    const commitHere = () => runHook(hookAt(gfx), { tool_name: 'Bash', tool_input: { command: 'git commit -am "x"' } }, gfx);
    const inSubdir = () => runHook(hookAt(gfx), { tool_name: 'Bash', tool_input: { command: 'cd workspace-context && git commit -am "x"' } }, gfx);
    check(String(commitHere().stdout).includes(WARN), false, 'with no origin a launcher commit is the sanctioned in-place update', 'no origin');
    g('remote', 'add', 'origin', 'https://example.invalid/ws.git');
    g('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    check(String(commitHere().stdout).includes(WARN), true, 'on main with an origin a launcher commit warns', 'committing on main');
    check(String(inSubdir().stdout).includes(WARN), true, 'and so does one run from a launcher subfolder', 'the launcher repo, not only its root');
    g('checkout', '-q', '-b', 'chore/workspace-init');
    check(String(commitHere().stdout).includes(WARN), false, 'on another branch, as /workspace-init commits, it does not', 'not on the default branch');
    rmSync(gfx, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // A cd into a task worktree makes what follows a worktree write, and the
  // hook starts from the cwd Claude Code passes in.
  const inWt = runHook(hook, { tool_name: 'Bash', cwd: wt, tool_input: { command: 'touch new.txt && git commit -qam x' } }, fx);
  check(String(inWt.stdout).includes(WARN), false, 'a command run from a task worktree cwd does not warn', 'cwd from the hook input');

  // === Spawn-level: switched off from workspace.json ===
  // workspace.disabledHooks counts for the registration the Ulysses plugin
  // makes — the run that carries CLAUDE_PLUGIN_ROOT. That run exits 0 and
  // prints nothing, for a write that would otherwise warn. The same
  // workspace, the same write, without that variable: this is the hook a
  // workspace registers itself in settings.json, and the list leaves it
  // alone. A list that is not a list is no switch either.
  writeFileSync(join(fx, 'workspace.json'), JSON.stringify({ workspace: { name: 'fixture', disabledHooks: ['repo-write-detection'] }, repos: {} }));
  const PLUGIN = { CLAUDE_PLUGIN_ROOT: installed(fx) };
  const off = runHook(hook, sourceEdit, fx, { env: PLUGIN });
  check([off.status, String(off.stdout), String(off.stderr)].join('|'), '0||', 'a listed hook exits 0 with no output under the plugin registration', `got ${off.status}, stdout ${JSON.stringify(off.stdout)}, stderr ${JSON.stringify(off.stderr)}`);
  check(String(runHook(hook, sourceEdit, fx).stdout).includes(WARN), true, 'a listed hook still warns without CLAUDE_PLUGIN_ROOT', 'the workspace\'s own registration');
  for (const disabledHooks of ['repo-write-detection', null]) {
    writeFileSync(join(fx, 'workspace.json'), JSON.stringify({ workspace: { name: 'fixture', disabledHooks }, repos: {} }));
    const bad = runHook(hook, sourceEdit, fx, { env: PLUGIN });
    check(String(bad.stdout).includes(WARN), true, `a disabledHooks of ${JSON.stringify(disabledHooks)} is no switch — the write still warns`, 'bad input leaves the guard on');
  }

  // With no CLAUDE_PROJECT_DIR at all, the workspace is the directory the
  // hook was started in.
  const byCwd = runHook(hook, sourceEdit, fx, { withoutProjectDir: true });
  check(String(byCwd.stdout).includes(WARN), true, 'without CLAUDE_PROJECT_DIR the cwd is the workspace', 'a hook run by hand');
} finally {
  rmSync(fx, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// === A chat opened inside a leftover session worktree ===
// The session lifecycle of earlier template versions kept each session as a
// worktree inside the launcher's sessions directory. No skill resumes or
// completes one now, and nothing in such a worktree detects as a task, so
// the hook's warning carries one line saying where the checkout should go:
// /migrate-sessions, run from the launcher.
const fx2 = makeFixture();
try {
  const writeConfig = (dir, workspace) => writeFileSync(join(dir, 'workspace.json'), JSON.stringify({ workspace, repos: {} }));
  writeConfig(fx2, { name: 'fixture', scratchpadDir: 'workspace-scratchpad' });
  const launcher = resolve(fx2);
  const sessionWt = join(fx2, 'work-sessions', 'alpha', 'workspace');
  // A worktree checks out the launcher's tracked files, so it carries its
  // own copy of .claude/ and of workspace.json.
  cpSync(join(fx2, '.claude'), join(sessionWt, '.claude'), { recursive: true });
  writeConfig(sessionWt, { name: 'fixture', scratchpadDir: 'workspace-scratchpad' });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // --- the launcher, from the filesystem alone ---
  check(same(leftoverSessionLauncher(sessionWt), { launcher, sessionsDir: join(launcher, 'work-sessions') }), true,
    'the launcher is found for a session worktree', `got ${JSON.stringify(leftoverSessionLauncher(sessionWt))}`);
  check(same(leftoverSessionLauncher(join(sessionWt, 'repos', 'app', 'src')), { launcher, sessionsDir: join(launcher, 'work-sessions') }), true,
    'and from deep inside one', 'a directory below the worktree root');
  check(leftoverSessionLauncher(fx2), null, 'the launcher itself is not inside its sessions directory', 'the sessions directory does not contain itself');
  const taskWt = join(fx2, '.claude', 'worktrees', 'ws-task');
  mkdirSync(taskWt, { recursive: true });
  check(leftoverSessionLauncher(taskWt), null, 'a task worktree of the workspace repo is not a session worktree', '.claude/worktrees/{slug}');
  check(leftoverSessionLauncher(join(fx2, 'elsewhere', 'nested')), null, 'an unrelated directory is not one either', 'the workspace.json above it names a sessions directory that does not contain it');

  // A configured sessions directory is the one that counts.
  writeConfig(fx2, { name: 'fixture', scratchpadDir: 'workspace-scratchpad', workSessionsDir: 'old-sessions' });
  const customWt = join(fx2, 'old-sessions', 'beta', 'workspace');
  mkdirSync(customWt, { recursive: true });
  check(same(leftoverSessionLauncher(customWt), { launcher, sessionsDir: join(launcher, 'old-sessions') }), true,
    'a custom workSessionsDir is honoured', 'workspace.workSessionsDir names the directory');
  check(leftoverSessionLauncher(sessionWt), null, 'and the default name no longer counts for it', 'work-sessions/ is ignored when unconfigured');
  writeConfig(fx2, { name: 'fixture', scratchpadDir: 'workspace-scratchpad' });

  // --- the real hook, run from each kind of checkout ---
  const sessionHook = hookAt(sessionWt);
  const taskHook = hookAt(taskWt);
  cpSync(PLUGIN_DIR, installed(taskWt), { recursive: true }); // from the plugin: a folder cannot be copied into itself
  writeConfig(taskWt, { name: 'fixture', scratchpadDir: 'workspace-scratchpad' });
  const launcherHook = hookAt(fx2);
  // The hook answers with JSON; the warning is its additionalContext, a
  // string of lines.
  const contextOf = (r) => { try { return JSON.parse(r.stdout).hookSpecificOutput?.additionalContext || ''; } catch { return ''; } };
  const pointerLines = (r) => contextOf(r).split('\n').filter((l) => l.includes('/migrate-sessions'));
  const stillWarns = (r) => contextOf(r).includes(WARN);
  const edit = (file_path) => ({ tool_name: 'Edit', tool_input: { file_path } });

  const inSession = runHook(sessionHook, edit(join(sessionWt, 'repos', 'app', 'src', 'a.ts')), sessionWt);
  check(inSession.status, 0, 'the hook exits 0 from inside a leftover session worktree', 'a hook that throws breaks the tool call');
  check(stillWarns(inSession), true, 'an Edit into the session\'s project worktree still warns', 'work belongs in a task worktree');
  check(pointerLines(inSession).length, 1, 'and the warning carries exactly one line pointing at /migrate-sessions', `got ${JSON.stringify(inSession.stdout)}`);
  check(pointerLines(inSession)[0]?.endsWith(realpathSync(launcher)), true, 'which names the launcher to run it from', `line: ${pointerLines(inSession)[0]}`);
  check(/inside work-sessions\/\./.test(contextOf(inSession)), true, 'and the sessions directory the checkout sits in', 'the default name');

  const inTask = runHook(taskHook, edit(join(taskWt, 'repos', 'app', 'src', 'a.ts')), taskWt);
  check(!stillWarns(inTask) && pointerLines(inTask).length === 0, true, 'a chat rooted in a task worktree gets no warning and no pointer line', 'its writes are the task\'s (gh:245)');

  const atLauncher = runHook(launcherHook, edit(join(fx2, 'repos', 'app', 'src', 'a.ts')), fx2);
  check(stillWarns(atLauncher) && pointerLines(atLauncher).length === 0, true, 'nor from the launcher', 'the launcher is where /migrate-sessions runs from');

  const quiet = runHook(sessionHook, { tool_name: 'Write', tool_input: { file_path: join(sessionWt, 'workspace-scratchpad', 'note.md') } }, sessionWt);
  check(quiet.status === 0 && pointerLines(quiet).length === 0 && !stillWarns(quiet), true,
    'with no warning due, nothing is said', 'the line rides on the warning and is not one by itself');

  writeConfig(fx2, { name: 'fixture', scratchpadDir: 'workspace-scratchpad', workSessionsDir: 'old-sessions' });
  cpSync(join(fx2, '.claude'), join(customWt, '.claude'), { recursive: true });
  const inCustom = runHook(hookAt(customWt), edit(join(customWt, 'repos', 'app', 'src', 'a.ts')), customWt);
  check(pointerLines(inCustom).length === 1 && /inside old-sessions\/\./.test(contextOf(inCustom)), true,
    'a custom workSessionsDir is named in the line', `got ${JSON.stringify(inCustom.stdout)}`);
} finally {
  rmSync(fx2, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
