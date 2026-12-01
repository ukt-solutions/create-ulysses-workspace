// The ulysses hooks module: the plugin's function hooks, run in-process by
// Claude Code from 2.1.331 on, beside the command hooks hooks.json still
// registers. A hook ported here is named in _function-hooks.mjs, so the audits
// that count hooks and check workspace.disabledHooks know it.
//
// repo-write-detection, for Edit and Write. A write into the launcher's
// guarded folders — the source clones, team context, .claude/, leftover
// sessions — belongs in a task worktree. The person is told with a toast and
// the model with the warning text the command hook gave. The Bash half stays
// a command hook (hooks.json matches it to Bash alone) until its parser is
// ported off node:*.
//
// The module has no Node built-ins: files are read through $.fs, paths are
// forward-slash strings (_paths.mjs), and symlinks are resolved with
// $.fs.stat({ resolve: true }). Every hook here is advisory: a failure lets
// the call through, and nothing is denied.
import type { EngineInterface, Register } from 'claude-code'

import { fold, inside, joinPath } from './_paths.mjs'

const GUARDED = ['repos', 'workspace-context', '.claude', 'work-sessions']
const WARNING =
  "You're on main. All work should happen in a task worktree — repos/{repo}/.claude/worktrees/{slug}/, or .claude/worktrees/{slug}/ for the workspace repo itself. Run /start-work to start a task."
const TOAST = 'Writing on the launcher, outside a task worktree. Run /start-work to start a task.'

type Workspace = { root: string; scratchpad: string; disabledHooks: string[] }
type WorkspaceConfig = { workspace?: { scratchpadDir?: unknown; workSessionsDir?: unknown; disabledHooks?: unknown } }

/** A configured directory name, or the default for an absent, empty or non-string one — as _utils.mjs reads it. */
function dirName(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback
}

/** workspace.json in `dir`: absent is null, present but unreadable is {}, so the defaults apply. */
async function readConfig($: EngineInterface, dir: string): Promise<WorkspaceConfig | null> {
  const file = `${dir}/workspace.json`
  if (!(await $.fs.exists(file))) return null
  try {
    const parsed: unknown = JSON.parse(await $.fs.read(file))
    return parsed !== null && typeof parsed === 'object' ? (parsed as WorkspaceConfig) : {}
  } catch {
    return {}
  }
}

function parentOf(dir: string): string | null {
  const cut = dir.lastIndexOf('/')
  return cut <= 0 ? null : dir.slice(0, cut)
}

/** Resolve symlinks through the deepest existing ancestor; the tail need not exist yet. */
export async function realPathDeepest($: EngineInterface, p: string): Promise<string> {
  let cur = fold(p)
  const tail: string[] = []
  for (;;) {
    const stat = await $.fs.stat(cur, { resolve: true }).catch(() => null)
    if (stat?.realPath) return fold([stat.realPath, ...tail].join('/'))
    const parent = parentOf(cur)
    if (parent === null) return fold(p)
    tail.unshift(cur.slice(parent.length + 1))
    cur = parent
  }
}

/** The workspace the session's project root is in: the nearest workspace.json at or above it. */
export async function findWorkspace($: EngineInterface): Promise<Workspace | null> {
  let dir: string | null = fold(await $.session.root())
  for (let depth = 0; dir !== null && depth < 16; depth += 1) {
    const config = await readConfig($, dir)
    if (config) {
      const disabled = config.workspace?.disabledHooks
      return {
        root: dir,
        scratchpad: joinPath(dir, dirName(config.workspace?.scratchpadDir, 'workspace-scratchpad')),
        disabledHooks: Array.isArray(disabled) ? disabled.filter((d): d is string => typeof d === 'string') : [],
      }
    }
    dir = parentOf(dir)
  }
  return null
}

/** True when writing `target` changes a guarded folder of the launcher, as repo-write-detection.mjs judges it. */
export async function isLauncherWrite($: EngineInterface, ws: Workspace, target: string): Promise<boolean> {
  const root = await realPathDeepest($, ws.root)
  // A chat launched inside a task worktree on purpose: its writes are the task's.
  if (/\/\.claude\/worktrees\/[^/]+/.test(root)) return false
  const rel = inside(root, await realPathDeepest($, target))
  if (rel === null || rel === '') return false
  const parts = rel.split('/')
  if ((parts[parts.length - 1] ?? '').startsWith('local-only-')) return false
  // Task worktrees: .claude/worktrees/{slug}/… and repos/{repo}/.claude/worktrees/{slug}/…
  if (parts.length >= 3 && parts[0] === '.claude' && parts[1] === 'worktrees') return false
  if (parts.length >= 5 && parts[0] === 'repos' && parts[2] === '.claude' && parts[3] === 'worktrees') return false
  const scratch = inside(root, await realPathDeepest($, ws.scratchpad))
  if (scratch !== null && scratch !== '' && (rel === scratch || rel.startsWith(`${scratch}/`))) return false
  if (parts[0] === '.workspace-update') return false
  return GUARDED.includes(parts[0] ?? '')
}

/**
 * The launcher of a leftover session worktree, or null when `root` is not
 * one: the nearest ancestor whose workspace.json names a sessions directory
 * that contains `root`. The worktree's own copy names a directory inside
 * itself, which cannot contain it, so it is passed over.
 */
async function leftoverSessionLauncher($: EngineInterface, root: string): Promise<{ launcher: string; sessionsDir: string } | null> {
  const rootReal = await realPathDeepest($, root)
  let dir: string | null = fold(root)
  for (let depth = 0; dir !== null && depth < 16; depth += 1) {
    const config = await readConfig($, dir)
    if (config) {
      const sessionsDir = joinPath(dir, dirName(config.workspace?.workSessionsDir, 'work-sessions'))
      const rel = inside(await realPathDeepest($, sessionsDir), rootReal)
      if (rel !== null && rel !== '') return { launcher: dir, sessionsDir }
    }
    dir = parentOf(dir)
  }
  return null
}

/** A folded path as the host spells it: backslashes on a Windows drive. */
const native = (p: string) => (/^[A-Z]:/.test(p) ? p.replace(/\//g, '\\') : p)

async function warning($: EngineInterface, ws: Workspace): Promise<string> {
  // A chat opened inside a worktree the old session lifecycle left behind has
  // no task to resume or complete; this is where it learns what to do instead.
  const leftover = await leftoverSessionLauncher($, ws.root)
  if (!leftover) return WARNING
  const where = inside(leftover.launcher, leftover.sessionsDir)
  return `${WARNING}\nThis checkout is a session worktree from the old session lifecycle, inside ${where}/. No skill resumes or completes a session now — run /migrate-sessions from the workspace root: ${native(leftover.launcher)}`
}

/** The warning for writing `filePath`, or null when the write is fine or the guard is off. */
async function judgeWrite($: EngineInterface, filePath: string): Promise<string | null> {
  const ws = await findWorkspace($)
  if (ws === null || ws.disabledHooks.includes('repo-write-detection')) return null
  const target = joinPath(await $.session.cwd(), filePath)
  return (await isLauncherWrite($, ws, target)) ? warning($, ws) : null
}

export const register: Register = on => {
  on('tool.call', async ($, e, next) => {
    if (e.tool !== 'Edit' && e.tool !== 'Write') return next(e)

    // Only the check may fail; the tool itself runs exactly once, below.
    const text = await judgeWrite($, e.file_path).catch(() => null)
    if (text === null) return next(e)

    $.ui.toast(TOAST)
    const ran = await next(e)
    if (ran.deny !== undefined) return ran
    return { ...ran, context: [...(ran.context ?? []), text] }
  }).catch(($, e, next) => next(e)) // advisory: a hook that fails before the tool runs lets the call through
}
