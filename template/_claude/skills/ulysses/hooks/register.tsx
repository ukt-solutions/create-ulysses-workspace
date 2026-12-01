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
// workspace-update-check, before every tool call. A payload staged in
// .workspace-update/ is announced to the model with the MANDATORY text the
// SessionStart command hook gives (_update-notice.mjs builds both), and to the
// person on this plugin's status line until the payload is gone.
//
// bash-output-advisory, before every Bash call. A command likely to flood the
// context (_noisy-bash.mjs says which) gets a one-line hint to scope it. The
// hint is for the model alone, so it raises no toast.
//
// The module has no Node built-ins: files are read through $.fs, paths are
// forward-slash strings (_paths.mjs), and symlinks are resolved with
// $.fs.stat({ resolve: true }). Every hook here is advisory: a failure lets
// the call through, and nothing is denied.
import type { EngineInterface, Register } from 'claude-code'

import { detectNoisyPattern } from './_noisy-bash.mjs'
import { fold, inside, joinPath } from './_paths.mjs'
import { chatStartedAt, updateNotice } from './_update-notice.mjs'

const GUARDED = ['repos', 'workspace-context', '.claude', 'work-sessions']
const WARNING =
  "You're on main. All work should happen in a task worktree — repos/{repo}/.claude/worktrees/{slug}/, or .claude/worktrees/{slug}/ for the workspace repo itself. Run /start-work to start a task."
const TOAST = 'Writing on the launcher, outside a task worktree. Run /start-work to start a task.'
const UPDATE_STATUS = 'Workspace update pending — run /workspace-update'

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

/**
 * Whether workspace.json at the session's project root lists `name` in
 * disabledHooks — the root and the file the command hooks read the switch
 * from. Anything but a list switches nothing off.
 */
async function disabledAtRoot($: EngineInterface, name: string): Promise<boolean> {
  const disabled = (await readConfig($, fold(await $.session.root())))?.workspace?.disabledHooks
  return Array.isArray(disabled) && disabled.includes(name)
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

/** A JSON file's contents, or null when it is absent or does not parse. */
async function readJson($: EngineInterface, file: string): Promise<unknown> {
  try {
    return JSON.parse(await $.fs.read(file))
  } catch {
    return null
  }
}

/** When this chat began, from the head of its transcript; NaN when unknown. */
async function chatStart($: EngineInterface): Promise<number> {
  const { transcriptPath } = await $.session.info()
  if (!transcriptPath) return NaN
  const head = await $.fs.read(transcriptPath, { length: 65536 }).catch(() => '')
  return chatStartedAt(head)
}

/**
 * The notice for a payload staged at the project root, or null when none is
 * pending or the hook is off. The status line follows: set while the notice
 * stands, cleared otherwise. The root is the session's own, as the command
 * hook's CLAUDE_PROJECT_DIR is: a payload is staged there before any
 * workspace.json exists.
 */
async function pendingUpdate($: EngineInterface): Promise<string | null> {
  const root = fold(await $.session.root())
  const notice = await (async () => {
    if (!(await $.fs.exists(`${root}/.workspace-update`))) return null
    const config = await readConfig($, root)
    const disabled = config?.workspace?.disabledHooks
    if (Array.isArray(disabled) && disabled.includes('workspace-update-check')) return null
    const manifest = await readJson($, `${root}/.workspace-update/.manifest.json`)
    return updateNotice({ manifest, config, chatStartedAt: await chatStart($) })
  })()
  $.ui.status(notice === null ? undefined : UPDATE_STATUS)
  return notice
}

/** The advisory for a Bash command likely to flood the context, or null when it is scoped or the check is off. */
async function bashAdvisory($: EngineInterface, command: string): Promise<string | null> {
  const advisory = detectNoisyPattern(command.trim())
  if (advisory === null || (await disabledAtRoot($, 'bash-output-advisory'))) return null
  return `Bash advisory: ${advisory} Consider scoping the command (path, filter, or pipe to head/tail/grep) before running.`
}

// The engine takes one tool.call hook per module without a matcher, so the
// checks share it. Each fails on its own — a check that throws says nothing —
// and the tool runs exactly once, after them.
export const register: Register = on => {
  on('tool.call', async ($, e, next) => {
    const update = await pendingUpdate($).catch(() => null)
    const write = e.tool === 'Edit' || e.tool === 'Write' ? await judgeWrite($, e.file_path).catch(() => null) : null
    const advisory = e.tool === 'Bash' ? await bashAdvisory($, e.command ?? '').catch(() => null) : null
    const notes = [update, write, advisory].filter((n): n is string => n !== null)
    if (notes.length === 0) return next(e)

    if (write !== null) $.ui.toast(TOAST)
    const ran = await next(e)
    if (ran.deny !== undefined) return ran
    return { ...ran, context: [...(ran.context ?? []), ...notes] }
  }).catch(($, e, next) => next(e)) // advisory: a hook that fails before the tool runs lets the call through
}
