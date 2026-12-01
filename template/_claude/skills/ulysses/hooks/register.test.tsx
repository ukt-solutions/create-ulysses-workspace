// The hooks module against a fake workspace, run by `claude plugin test`.
// The test kit puts nothing beneath $.fs or $.session, so the hooks below
// stand in for the disk and the session.
import { expect, test } from 'claude-code/testing'
import type { FsStat, On } from 'claude-code'

const WARNING =
  "You're on main. All work should happen in a task worktree — repos/{repo}/.claude/worktrees/{slug}/, or .claude/worktrees/{slug}/ for the workspace repo itself. Run /start-work to start a task."

type World = {
  /** The session's project root ($.session.root), as the host spells it. */
  root?: string
  /** The session's working directory ($.session.cwd); defaults to root. */
  cwd?: string
  /** Files by real path; replaces the default workspace when given. */
  files?: Record<string, string>
  /** Directories by real path; replaces the default workspace when given. */
  dirs?: string[]
  /** Symlinks: a path prefix and the real prefix it leads to. */
  links?: Record<string, string>
  disabledHooks?: string[]
  /** Every fs call throws, as a disk that has gone away would. */
  failFs?: boolean
}

/** A workspace at `base`: a source clone with a task worktree, team context and the scratchpad. */
function workspaceAt(base: string, workspaceJson: string) {
  return {
    files: { [`${base}/workspace.json`]: workspaceJson },
    dirs: [
      base,
      `${base}/repos/app`,
      `${base}/repos/app/src`,
      `${base}/repos/app/.claude/worktrees/feature-x`,
      `${base}/workspace-context`,
      `${base}/workspace-scratchpad`,
      `${base}/workspace-scratchpad/chats`,
    ],
  }
}

function world(on: On, opts: World = {}) {
  const root = opts.root ?? '/ws'
  const fallback = workspaceAt('/ws', JSON.stringify({ workspace: { disabledHooks: opts.disabledHooks ?? [] } }))
  const files = opts.files ?? fallback.files
  const dirs = opts.dirs ?? fallback.dirs
  const links = opts.links ?? {}
  // The engine hands the hooks a path resolved for the host it runs on. A
  // drive path is absolute only on Windows: elsewhere it arrives resolved
  // against the plugin's folder, so the fake disk takes the drive path back
  // out. A POSIX path is drive-relative on Windows and arrives on the current
  // drive (D:\ws), so a POSIX-rooted world drops that drive again. Either way
  // the fixture's own spelling is what is looked up.
  const posixWorld = !/^[A-Za-z]:/.test(root)
  const host = (p: string) => {
    const slashed = p.replace(/\\/g, '/').replace(/^.*\/(?=[A-Za-z]:\/)/, '')
    return posixWorld ? slashed.replace(/^[A-Za-z]:(?=\/)/, '') : slashed
  }
  const real = (raw: string) => {
    if (opts.failFs) throw new Error('disk gone')
    const p = host(raw)
    for (const [from, to] of Object.entries(links)) {
      if (p === from || p.startsWith(`${from}/`)) return to + p.slice(from.length)
    }
    return p
  }
  const toasts: string[] = []

  on('session.root', () => ({ value: root }))
  on('session.cwd', () => ({ value: opts.cwd ?? root }))
  on('fs.exists', (_, e) => ({ value: real(e.path) in files || dirs.includes(real(e.path)) }))
  on('fs.read', (_, e) => {
    const text = files[real(e.path)]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('fs.stat', (_, e) => {
    const r = real(e.path)
    const exists = r in files || dirs.includes(r)
    if (!exists) throw new Error(`ENOENT ${e.path}`)
    const stat: FsStat = { kind: r in files ? 'file' : 'dir', size: 1, mtimeMs: 0, isLink: r !== host(e.path), ...(e.resolve ? { realPath: r } : {}) }
    return { value: stat }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  // The tool itself: answers every call without touching anything.
  on('tool.call', () => ({ result: undefined as never, text: 'ok' }))

  return { toasts }
}

const edit = (file_path: string) => ({ tool: 'Edit' as const, file_path, old_string: 'a', new_string: 'b' })
const write = (file_path: string) => ({ tool: 'Write' as const, file_path, content: 'x' })

test('an edit in a source clone warns the person, and the model with the command hook’s exact text', async ($, on) => {
  const { toasts } = world(on)
  const ran = await $.tool.call(edit('/ws/repos/app/src/a.ts'))

  expect(toasts).toHaveLength(1)
  expect(ran.context).toEqual([WARNING])
})

test('a write into team context warns too', async ($, on) => {
  const { toasts } = world(on)
  const ran = await $.tool.call(write('/ws/workspace-context/shared/notes.md'))

  expect(toasts).toHaveLength(1)
  expect(ran.context).toEqual([WARNING])
})

test('a relative path is judged from the session cwd', async ($, on) => {
  const { toasts } = world(on, { cwd: '/ws/repos/app' })
  await $.tool.call(edit('src/a.ts'))

  expect(toasts).toHaveLength(1)
})

test('task worktrees, the scratchpad, local-only files and paths outside pass quietly', async ($, on) => {
  const { toasts } = world(on)
  for (const p of [
    '/ws/repos/app/.claude/worktrees/feature-x/src/a.ts',
    '/ws/.claude/worktrees/chore-y/workspace-context/a.md',
    '/ws/workspace-scratchpad/chats/demo/plan.md',
    '/ws/repos/app/local-only-notes.md',
    '/ws/.workspace-update/.claude/rules/a.md',
    '/ws/README.md',
    '/elsewhere/file.txt',
  ]) {
    const ran = await $.tool.call(edit(p))
    expect(ran.context ?? []).toHaveLength(0)
  }

  expect(toasts).toHaveLength(0)
})

test('a workspace reached through a symlink is still guarded', async ($, on) => {
  const { toasts } = world(on, { root: '/link', links: { '/link': '/ws' } })
  await $.tool.call(edit('/link/repos/app/src/a.ts'))

  expect(toasts).toHaveLength(1)
})

test('disabledHooks turns the guard off', async ($, on) => {
  const { toasts } = world(on, { disabledHooks: ['repo-write-detection'] })
  const ran = await $.tool.call(edit('/ws/repos/app/src/a.ts'))

  expect(toasts).toHaveLength(0)
  expect(ran.context ?? []).toHaveLength(0)
})

test('other tools pass untouched', async ($, on) => {
  const { toasts } = world(on)
  await $.tool.call({ tool: 'Read' as const, file_path: '/ws/repos/app/src/a.ts' })

  expect(toasts).toHaveLength(0)
})

test('a Windows workspace (C:\\ws, cwd c:/ws) warns on a source clone and passes a task worktree', async ($, on) => {
  const ws = workspaceAt('C:/ws', JSON.stringify({ workspace: {} }))
  const { toasts } = world(on, { root: 'c:/ws', files: ws.files, dirs: ws.dirs })

  const warned = await $.tool.call(edit('C:\\ws\\repos\\app\\src\\a.ts'))
  expect(warned.context).toEqual([WARNING])

  const passed = await $.tool.call(edit('C:\\ws\\repos\\app\\.claude\\worktrees\\feature-x\\a.ts'))
  expect(passed.context ?? []).toHaveLength(0)

  // Another spelling of the same drive and folder: still the workspace.
  const caseless = await $.tool.call(edit('c:/WS/repos/app/src/b.ts'))
  expect(caseless.context).toEqual([WARNING])

  expect(toasts).toHaveLength(2)
})

test('no workspace.json at or above the project root: no toast, no context', async ($, on) => {
  const { toasts } = world(on, { root: '/plain', files: {}, dirs: ['/plain', '/plain/repos', '/plain/repos/app'] })
  const ran = await $.tool.call(edit('/plain/repos/app/a.ts'))

  expect(toasts).toHaveLength(0)
  expect(ran.context ?? []).toHaveLength(0)
})

test('a malformed workspace.json: the guard still judges, with the default scratchpad and nothing disabled', async ($, on) => {
  const ws = workspaceAt('/ws', '{ not json')
  const { toasts } = world(on, { files: ws.files, dirs: ws.dirs })

  const warned = await $.tool.call(edit('/ws/repos/app/src/a.ts'))
  expect(warned.context).toEqual([WARNING])

  const scratch = await $.tool.call(edit('/ws/workspace-scratchpad/chats/demo/plan.md'))
  expect(scratch.context ?? []).toHaveLength(0)

  expect(toasts).toHaveLength(1)
})

test('a workspace.json that parses to null is treated as malformed, not as a failure', async ($, on) => {
  const ws = workspaceAt('/ws', 'null')
  const { toasts } = world(on, { files: ws.files, dirs: ws.dirs })
  await $.tool.call(edit('/ws/repos/app/src/a.ts'))

  expect(toasts).toHaveLength(1)
})

test('a configured scratchpadDir is honoured', async ($, on) => {
  const ws = workspaceAt('/ws', JSON.stringify({ workspace: { scratchpadDir: 'workspace-context/scratch' } }))
  const { toasts } = world(on, { files: ws.files, dirs: [...ws.dirs, '/ws/workspace-context/scratch'] })
  const ran = await $.tool.call(edit('/ws/workspace-context/scratch/notes.md'))

  expect(toasts).toHaveLength(0)
  expect(ran.context ?? []).toHaveLength(0)
})

test('a chat launched inside a task worktree writes there freely', async ($, on) => {
  const ws = workspaceAt('/ws/.claude/worktrees/chore-y', JSON.stringify({ workspace: {} }))
  const { toasts } = world(on, { root: '/ws/.claude/worktrees/chore-y', files: ws.files, dirs: ws.dirs })
  await $.tool.call(edit('/ws/.claude/worktrees/chore-y/repos/app/src/a.ts'))

  expect(toasts).toHaveLength(0)
})

test('a chat in a leftover session worktree is told to run /migrate-sessions from the launcher', async ($, on) => {
  const launcher = workspaceAt('/ws', JSON.stringify({ workspace: {} }))
  const session = workspaceAt('/ws/work-sessions/old/workspace', JSON.stringify({ workspace: {} }))
  const { toasts } = world(on, {
    root: '/ws/work-sessions/old/workspace',
    files: { ...launcher.files, ...session.files },
    dirs: [...launcher.dirs, '/ws/work-sessions', '/ws/work-sessions/old', ...session.dirs],
  })
  const ran = await $.tool.call(edit('/ws/work-sessions/old/workspace/workspace-context/a.md'))

  expect(toasts).toHaveLength(1)
  expect(ran.context).toEqual([
    `${WARNING}\nThis checkout is a session worktree from the old session lifecycle, inside work-sessions/. No skill resumes or completes a session now — run /migrate-sessions from the workspace root: /ws`,
  ])
})

test('a failing check lets the call through without a warning', async ($, on) => {
  const { toasts } = world(on, { failFs: true })
  const ran = await $.tool.call(edit('/ws/repos/app/src/a.ts'))

  expect(ran.text).toBe('ok')
  expect(ran.context ?? []).toHaveLength(0)
  expect(toasts).toHaveLength(0)
})
