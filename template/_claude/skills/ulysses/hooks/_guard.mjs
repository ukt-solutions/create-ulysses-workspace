// The launcher judgement of repo-write-detection, shared by the hooks module's
// Edit, Write and Bash checks (register.tsx). Pure path arithmetic over
// strings the module has already resolved to real paths: no imports beyond
// _paths.mjs, so the module's sandbox can load it and Node's tests run it as
// it is.
//
// The launcher stays on its default branch, so work does not belong in its
// source clones, its team context, its .claude/ or its leftover sessions. It
// belongs in a task worktree — repos/{repo}/.claude/worktrees/{slug}/ for a
// project repo (gh:132), .claude/worktrees/{slug}/ for the workspace repo
// itself (gh:146).

import { fold, inside } from './_paths.mjs';

const GUARDED = ['repos', 'workspace-context', '.claude', 'work-sessions'];

/** The path of `file` under `root`, split into its parts; null outside it or for an empty input. */
function partsUnder(root, file) {
  if (!root || !file) return null;
  const rel = inside(root, file);
  return rel === null ? null : rel === '' ? [] : rel.split('/');
}

/** True for a path inside a task worktree of `root`, or the worktree's own folder. */
export function isTaskWorktreePath(root, file) {
  const parts = partsUnder(root, file);
  if (parts === null) return false;
  if (parts.length >= 3 && parts[0] === '.claude' && parts[1] === 'worktrees') return true;
  return parts.length >= 5 && parts[0] === 'repos' && parts[2] === '.claude' && parts[3] === 'worktrees';
}

/** True when `root` is itself a task worktree: a chat launched in one on purpose, whose writes are the task's. */
export function rootIsTaskWorktree(root) {
  return /\/\.claude\/worktrees\/[^/]+/.test(fold(root));
}

/** True when the scratchpad `scratch` is or contains `file`. No scratchpad contains nothing: an empty one would fold to `/`. */
function inScratchpad(scratch, file) {
  return !!scratch && inside(scratch, file) !== null;
}

/**
 * True when writing `file` changes a guarded folder of the launcher at
 * `root`: not a task worktree, the scratchpad, a staged update payload or a
 * local-only file, and not anything outside the workspace.
 */
export function isLauncherPath(root, file, scratch) {
  const parts = partsUnder(root, file);
  if (parts === null || parts.length === 0) return false;
  if (parts[parts.length - 1].startsWith('local-only-')) return false;
  if (isTaskWorktreePath(root, file)) return false;
  if (inScratchpad(scratch, file)) return false;
  if (parts[0] === '.workspace-update') return false;
  return GUARDED.includes(parts[0]);
}

/**
 * What a git write in `repo` changes: 'clone' for a source clone under
 * repos/, which stays on its default branch; 'launcher' for any other folder
 * of the workspace repo, which counts only while the launcher sits on its
 * default branch with an origin (the caller asks git); null for a task
 * worktree, the scratchpad, a staged update, or a repository outside the
 * workspace.
 */
export function launcherRepo(root, repo, scratch) {
  const parts = partsUnder(root, repo);
  if (parts === null) return null;
  if (isTaskWorktreePath(root, `${fold(repo)}/.probe`)) return null;
  if (parts.length > 0 && (inScratchpad(scratch, repo) || parts[0] === '.workspace-update')) return null;
  if (parts[0] === 'repos') return parts.length >= 2 ? 'clone' : null;
  return 'launcher';
}
