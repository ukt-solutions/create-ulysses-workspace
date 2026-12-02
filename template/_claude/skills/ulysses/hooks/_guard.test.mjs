#!/usr/bin/env node
// Tests for _guard.mjs, the launcher judgement of repo-write-detection that
// the hooks module (register.tsx) applies to Edit, Write and Bash alike. The
// paths here stand for real paths: the module resolves symlinks before it
// asks, and register.test.tsx covers that half.
// Run: node template/_claude/skills/ulysses/hooks/_guard.test.mjs
import { isLauncherPath, isTaskWorktreePath, launcherRepo, rootIsTaskWorktree } from './_guard.mjs';

let failed = 0;
let passed = 0;
function check(actual, expected, label) {
  if (actual === expected) passed++;
  else {
    failed++;
    console.error(`  FAIL: ${label}\n    expected: ${expected}, got: ${actual}`);
  }
}

// === Task worktrees ===
const root = '/w';
check(isTaskWorktreePath(root, '/w/repos/app/.claude/worktrees/feature-x/src/a.ts'), true, 'file inside a task worktree');
check(isTaskWorktreePath(root, '/w/repos/app/.claude/worktrees/feature-x'), true, 'the worktree directory itself');
check(isTaskWorktreePath(root, '/w/repos/my-repo/.claude/worktrees/bugfix-y/lib/b.js'), true, 'different repo name');

check(isTaskWorktreePath(root, '/w/repos/app/src/a.ts'), false, 'write to the source clone');
check(isTaskWorktreePath(root, '/w/repos/app/.claude/settings.json'), false, 'write to a repo .claude file');
check(isTaskWorktreePath(root, '/w/repos/.claude/worktrees/x/f'), false, 'missing repo segment');
check(isTaskWorktreePath(root, '/w/repos/app/.claude/worktrees'), false, 'the worktrees dir itself');
check(isTaskWorktreePath(root, '/w/work-sessions/alpha/workspace/f.md'), false, 'a path under a leftover work-sessions folder');
check(isTaskWorktreePath(root, '/w/workspace-context/notes.md'), false, 'context write');
check(isTaskWorktreePath(root, '/elsewhere/repos/app/.claude/worktrees/x/f'), false, 'outside the given root');
check(isTaskWorktreePath(root, ''), false, 'empty path');
check(isTaskWorktreePath(root, null), false, 'null path');
check(isTaskWorktreePath('', '/w/repos/app/.claude/worktrees/x/f'), false, 'empty root');

// `..` is folded before the path is judged, so a climb cannot pose as a
// worktree path.
check(isTaskWorktreePath(root, '/w/repos/app/.claude/worktrees/x/../../../src/a.ts'), false, '.. climbs out of the worktree');
check(isTaskWorktreePath(root, '/w/repos/../secret.txt'), false, '.. right after repos');

// The workspace repo's own task worktrees: {root}/.claude/worktrees/{slug}/
// (gh:146) — same carve-out as project worktrees, one level up.
check(isTaskWorktreePath(root, '/w/.claude/worktrees/feature-x/src/a.ts'), true, 'file inside a workspace task worktree');
check(isTaskWorktreePath(root, '/w/.claude/worktrees/feature-x'), true, 'the workspace worktree directory itself');
check(isTaskWorktreePath(root, '/w/.claude/worktrees'), false, 'the workspace worktrees dir itself');
check(isTaskWorktreePath(root, '/w/.claude'), false, '.claude itself');
check(isTaskWorktreePath(root, '/w/.claude/rules/x.md'), false, 'a .claude path outside worktrees');
check(isTaskWorktreePath(root, '/w/.claude/skills/ulysses/hooks/hook.mjs'), false, 'a plugin hook file still warnable');
check(isTaskWorktreePath(root, '/w'), false, 'the root itself');
check(isTaskWorktreePath(root, '/w/.claude/worktrees/x/../../../secret.txt'), false, '.. climbs out of the workspace worktree');

// A relative path is never inside an absolute root.
check(isTaskWorktreePath(root, 'repos/app/.claude/worktrees/x/f'), false, 'a relative path is not blind-matched');

// Windows spellings: backslashes, and a drive letter in either case.
check(isTaskWorktreePath('C:\\w', 'c:\\w\\repos\\app\\.claude\\worktrees\\x\\f'), true, 'a Windows worktree path, drive case aside');
check(isTaskWorktreePath('C:/w', 'C:/w/repos/app/src/a.ts'), false, 'a Windows source clone');

// === A chat rooted in a task worktree ===
check(rootIsTaskWorktree('/w/.claude/worktrees/chore-y'), true, 'a workspace task worktree as the root');
check(rootIsTaskWorktree('/w/repos/app/.claude/worktrees/feature-x'), true, 'a project task worktree as the root');
check(rootIsTaskWorktree('C:\\w\\.claude\\worktrees\\chore-y'), true, 'and spelled the Windows way');
check(rootIsTaskWorktree('/w/.claude/worktrees'), false, 'the worktrees folder itself is not one');
check(rootIsTaskWorktree('/w'), false, 'the launcher is not one');

// === Paths the launcher guards ===
const scratch = '/w/workspace-scratchpad';
check(isLauncherPath(root, '/w/repos/app/src/a.ts', scratch), true, 'a source clone is guarded');
check(isLauncherPath(root, '/w/workspace-context/shared/x.md', scratch), true, 'team context is guarded');
check(isLauncherPath(root, '/w/.claude/rules/x.md', scratch), true, '.claude/ is guarded');
check(isLauncherPath(root, '/w/work-sessions/old/f', scratch), true, 'leftover sessions are guarded');
check(isLauncherPath(root, '/w/repos/app/.claude/worktrees/x/a.ts', scratch), false, 'a project task worktree is not');
check(isLauncherPath(root, '/w/.claude/worktrees/x/a.ts', scratch), false, 'a workspace task worktree is not');
check(isLauncherPath(root, '/w/workspace-scratchpad/chats/a.md', scratch), false, 'the scratchpad is not');
check(isLauncherPath(root, '/w/workspace-context/scratch/a.md', '/w/workspace-context/scratch'), false, 'a configured scratchpad inside a guarded folder is not');
check(isLauncherPath(root, '/w/repos/app/local-only-notes.md', scratch), false, 'a local-only file is not');
check(isLauncherPath(root, '/w/.workspace-update/.claude/rules/a.md', scratch), false, 'a staged update payload is not');
check(isLauncherPath(root, '/w/README.md', scratch), false, 'an unguarded top-level file is not');
check(isLauncherPath(root, '/w', scratch), false, 'the root itself is not');
check(isLauncherPath(root, '/elsewhere/repos/app/a.ts', scratch), false, 'a path outside the workspace is not');
check(isLauncherPath(root, '', scratch), false, 'an empty path is not');
check(isLauncherPath(root, '/w/repos/app/a.ts', ''), true, 'with no scratchpad named, nothing is carved out as one');

// === Repositories a git write changes ===
check(launcherRepo(root, '/w/repos/app', scratch), 'clone', 'a source clone');
check(launcherRepo(root, '/w/repos/app/src', scratch), 'clone', 'a folder inside a source clone');
check(launcherRepo(root, '/w/repos', scratch), null, 'the repos folder itself is no repository');
check(launcherRepo(root, '/w', scratch), 'launcher', 'the launcher');
check(launcherRepo(root, '/w/workspace-context', scratch), 'launcher', 'a launcher subfolder');
check(launcherRepo(root, '/w/repos/app/.claude/worktrees/x', scratch), null, 'a project task worktree');
check(launcherRepo(root, '/w/.claude/worktrees/x/sub', scratch), null, 'inside a workspace task worktree');
check(launcherRepo(root, '/w/workspace-scratchpad/tmp', scratch), null, 'the scratchpad');
check(launcherRepo(root, '/w/.workspace-update', scratch), null, 'a staged update payload');
check(launcherRepo(root, '/elsewhere', scratch), null, 'a repository outside the workspace');

console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
