#!/usr/bin/env node
// PreToolUse hook — enforce workspace root write restrictions.
//
// Layout paths:
//   Bare clone:         repos/{repo}/  (at workspace root)
//   Task worktree:      repos/{repo}/.claude/worktrees/{slug}/  (gh:132)
//   Workspace task worktree: {root}/.claude/worktrees/{slug}/  (gh:146)
//   Leftover session worktree: {root}/{sessionsDir}/{name}/workspace/ — a
//       checkout the session lifecycle of earlier template versions left
//       behind. Run from inside one, the warning says where that checkout
//       should go: /migrate-sessions, from the launcher.
import { join, basename, resolve, relative, sep, isAbsolute, dirname } from 'path';
import { realpathSync } from 'fs';
import { fileURLToPath } from 'url';
import {
  getWorkspaceRoot,
  isHookDisabled,
  readStdin,
  respond,
  readJSON,
  getWorkspacePaths,
} from './_utils.mjs';
import { bashWrites } from './_bash-writes.mjs';
import { launcherOnDefaultBranch } from './_launcher-branch.mjs';

// .native resolves Windows 8.3 short names; the plain fallback covers
// filesystems where the native binding is unavailable.
function realPath(p) {
  try { return realpathSync.native(p); } catch { /* fall through */ }
  try { return realpathSync(p); } catch { /* fall through */ }
  return resolve(p);
}

// Realpaths BOTH sides: Node resolves the module URL through symlinks
// (import.meta.url is the real path) while argv[1] stays exactly as the
// host passed it — a bare comparison silently disables the hook whenever
// the hook is reached through a symlinked workspace.
function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realPath(fileURLToPath(metaUrl)) === realPath(process.argv[1]);
  } catch { return false; }
}

// realpath the deepest existing ancestor and reattach the missing tail:
// the file being written may not exist yet, but the worktree directory it
// lands in does. When no ancestor exists at all, no symlink can be in
// play, so the resolved input is returned as-is.
function realPathDeepest(p) {
  let cur = p;
  const tail = [];
  for (;;) {
    try { return join(realpathSync.native(cur), ...tail); } catch { /* climb */ }
    const parent = dirname(cur);
    if (parent === cur) return resolve(p);
    tail.unshift(basename(cur));
    cur = parent;
  }
}

// relative() output is "inside" when it is a plain descent — not '', '..',
// a '..'-prefixed climb, or a cross-volume absolute path (Windows drives).
function isDescent(rel) {
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * True when filePath sits inside repos/{repo}/.claude/worktrees/{slug}/ —
 * the task model's project work area (gh:132) — or inside
 * {root}/.claude/worktrees/{slug}/, the workspace repo's own task
 * worktrees (gh:146). Task chats run at the workspace root and edit there
 * by design, so these writes are legitimate and must not trip the "you're
 * on main" repo/template warnings. The worktrees directory itself and any
 * other {root}/.claude/... path stay warnable.
 *
 * Pure path arithmetic (realpath + relative + segment split), so it is
 * sep-safe on Windows, symlink-safe on macOS, and never stats the file
 * itself.
 */
export function isTaskWorktreeWrite(root, filePath) {
  if (!root || !filePath) return false;
  const rootReal = realPath(resolve(root));
  const fileReal = realPathDeepest(resolve(filePath));

  // The workspace repo's own worktrees: {root}/.claude/worktrees/{slug}/…
  const relRoot = relative(rootReal, fileReal);
  if (isDescent(relRoot)) {
    const rootParts = relRoot.split(sep);
    if (rootParts.length >= 3 && rootParts[0] === '.claude' && rootParts[1] === 'worktrees') return true;
  }

  // Project worktrees: repos/{repo}/.claude/worktrees/{slug}/…
  const rel = relative(realPath(join(rootReal, 'repos')), fileReal);
  if (!isDescent(rel)) return false;
  const parts = rel.split(sep);
  return parts.length >= 4 && parts[1] === '.claude' && parts[2] === 'worktrees';
}

// The folders of the launcher that work does not belong in: the source
// clones, team knowledge, the template's own files, and leftover sessions.
const GUARDED = ['repos', 'workspace-context', '.claude', 'work-sessions'];

/**
 * True when writing `filePath` would change the launcher where work does not
 * belong: inside one of the GUARDED folders of `root`, and not in a task
 * worktree, the scratchpad, a staged update payload or a local-only file.
 * A path outside the workspace is not the launcher's to guard.
 */
export function isLauncherWrite(root, filePath, scratchpadDir = join(root, 'workspace-scratchpad')) {
  if (!root || !filePath) return false;
  const rootReal = realPath(resolve(root));
  const fileReal = realPathDeepest(resolve(filePath));
  const rel = relative(rootReal, fileReal);
  if (!isDescent(rel)) return false;
  if (basename(fileReal).startsWith('local-only-')) return false;
  if (isTaskWorktreeWrite(root, filePath)) return false;
  const scratch = relative(rootReal, realPathDeepest(resolve(scratchpadDir)));
  if (rel === scratch || rel.startsWith(scratch + sep)) return false;
  const top = rel.split(sep)[0];
  if (top === '.workspace-update') return false;
  return GUARDED.includes(top);
}

// True when `root` is itself a task worktree: a chat launched inside one on
// purpose, for isolated repo-only work. Its writes are the task's.
function rootIsTaskWorktree(root) {
  return realPath(resolve(root)).split(sep).some((part, i, all) => part === 'worktrees' && all[i - 1] === '.claude' && i < all.length - 1);
}

/**
 * True when a git command changing `repoDir` changes a checkout that stays
 * on its default branch: a source clone under repos/, or the launcher —
 * any folder of the workspace repo that is not a task worktree, the
 * scratchpad or a staged update — when the launcher is on its default branch
 * with an origin. Anything outside the workspace is fine.
 */
export function isLauncherRepo(root, repoDir, scratchpadDir = join(root, 'workspace-scratchpad')) {
  const rootReal = realPath(resolve(root));
  const repoReal = realPathDeepest(resolve(repoDir));
  const rel = relative(rootReal, repoReal);
  if (repoReal !== rootReal && !isDescent(rel)) return false;
  if (isTaskWorktreeWrite(root, join(repoDir, '.probe'))) return false;
  const top = rel.split(sep)[0];
  const scratch = relative(rootReal, realPathDeepest(resolve(scratchpadDir)));
  if (rel !== '' && (rel === scratch || rel.startsWith(scratch + sep) || top === '.workspace-update')) return false;
  if (top === 'repos') return rel.split(sep).length >= 2;
  return launcherOnDefaultBranch(root);
}

/**
 * The launcher of a leftover session worktree, or null when {root} is not
 * one. A worktree that the session lifecycle of earlier template versions
 * left behind sits inside the launcher's sessions directory,
 * {launcher}/{sessionsDir}/{name}/workspace, so the launcher is the nearest
 * ancestor whose workspace.json names a sessions directory containing {root}.
 *
 * The worktree carries its own copy of workspace.json, but that names a
 * sessions directory inside the worktree, which cannot contain the worktree
 * itself, so it is passed over. Read from the filesystem alone — no git — and
 * only when a warning is due, since the common path never needs it. Both
 * sides are compared as real paths, through the deepest existing ancestor,
 * so a symlinked temp directory or a path that does not exist yet resolves
 * the same way as one that does.
 */
export function leftoverSessionLauncher(root) {
  const rootReal = realPathDeepest(resolve(root));
  let dir = resolve(root);
  for (let depth = 0; depth < 16; depth += 1) {
    if (readJSON(join(dir, 'workspace.json'))) {
      const sessionsDir = getWorkspacePaths(dir).workSessionsDir;
      if (isDescent(relative(realPathDeepest(sessionsDir), rootReal))) return { launcher: dir, sessionsDir };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

async function main() {
  const root = getWorkspaceRoot();
  if (isHookDisabled(root, 'repo-write-detection')) process.exit(0);
  const input = await readStdin();
  const toolName = input.tool_name || '';

  if (!['Bash', 'Edit', 'Write'].includes(toolName)) {
    respond();
    process.exit(0);
  }

  const toolInput = input.tool_input || {};
  const { scratchpadDir } = getWorkspacePaths(root);

  // Edit and Write are judged by the file they write. A Bash command by what
  // it writes and which repositories its git commands change (gh:245) —
  // never by the paths it merely mentions, which warned on reads, heredoc
  // text and script paths once these warnings reached the model.
  let warn;
  if (rootIsTaskWorktree(root)) {
    warn = false;
  } else if (toolName === 'Bash') {
    const { paths, repos } = bashWrites(toolInput.command || '', input.cwd || root);
    warn = paths.some((p) => isLauncherWrite(root, p, scratchpadDir)) || repos.some((r) => isLauncherRepo(root, r, scratchpadDir));
  } else {
    warn = [toolInput.file_path, toolInput.path].filter(Boolean)
      .some((p) => isLauncherWrite(root, resolve(input.cwd || root, p), scratchpadDir));
  }

  if (warn) {
    let warning = "You're on main. All work should happen in a task worktree — repos/{repo}/.claude/worktrees/{slug}/, or .claude/worktrees/{slug}/ for the workspace repo itself. If this chat's open task now needs this repo, add the repo to that task, on the task's branch (/start-work, \"Add a repo to a running task\"), so /complete-work lands them together. Otherwise run /start-work to start a task.";
    // A chat opened inside a worktree the old session lifecycle left behind
    // has no task for /start-work to resume or /complete-work to finish from
    // here: detection says none, and the skills stop at "No active task".
    // This is where the chat learns what to do with the checkout instead.
    const leftover = leftoverSessionLauncher(root);
    if (leftover) {
      const where = relative(leftover.launcher, leftover.sessionsDir).split(sep).join('/');
      warning += `\nThis checkout is a session worktree from the old session lifecycle, inside ${where}/. No skill resumes or completes a session now — run /migrate-sessions from the workspace root: ${leftover.launcher}`;
    }
    respond(warning, 'PreToolUse');
    process.exit(0);
  }

  respond();
}

if (isMainModule(import.meta.url)) {
  await main();
}
