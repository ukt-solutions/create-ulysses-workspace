// The hooks module against a fake workspace, run by `claude plugin test`.
// The test kit puts nothing beneath $.fs or $.session, so the hooks below
// stand in for the disk and the session.
import { expect, mock, test, type Engine } from 'claude-code/testing'
import type { FsStat, On } from 'claude-code'

const WARNING =
  "You're on main. All work should happen in a task worktree — repos/{repo}/.claude/worktrees/{slug}/, or .claude/worktrees/{slug}/ for the workspace repo itself. If this chat's open task now needs this repo, add the repo to that task, on the task's branch (/start-work, \"Add a repo to a running task\"), so /complete-work lands them together. Otherwise run /start-work to start a task."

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
  /** The chat's transcript file ($.session.info().transcriptPath); its contents go in `files`. */
  transcriptPath?: string
  /** What git says about the launcher: an origin, the branch checked out, origin's HEAD. No origin by default. */
  git?: { origin?: boolean; head?: string; remoteHead?: string }
  /** HOME ($.env.get); '' for none. */
  home?: string
  /** This session's id ($.session.id), which the band matches a chat record by. */
  session?: string
  /** What `gh pr view` answers: its exit code and output. Exit 1, no PR, by default. `hold`, when given, is awaited first, as a slow gh would be. */
  gh?: { exitCode: number; stdout?: string; hold?: Promise<void> }
  /** What glab answers, by its arguments. Without it glab is not installed: running it throws. */
  glab?: (args: string[]) => { exitCode: number; stdout?: string; stderr?: string }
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
  const statuses: (string | undefined)[] = []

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
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('session.info', () => ({ value: { transcriptPath: opts.transcriptPath ?? '' } }))
  on('session.id', () => ({ value: opts.session ?? 'session-1' }))
  // The folder's own entries, files and folders, one level down.
  on('fs.list', (_, e) => {
    const dir = real(e.path)
    const names = new Map<string, 'file' | 'dir'>()
    for (const f of Object.keys(files)) if (f.startsWith(`${dir}/`) && !f.slice(dir.length + 1).includes('/')) names.set(f.slice(dir.length + 1), 'file')
    for (const d of dirs) if (d.startsWith(`${dir}/`) && !d.slice(dir.length + 1).includes('/')) names.set(d.slice(dir.length + 1), 'dir')
    return { value: [...names].map(([name, kind]) => ({ name, kind, size: 1, mtimeMs: 0, isLink: false })) }
  })
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? (opts.home ?? '/home/me') || undefined : undefined }))
  // git, as the launcher check asks it: `git -C <root> …`.
  const git = opts.git ?? {}
  const gitCalls: string[][] = []
  const glabCalls: string[][] = []
  const ghCalls: { argv: string[]; cwd: string | undefined; timeoutMs: number | undefined }[] = []
  on('process.run', async (_, e) => {
    if (e.argv[0] === 'gh') {
      ghCalls.push({ argv: [...e.argv], cwd: e.init?.cwd, timeoutMs: e.init?.timeoutMs })
      const gh = opts.gh ?? { exitCode: 1 }
      if (gh.hold) await gh.hold
      return { value: { exitCode: gh.exitCode, stdout: gh.stdout ?? '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[0] === 'glab') {
      const args = e.argv.slice(1)
      glabCalls.push(args)
      if (!opts.glab) throw new Error('ENOENT glab')
      return { value: { stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false, ...opts.glab(args) } }
    }
    gitCalls.push([...e.argv])
    const args = e.argv.slice(3).join(' ')
    const out = (exitCode: number, stdout = '') => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args === 'remote get-url origin') return git.origin ? out(0, 'https://example.invalid/ws.git\n') : out(2)
    if (args === 'symbolic-ref --quiet --short HEAD') return git.head ? out(0, `${git.head}\n`) : out(1)
    if (args === 'symbolic-ref --quiet --short refs/remotes/origin/HEAD') return git.remoteHead ? out(0, `origin/${git.remoteHead}\n`) : out(1)
    return out(1)
  })
  // The end of a turn, as the engine reports it.
  on('turn.complete', () => ({ text: '' }))
  // The tool itself: answers every call without touching anything.
  on('tool.call', () => ({ result: undefined as never, text: 'ok' }))

  // The disk is returned live, so a test can change it between calls.
  return { toasts, statuses, files, dirs, gitCalls, ghCalls, glabCalls }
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

// workspace-update-check: a payload staged in .workspace-update/ is announced
// before every tool call until it is applied.
const STAGED = '2026-12-01T10:00:00.000Z'
const UPGRADE_NOTICE = `MANDATORY: A workspace upgrade payload (v1.0.0-rc.3 → v1.0.0-rc.4) is pending at .workspace-update/.
Read .workspace-update/.claude/skills/ulysses/skills/workspace-update/SKILL.md and follow it before doing anything else.
Do not proceed with the user's request until the update is complete.`
const STATUS = 'Workspace update pending — run /workspace-update'
const bash = (command: string) => ({ tool: 'Bash' as const, command })

/** A workspace at /ws with an upgrade payload staged, and a transcript whose first record is `chatStart`. */
function pendingUpdate(workspace: object, chatStart = '2026-12-01T09:00:00.000Z') {
  const ws = workspaceAt('/ws', JSON.stringify(workspace))
  return {
    files: {
      ...ws.files,
      '/ws/.workspace-update/.manifest.json': JSON.stringify({ action: 'upgrade', fromVersion: '1.0.0-rc.3', templateVersion: '1.0.0-rc.4', timestamp: STAGED }),
      '/home/chat.jsonl': `${JSON.stringify({ type: 'user', timestamp: chatStart })}\n`,
    },
    dirs: [...ws.dirs, '/ws/.workspace-update'],
    transcriptPath: '/home/chat.jsonl',
  }
}

test('a pending payload adds the MANDATORY context to every tool call and sets the status line', async ($, on) => {
  const { statuses, toasts } = world(on, pendingUpdate({ workspace: { initialized: true } }))

  const first = await $.tool.call(bash('ls'))
  expect(first.text).toBe('ok')
  expect(first.context).toEqual([UPGRADE_NOTICE])
  const second = await $.tool.call({ tool: 'Read' as const, file_path: '/ws/README.md' })
  expect(second.context).toEqual([UPGRADE_NOTICE])

  expect(statuses.at(-1)).toBe(STATUS)
  expect(toasts).toHaveLength(0)
})

test('a payload staged before the chat began is reported as left over from a previous session', async ($, on) => {
  world(on, pendingUpdate({ workspace: { initialized: true } }, '2026-12-01T11:00:00.000Z'))
  const ran = await $.tool.call(bash('ls'))

  expect(ran.context?.[0]).toMatch(/^MANDATORY: URGENT: This update payload has been pending since 2026-12-01T10:00:00.000Z\./)
})

test('an unreadable transcript claims nothing about the payload’s age', async ($, on) => {
  const setup = pendingUpdate({ workspace: { initialized: true } })
  world(on, { ...setup, transcriptPath: '/home/missing.jsonl' })
  const ran = await $.tool.call(bash('ls'))

  expect(ran.context).toEqual([UPGRADE_NOTICE])
})

test('a payload in a workspace with no workspace.json asks for the init skill', async ($, on) => {
  const setup = pendingUpdate({})
  delete (setup.files as Record<string, string>)['/ws/workspace.json']
  world(on, setup)
  const ran = await $.tool.call(bash('ls'))

  expect(ran.context?.[0]).toMatch(/^MANDATORY: A workspace init payload \(template v1\.0\.0-rc\.4\)/)
})

test('no .workspace-update: no context, and a status line set earlier is cleared', async ($, on) => {
  const { statuses, dirs } = world(on, pendingUpdate({ workspace: { initialized: true } }))
  await $.tool.call(bash('ls'))
  expect(statuses.at(-1)).toBe(STATUS)

  // The update is applied and its payload removed.
  dirs.splice(dirs.indexOf('/ws/.workspace-update'), 1)
  const ran = await $.tool.call(bash('ls'))

  expect(ran.context ?? []).toHaveLength(0)
  expect(statuses.at(-1)).toBeUndefined()
})

test('disabledHooks: workspace-update-check silences it', async ($, on) => {
  const { statuses } = world(on, pendingUpdate({ workspace: { initialized: true, disabledHooks: ['workspace-update-check'] } }))
  const ran = await $.tool.call(bash('ls'))

  expect(ran.context ?? []).toHaveLength(0)
  expect(statuses.filter(s => s !== undefined)).toHaveLength(0)
})

test('a pending payload and a launcher write: the model is told both', async ($, on) => {
  const { toasts } = world(on, pendingUpdate({ workspace: { initialized: true } }))
  const ran = await $.tool.call(edit('/ws/repos/app/src/a.ts'))

  expect(ran.context).toHaveLength(2)
  expect(ran.context).toContain(WARNING)
  expect(ran.context).toContain(UPGRADE_NOTICE)
  expect(toasts).toHaveLength(1)
})

// bash-output-advisory: a hint to the model before a Bash command likely to
// flood the context. No toast — it is for the model alone.
const ADVISORY =
  'Bash advisory: Bare test-runner invocation will produce all-tests output. Consider scoping the command (path, filter, or pipe to head/tail/grep) before running.'

test('a bare npm test gets the advisory context, and no toast', async ($, on) => {
  const { toasts } = world(on)
  const ran = await $.tool.call(bash('npm test'))

  expect(ran.context).toEqual([ADVISORY])
  expect(toasts).toHaveLength(0)
})

test('npm test | tail gets none', async ($, on) => {
  world(on)
  const ran = await $.tool.call(bash('npm test | tail -20'))

  expect(ran.context ?? []).toHaveLength(0)
})

test('a command padded with whitespace is judged trimmed, as the command hook did', async ($, on) => {
  world(on)
  const ran = await $.tool.call(bash('  npm test  '))

  expect(ran.context).toEqual([ADVISORY])
})

test('disabledHooks: bash-output-advisory silences it', async ($, on) => {
  world(on, { disabledHooks: ['bash-output-advisory'] })
  const ran = await $.tool.call(bash('npm test'))

  expect(ran.context ?? []).toHaveLength(0)
})

test('a disabledHooks that is not a list is no switch: the advisory still comes', async ($, on) => {
  world(on, workspaceAt('/ws', JSON.stringify({ workspace: { disabledHooks: 'bash-output-advisory' } })))
  const ran = await $.tool.call(bash('npm test'))

  expect(ran.context).toEqual([ADVISORY])
})

test('no workspace.json at all: the advisory still comes', async ($, on) => {
  world(on, { files: {}, dirs: ['/ws'] })
  const ran = await $.tool.call(bash('npm test'))

  expect(ran.context).toEqual([ADVISORY])
})

// repo-write-detection for Bash: a command is judged by what it writes and
// which repositories its git commands change (gh:245), never by the paths it
// merely mentions. These are the command hook's cases, moved here with it.
const WT = '/ws/repos/app/.claude/worktrees/feature-x'
const WS_WT = '/ws/.claude/worktrees/ws-task'

/** The default workspace, plus a workspace task worktree and one tracked file under .claude/. */
function bashWorld(on: On, opts: World = {}) {
  const ws = workspaceAt('/ws', JSON.stringify({ workspace: { disabledHooks: opts.disabledHooks ?? [] } }))
  return world(on, {
    files: { ...ws.files, '/ws/.claude/kept/x.md': 'x\n' },
    dirs: [...ws.dirs, '/ws/.claude', WS_WT, '/ws/.claude/kept'],
    ...opts,
  })
}

/** Each command against the module: [command, whether the model was warned]. */
async function verdicts($: Engine, commands: string[]) {
  const out: [string, boolean][] = []
  for (const command of commands) {
    const ran = await $.tool.call(bash(command))
    out.push([command, (ran.context ?? []).includes(WARNING)])
  }
  return out
}
const all = (commands: string[], warned: boolean) => commands.map(c => [c, warned])

test('Bash: a write into a source clone warns the person and the model', async ($, on) => {
  const { toasts } = bashWorld(on)
  const ran = await $.tool.call(bash('rm -rf repos/app/src'))

  expect(ran.context).toEqual([WARNING])
  expect(toasts).toHaveLength(1)
})

test('Bash: a worktree write passes, and a command that also writes the launcher is judged on that', async ($, on) => {
  bashWorld(on)
  expect(await verdicts($, [
    `rm -rf "${WT}/src" && rm -rf "/ws/repos/app/src"`,
    `cp "${WT}/a" .claude/settings.json`,
    `rm -rf "${WS_WT}/src" && rm -rf "/ws/.claude/rules/x.md"`,
  ])).toEqual(all([
    `rm -rf "${WT}/src" && rm -rf "/ws/repos/app/src"`,
    `cp "${WT}/a" .claude/settings.json`,
    `rm -rf "${WS_WT}/src" && rm -rf "/ws/.claude/rules/x.md"`,
  ], true))
  expect(await verdicts($, [`rm -rf "${WT}/src"`, `touch "${WS_WT}/README.md"`])).toEqual(all([`rm -rf "${WT}/src"`, `touch "${WS_WT}/README.md"`], false))
})

test('Bash: running a script under .claude/ is not a write, in either spelling; redirecting into .claude/ is', async ($, on) => {
  bashWorld(on)
  const scripts = [
    '/ws/.claude/skills/ulysses/scripts/build-workspace-context.mjs',
    '/ws/.workspace-update/.claude/skills/ulysses/scripts/classify-update.mjs',
    '/ws/.claude/scripts/own-helper.mjs',
    '/ws/.claude/skills/some-skill/run.mjs',
  ].flatMap(p => [p, p.replace(/\//g, '\\')])
  const runs = scripts.map(s => `node "${s}" --root .`)
  expect(await verdicts($, runs)).toEqual(all(runs, false))
  const redirects = ['/ws/.claude/skills/some-skill/run.mjs', '\\ws\\.claude\\skills\\some-skill\\run.mjs'].map(s => `node "${s}" > .claude/out.json`)
  expect(await verdicts($, redirects)).toEqual(all(redirects, true))
})

test('Bash: commands that write nothing at the launcher pass, as the 0.32 dogfood ran them', async ($, on) => {
  bashWorld(on)
  const sanctioned = [
    'R=repos/app; S=.claude/skills/ulysses/scripts; git -C $R pull --ff-only -q; node -e "import(\'x\')"; git -C $R log --oneline -1',
    `S=.claude/skills/ulysses/scripts; node $S/task-worktree.mjs --root . --create --repo app --branch 'release/x' && cd "${WT}" && npm version 1.0.0 --no-git-tag-version && git commit -qam 'chore: release'`,
    "SP=/tmp/sp && cat > $SP/issue.md <<'EOF'\nThe launcher's repos/app and .claude/rules/x.md are named here, in data.\nEOF\ngh issue create --body-file $SP/issue.md",
    'gh pr checks 170 --repo acme/app | sort | uniq -c',
    'git checkout -- .claude/skills/ulysses/skills/workspace-update && git clean -f -- .claude/skills/ulysses/skills/workspace-update && git pull --ff-only -q',
    'ls repos/ .claude/ && cat workspace-context/index.md | head -3',
  ]
  expect(await verdicts($, sanctioned)).toEqual(all(sanctioned, false))
})

test('Bash: launcher writes warn — behind a variable, a cd, a Windows spelling or a sed -i', async ($, on) => {
  bashWorld(on)
  const writes = [
    'git status && rm -rf repos/app/src',
    'echo hi > .claude/settings.json',
    'R=repos/app; rm -rf $R/src',
    'cd repos/app && touch new.txt',
    'git -C repos/app commit -m x',
    'git -C repos/app checkout -b feature/x',
    'rm -rf .claude\\rules\\x.md',
    "sed -i '' 's/a/b/' workspace-context/shared/x.md",
  ]
  expect(await verdicts($, writes)).toEqual(all(writes, true))
})

test('Bash: what the reading must not trip on — unresolved, discarded, or outside the launcher', async ($, on) => {
  bashWorld(on)
  const quiet = [
    'WT=$(node s.mjs); git -C "$WT" commit -m x',
    'tmp=$(mktemp -d); cd $tmp; git init; git add .; git commit -m x; rm -rf .claude',
    'git -C repos/app stash list && git -C repos/app stash push -u -m start-work-x && git -C repos/app stash drop stash@{0}',
    'git -C repos/app apply --check fix.patch',
    'git checkout .claude/kept/x.md',
    'cd ~ && rm -rf .claude/settings.json',
    'tee /tmp/x <<< hi',
  ]
  expect(await verdicts($, quiet)).toEqual(all(quiet, false))
})

test('Bash: and what it must not miss', async ($, on) => {
  bashWorld(on)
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
  ]
  expect(await verdicts($, caught)).toEqual(all(caught, true))
})

test('Bash: a launcher commit warns only on its default branch with an origin', async ($, on) => {
  const commits = ['git commit -am "x"', 'cd workspace-context && git commit -am "x"']
  const noOrigin = bashWorld(on, { git: { origin: false, head: 'main' } })
  expect(await verdicts($, commits)).toEqual(all(commits, false))
  expect(noOrigin.gitCalls.every(c => c.slice(0, 3).join(' ') === 'git -C /ws')).toBe(true)
})

test('Bash: on main with an origin, a launcher commit warns, from its root or a subfolder', async ($, on) => {
  bashWorld(on, { git: { origin: true, head: 'main', remoteHead: 'main' } })
  const commits = ['git commit -am "x"', 'cd workspace-context && git commit -am "x"']
  expect(await verdicts($, commits)).toEqual(all(commits, true))
})

test('Bash: with no origin HEAD recorded, main is the default branch', async ($, on) => {
  bashWorld(on, { git: { origin: true, head: 'main' } })
  expect(await verdicts($, ['git commit -am "x"'])).toEqual(all(['git commit -am "x"'], true))
})

test('Bash: on another branch, as /workspace-init commits, it does not', async ($, on) => {
  const { gitCalls } = bashWorld(on, { git: { origin: true, head: 'chore/workspace-init', remoteHead: 'main' } })
  expect(await verdicts($, ['git commit -am "x"'])).toEqual(all(['git commit -am "x"'], false))
  expect(gitCalls.length).toBeGreaterThan(0)
})

test('Bash: git is not asked when no git write targets the launcher', async ($, on) => {
  const { gitCalls } = bashWorld(on, { git: { origin: true, head: 'main', remoteHead: 'main' } })
  await verdicts($, ['ls', 'git -C repos/app commit -m x', 'rm -rf repos/app/src', `git -C "${WT}" commit -m x`])
  expect(gitCalls).toHaveLength(0)
})

test('Bash: a command run from a task worktree cwd does not warn', async ($, on) => {
  bashWorld(on, { cwd: WT, git: { origin: true, head: 'main', remoteHead: 'main' } })
  expect(await verdicts($, ['touch new.txt && git commit -qam x'])).toEqual(all(['touch new.txt && git commit -qam x'], false))
})

test('Bash: a Windows workspace warns on a backslash-spelled source clone write', async ($, on) => {
  const ws = workspaceAt('C:/ws', JSON.stringify({ workspace: {} }))
  bashWorld(on, { root: 'c:/ws', files: ws.files, dirs: ws.dirs })
  const writes = ['rm -rf repos\\app\\src', 'git -C C:\\ws\\repos\\app commit -m x', 'touch c:/WS/workspace-context/a.md']
  expect(await verdicts($, writes)).toEqual(all(writes, true))
  expect(await verdicts($, ['rm -rf repos\\app\\.claude\\worktrees\\feature-x\\src'])).toEqual(all(['rm -rf repos\\app\\.claude\\worktrees\\feature-x\\src'], false))
})

test('Bash: a workspace reached through a symlink is still guarded', async ($, on) => {
  bashWorld(on, { root: '/link', links: { '/link': '/ws' } })
  expect(await verdicts($, ['rm -rf /ws/repos/app/src', 'rm -rf /link/repos/app/src'])).toEqual(all(['rm -rf /ws/repos/app/src', 'rm -rf /link/repos/app/src'], true))
  expect(await verdicts($, [`rm -rf /link/repos/app/.claude/worktrees/feature-x/a`])).toEqual(all([`rm -rf /link/repos/app/.claude/worktrees/feature-x/a`], false))
})

test('Bash: disabledHooks turns the guard off, and a value that is not a list does not', async ($, on) => {
  const { toasts } = bashWorld(on, { disabledHooks: ['repo-write-detection'] })
  expect(await verdicts($, ['rm -rf repos/app/src'])).toEqual(all(['rm -rf repos/app/src'], false))
  expect(toasts).toHaveLength(0)
})

test('Bash: a disabledHooks string is no switch', async ($, on) => {
  const ws = workspaceAt('/ws', JSON.stringify({ workspace: { disabledHooks: 'repo-write-detection' } }))
  bashWorld(on, { files: ws.files, dirs: ws.dirs })
  expect(await verdicts($, ['rm -rf repos/app/src'])).toEqual(all(['rm -rf repos/app/src'], true))
})

test('Bash: a chat in a leftover session worktree is told where to go', async ($, on) => {
  const launcher = workspaceAt('/ws', JSON.stringify({ workspace: {} }))
  const session = workspaceAt('/ws/work-sessions/old/workspace', JSON.stringify({ workspace: {} }))
  world(on, {
    root: '/ws/work-sessions/old/workspace',
    files: { ...launcher.files, ...session.files },
    dirs: [...launcher.dirs, '/ws/work-sessions', '/ws/work-sessions/old', ...session.dirs],
  })
  const ran = await $.tool.call(bash('rm -rf repos/app/src'))

  expect(ran.context).toEqual([
    `${WARNING}\nThis checkout is a session worktree from the old session lifecycle, inside work-sessions/. No skill resumes or completes a session now — run /migrate-sessions from the workspace root: /ws`,
  ])
})

test('Bash: a launcher write and a noisy command: the model gets the warning and the advisory', async ($, on) => {
  bashWorld(on)
  const ran = await $.tool.call(bash('cat build.log; rm -rf repos/app/src'))

  expect(ran.context).toContain(WARNING)
  expect(ran.context).toHaveLength(2)
})

// The rest of the command hook's cases, for the Edit and Write half.
test('an edit to a .claude/rules file warns', async ($, on) => {
  bashWorld(on)
  const ran = await $.tool.call(edit('/ws/.claude/rules/x.md'))
  expect(ran.context).toEqual([WARNING])
})

test('a real root is guarded against a symlinked spelling, and a symlinked worktree path passes', async ($, on) => {
  world(on, { links: { '/link': '/ws' } })
  const warned = await $.tool.call(edit('/link/repos/app/src/y.ts'))
  const passed = await $.tool.call(edit('/link/repos/app/.claude/worktrees/feature-x/new.ts'))

  expect(warned.context).toEqual([WARNING])
  expect(passed.context ?? []).toHaveLength(0)
})

test('the leftover-session line: from deep inside one, under a configured workSessionsDir, and only when a warning is due', async ($, on) => {
  const launcher = workspaceAt('/ws', JSON.stringify({ workspace: { workSessionsDir: 'old-sessions' } }))
  const session = workspaceAt('/ws/old-sessions/beta/workspace', JSON.stringify({ workspace: {} }))
  const { toasts } = world(on, {
    root: '/ws/old-sessions/beta/workspace',
    cwd: '/ws/old-sessions/beta/workspace/repos/app/src',
    files: { ...launcher.files, ...session.files },
    dirs: [...launcher.dirs, '/ws/old-sessions', '/ws/old-sessions/beta', ...session.dirs],
  })
  const warned = await $.tool.call(edit('a.ts'))
  expect(warned.context).toEqual([
    `${WARNING}\nThis checkout is a session worktree from the old session lifecycle, inside old-sessions/. No skill resumes or completes a session now — run /migrate-sessions from the workspace root: /ws`,
  ])
  const quiet = await $.tool.call(write('/ws/old-sessions/beta/workspace/workspace-scratchpad/note.md'))
  expect(quiet.context ?? []).toHaveLength(0)
  expect(toasts).toHaveLength(1)
})

test('the launcher itself gets the warning without the leftover-session line', async ($, on) => {
  const ws = workspaceAt('/ws', JSON.stringify({ workspace: { workSessionsDir: 'old-sessions' } }))
  world(on, { files: ws.files, dirs: [...ws.dirs, '/ws/old-sessions', '/ws/work-sessions'] })
  const ran = await $.tool.call(edit('/ws/repos/app/src/a.ts'))
  expect(ran.context).toEqual([WARNING])
})

// The task band: a row above the prompt for each task of this chat — its
// issue, branch, repos and PR — read from the chat record whose sessionId is
// this session's, refreshed at session start and at the end of every turn.
const PR_187 = JSON.stringify({ number: 187, state: 'OPEN', statusCheckRollup: [{ conclusion: 'SUCCESS' }, { conclusion: 'FAILURE' }] })
const BAND_PROPS = { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 80, scroll: { offset: 0, bodyRows: 4 }, view: {} }

/** The default workspace with one chat record at workspace-scratchpad/chats/demo.json, `record` as its text. */
function bandWorld(on: On, record: string, opts: World = {}) {
  const ws = workspaceAt('/ws', JSON.stringify({ workspace: {} }))
  return world(on, { files: { ...ws.files, '/ws/workspace-scratchpad/chats/demo.json': record }, dirs: ws.dirs, ...opts })
}
const recordOf = (tasks: object[], sessionId = 'session-1') => JSON.stringify({ chat: 'demo', sessionId, tasks })
const ONE_TASK = recordOf([{ workItem: 'gh:199', branch: 'feature/x', repo: 'app' }])

async function startSession($: Engine, on: On, surface: 'terminal' | 'desktop' | null = 'terminal', isInteractive = true) {
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.surfaces', () => ({ value: surface === null ? [] : [surface] }))
  await $.session.start({ cwd: '/ws', surface, isInteractive })
  await settle()
}

// The test runner has timers; the module's typings, written for its sandbox, do not declare them.
declare const setTimeout: (fn: () => void, ms: number) => unknown

/** The band refreshes after its hook returns, so a test waits for the refresh to land. */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 50))
const turnEnd = (agentId?: string) => ({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' as const, ...(agentId ? { agentId } : {}) })

/** The band's rows as drawn on `surface`: the text of each Text, none when the band draws nothing. */
async function bandRows($: Engine, surface: 'terminal' | 'desktop' = 'terminal', props = BAND_PROPS) {
  const ui = await $.ui.mount({ plugin: 'ulysses', surface, component: 'AbovePrompt', props })
  const rows = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  await ui.unmount()
  return rows
}

test('the band shows this chat’s task and its PR, asking gh in the repo’s source clone', async ($, on) => {
  const { ghCalls } = bandWorld(on, ONE_TASK, { gh: { exitCode: 0, stdout: PR_187 } })
  await startSession($, on)

  expect(await bandRows($)).toEqual(['gh:199 · feature/x · app · PR #187 open, checks 1/2'])
  expect(ghCalls.map(c => c.cwd)).toEqual(['/ws/repos/app'])
})

test('the band draws the same on the desktop', async ($, on) => {
  bandWorld(on, ONE_TASK, { gh: { exitCode: 0, stdout: PR_187 } })
  await startSession($, on, 'desktop')

  expect(await bandRows($, 'desktop')).toEqual(['gh:199 · feature/x · app · PR #187 open, checks 1/2'])
})

test('gh failing gives "no PR"', async ($, on) => {
  bandWorld(on, ONE_TASK, { gh: { exitCode: 1 } })
  await startSession($, on)

  expect(await bandRows($)).toEqual(['gh:199 · feature/x · app · no PR'])
})

test('gh answering something that is not JSON gives "no PR"', async ($, on) => {
  bandWorld(on, ONE_TASK, { gh: { exitCode: 0, stdout: 'not json' } })
  await startSession($, on)

  expect(await bandRows($)).toEqual(['gh:199 · feature/x · app · no PR'])
})

test('two repos on one branch draw one row, and the workspace repo asks gh at the root', async ($, on) => {
  const { ghCalls } = bandWorld(on, recordOf([
    { workItem: 'gh:199', branch: 'feature/x', repo: 'app' },
    { workItem: 'gh:199', branch: 'feature/x', repo: '.' },
    { workItem: null, branch: 'chore/y', repo: '.' },
  ]))
  await startSession($, on)

  expect(await bandRows($)).toEqual(['gh:199 · feature/x · app, . · no PR', 'no issue · chore/y · . · no PR'])
  expect(ghCalls.map(c => c.cwd)).toEqual(['/ws/repos/app', '/ws', '/ws'])
})

test('a malformed chat record draws nothing', async ($, on) => {
  bandWorld(on, '{ not json')
  await startSession($, on)

  expect(await bandRows($)).toEqual([])
})

test('another session’s chat record draws nothing', async ($, on) => {
  bandWorld(on, recordOf([{ workItem: 'gh:199', branch: 'feature/x', repo: 'app' }], 'session-2'))
  await startSession($, on)

  expect(await bandRows($)).toEqual([])
})

test('no workspace draws nothing', async ($, on) => {
  world(on, { root: '/plain', files: {}, dirs: ['/plain'] })
  await startSession($, on)

  expect(await bandRows($)).toEqual([])
})

test('the band steps aside for a survey', async ($, on) => {
  bandWorld(on, ONE_TASK)
  await startSession($, on)

  expect(await bandRows($, 'terminal', { ...BAND_PROPS, hasSurvey: true })).toEqual([])
})

test('the end of a turn refreshes the band: a task started during the turn appears', async ($, on) => {
  const { files } = bandWorld(on, recordOf([]))
  await startSession($, on)
  expect(await bandRows($)).toEqual([])

  files['/ws/workspace-scratchpad/chats/demo.json'] = ONE_TASK
  await $.turn.complete(turnEnd())
  await settle()

  expect(await bandRows($)).toEqual(['gh:199 · feature/x · app · no PR'])
})

test('gh is asked with a short timeout, and the band’s rows are asked together', async ($, on) => {
  const { ghCalls } = bandWorld(on, recordOf([
    { workItem: 'gh:199', branch: 'feature/x', repo: 'app' },
    { workItem: 'gh:200', branch: 'feature/y', repo: 'app' },
  ]))
  await startSession($, on)

  expect(ghCalls.map(c => c.timeoutMs)).toEqual([4000, 4000])
})

test('a subagent’s turn end does not refresh the band: no gh is run for it', async ($, on) => {
  const { ghCalls } = bandWorld(on, ONE_TASK)
  await startSession($, on)
  const before = ghCalls.length

  await $.turn.complete(turnEnd('subagent-1'))
  await settle()

  expect(ghCalls).toHaveLength(before)
})

// Claude Desktop runs its sessions through the SDK, so they start non-interactive;
// what decides the band is whether any surface draws, not isInteractive.
test('a desktop session, which the SDK starts non-interactive, draws the band', async ($, on) => {
  const { ghCalls } = bandWorld(on, ONE_TASK, { gh: { exitCode: 0, stdout: PR_187 } })
  await startSession($, on, 'desktop', false)

  expect(ghCalls.length).toBeGreaterThan(0)
  expect(await bandRows($, 'desktop')).toEqual(['gh:199 · feature/x · app · PR #187 open, checks 1/2'])
})

test('a session nothing draws on (claude -p) runs no gh, at its start or its turns', async ($, on) => {
  const { ghCalls } = bandWorld(on, ONE_TASK)
  await startSession($, on, null, false)
  await $.turn.complete(turnEnd())
  await settle()

  expect(ghCalls).toHaveLength(0)
})

test('a gh that hangs holds up neither the session start nor the turn end', async ($, on) => {
  let release = () => {}
  const hold = new Promise<void>(resolve => { release = resolve })
  bandWorld(on, ONE_TASK, { gh: { exitCode: 0, stdout: PR_187, hold } })

  await startSession($, on)
  await $.turn.complete(turnEnd())
  expect(await bandRows($)).toEqual([])

  release()
  await settle()
  expect(await bandRows($)).toEqual(['gh:199 · feature/x · app · PR #187 open, checks 1/2'])
})

test('a configured scratchpadDir: the band still reads the records where chat-record.mjs writes them', async ($, on) => {
  const ws = workspaceAt('/ws', JSON.stringify({ workspace: { scratchpadDir: 'scratch' } }))
  world(on, { files: { ...ws.files, '/ws/workspace-scratchpad/chats/demo.json': ONE_TASK }, dirs: [...ws.dirs, '/ws/scratch'] })
  await startSession($, on)

  expect(await bandRows($)).toEqual(['gh:199 · feature/x · app · no PR'])
})

// === gitlab-link-previews ===

const MR_12 = 'https://gitlab.com/acme/api/-/merge_requests/12'
const TICKET_7 = 'https://gitlab.com/acme/api/-/work_items/7'
const REPLY = `Merged ${MR_12} for [the login bug](${TICKET_7}).`
const REPLY_DRAWN = `Merged 🟢 [acme/api!12 · Fix the login](${MR_12}) for 🔴 [the login bug](${TICKET_7}).`
const MR_NODE = {
  title: 'Fix the login', state: 'opened', draft: false, createdAt: '2026-12-23T00:00:00Z', author: { username: 'sam' },
  diffStatsSummary: { additions: 5, deletions: 2, fileCount: 3 }, headPipeline: { status: 'RUNNING' },
  approved: false, approvalsRequired: 2, approvalsLeft: 1, resolvableDiscussionsCount: 0, resolvedDiscussionsCount: 0,
}
const TICKET_NODE = { title: 'Login fails', state: 'closed', createdAt: '2026-12-22T00:00:00Z', author: { username: 'kim' }, assignees: { nodes: [{ username: 'sam' }] }, labels: { nodes: [{ title: 'bug' }] } }
const GITLAB_ANSWER = JSON.stringify({ data: { r0: { mergeRequest: MR_NODE }, r1: { issue: TICKET_NODE } } })

/** A glab that answers every query alike. */
const glabAnswers = () => ({ exitCode: 0, stdout: GITLAB_ANSWER })

type PreviewWorld = World & { workspace?: object; text?: string; surface?: 'terminal' | 'desktop'; onScreen?: null }

/** A reply drawn in a workspace that uses GitLab, before and after glab has had time to answer. */
async function drawReply($: Engine, on: On, { workspace = { forge: { type: 'gitlab' } }, text = REPLY, surface = 'desktop', onScreen, ...opts }: PreviewWorld) {
  const clock = mock.clock(on, { now: Date.parse('2026-12-23T00:21:00Z') })
  const ws = workspaceAt('/ws', JSON.stringify({ workspace }))
  const { glabCalls } = world(on, { files: ws.files, dirs: ws.dirs, ...opts })
  let reply = ''
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    reply = (e.props as { text: string }).text
    return <Text>the reply</Text>
  })
  const props = { text, isFirstOfReply: true, ...(onScreen === null ? { onScreen } : {}) }
  const ui = await $.ui.mount({ plugin: 'ulysses', surface, component: 'AssistantMessage', requestId: 'm1', props } as never)
  const first = reply
  await clock.advance(1000)
  const texts = async () => (await ui.findAll({ type: 'Text' })).map(t => t.text)
  return { ui, clock, glabCalls, first, reply: () => reply, texts }
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`a GitLab link gets its state and title, and a card under the reply (${surface})`, async ($, on) => {
    const { ui, glabCalls, first, reply, texts } = await drawReply($, on, { glab: glabAnswers, surface })

    expect(first).toBe(REPLY) // drawn at once: nothing waits for glab
    expect(reply()).toBe(REPLY_DRAWN)
    expect(await texts()).toEqual([
      'the reply',
      '!12 open', 'Fix the login', 'acme/api!12', 'sam · 21m ago · +5 −2 · 3 files', 'open · pipeline running · 1/2 approvals',
      '#7 closed', 'Login fails', 'acme/api#7', 'kim · 24h ago', 'closed', '@sam · bug',
    ])
    expect(glabCalls.map(c => c.slice(0, 2).join(' '))).toEqual(['api graphql']) // one query for both links
    await ui.unmount()
  })
}

test('links into two projects say which project each number is in', async ($, on) => {
  const { ui, texts } = await drawReply($, on, { glab: glabAnswers, text: `${MR_12} and https://gitlab.com/acme/web/-/issues/7` })
  expect((await texts()).filter(t => / (open|closed)$/.test(t))).toEqual(['api!12 open', 'web#7 closed'])
  await ui.unmount()
})

const LEFT_ALONE: [string, PreviewWorld, string[]][] = [
  ['a workspace on GitHub', { glab: glabAnswers, workspace: { forge: { type: 'github' }, tracker: { type: 'github-issues' } } }, []],
  ['no workspace', { glab: glabAnswers, files: {}, dirs: ['/ws'] }, []],
  ['disabledHooks: gitlab-link-previews', { glab: glabAnswers, workspace: { forge: { type: 'gitlab' }, disabledHooks: ['gitlab-link-previews'] } }, []],
  ['a reply with no GitLab link', { glab: glabAnswers, text: 'See https://github.com/a/b/pull/3.' }, []],
  ['a reply scrolled out of view', { glab: glabAnswers, onScreen: null }, []],
  ['glab not installed', {}, ['api graphql']],
  ['a GitLab host the workspace does not name', { glab: glabAnswers, text: 'See https://git.example.com/a/b/-/issues/3.' }, []],
  ['a GitLab address carried inside another', { glab: glabAnswers, text: `See https://evil.example/?u=${MR_12}.` }, []],
  ['glab failing', { glab: () => ({ exitCode: 1, stderr: '401 Unauthorized' }) }, ['api graphql']],
  ['glab answering something else', { glab: () => ({ exitCode: 0, stdout: 'not json' }) }, ['api graphql']],
  ['a disk that has gone away', { glab: glabAnswers, failFs: true }, []],
]
for (const [name, opts, calls] of LEFT_ALONE) {
  test(`the reply is drawn as written: ${name}`, async ($, on) => {
    const { ui, glabCalls, reply, texts } = await drawReply($, on, opts)
    expect(reply()).toBe(opts.text ?? REPLY)
    expect(await texts()).toEqual(['the reply'])
    expect(glabCalls.map(c => c.slice(0, 2).join(' '))).toEqual(calls)
    await ui.unmount()
  })
}

test('GitLab Community Edition, which has no approval counts, is asked again without them', async ($, on) => {
  const glab = (args: string[]) =>
    args.at(-1)?.includes('approvalsLeft')
      ? { exitCode: 1, stdout: `{"errors":[{"message":"Field 'approvalsRequired' doesn't exist on type 'MergeRequest'"}]}` }
      : glabAnswers()
  const { ui, glabCalls, reply } = await drawReply($, on, { glab })
  expect(reply()).toBe(REPLY_DRAWN)
  expect(glabCalls.filter(c => c[0] === 'api').length).toBe(2)
  await ui.unmount()
})

test('six links on one host are asked about in two queries', async ($, on) => {
  const text = Array.from({ length: 6 }, (_, i) => `https://gitlab.com/acme/api/-/issues/${i + 1}`).join(' ')
  const { ui, glabCalls } = await drawReply($, on, { glab: glabAnswers, text })
  const queries = glabCalls.filter(c => c[0] === 'api').map(c => (c.at(-1)?.match(/issue\(/g) ?? []).length)
  expect(queries).toEqual([5, 1])
  await ui.unmount()
})

test('a preview is asked for again only once it is old: a minute for an open item, longer for a closed one', async ($, on) => {
  const { ui, clock, glabCalls } = await drawReply($, on, { glab: glabAnswers })
  const queries = () => glabCalls.filter(c => c[0] === 'api').map(c => c.at(-1) ?? '')
  const redraw = async () => {
    const again = await $.ui.mount({ plugin: 'ulysses', surface: 'desktop', component: 'AssistantMessage', requestId: 'm2', props: { text: REPLY, isFirstOfReply: true } } as never)
    await clock.advance(1000)
    await again.unmount()
  }
  await redraw()
  expect(queries().length).toBe(1)

  await clock.advance(61_000)
  await redraw()
  expect(queries().length).toBe(2)
  expect(queries()[1]?.includes('issue(')).toBe(false)
  await ui.unmount()
})

test('a self-managed host the workspace names is asked, and gitlab.com is not', async ($, on) => {
  const { ui, glabCalls } = await drawReply($, on, {
    glab: glabAnswers,
    workspace: { tracker: { type: 'gitlab-issues', host: 'git.example.com' } },
    text: `${MR_12} https://git.example.com/a/b/-/merge_requests/3`,
  })
  expect(glabCalls.map(c => c[3])).toEqual(['git.example.com'])
  await ui.unmount()
})
