// The ulysses hooks module: the plugin's function hooks, run in-process by
// Claude Code from 2.1.331 on, beside the command hooks hooks.json still
// registers. A hook ported here is named in _function-hooks.mjs, so the audits
// that count hooks and check workspace.disabledHooks know it.
//
// repo-write-detection, for Edit, Write and Bash. A write into the launcher's
// guarded folders — the source clones, team context, .claude/, leftover
// sessions — belongs in a task worktree (_guard.mjs judges the path). Edit and
// Write are judged by the file they write; a Bash command by what it writes
// and which repositories its git commands change (_bash-writes.mjs reads it).
// A git write at the launcher itself counts only while the launcher sits on
// its default branch with an origin, which git is asked, and only then. The
// person is told with a toast and the model with the warning text the command
// hook gave.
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
// The task band, above the prompt. One row for each task of this chat — its
// issue, branch, repos and PR — read from the chat record whose sessionId is
// this session's, as chat-record.mjs --whoami matches it. It is refreshed at
// session start and at the end of each of the main loop's turns, never on a
// timer, and never for a subagent's turn or a session that draws nothing. The
// refresh runs after the hook returns, so it holds up neither the first prompt
// nor a turn's end; gh is asked with a short timeout, so a slow or missing gh
// says "no PR".
//
// gitlab-link-previews, on each of Claude's replies as it is drawn. Claude
// Desktop previews GitHub links itself; this does it for GitLab merge requests
// and tickets, in a workspace that uses GitLab (_gitlab-links.mjs decides, and
// reads and writes the text). A link gets a mark for its state and its title,
// and a row under the reply opens a card for each on hover: the reply's own
// text cannot hold one. Only the drawing changes, never the stored reply. glab
// is asked in the background, so a reply is drawn at once and again when the
// answer lands, and a missing, signed-out or slow glab leaves it as written.
//
// The module has no Node built-ins: files are read through $.fs, paths are
// forward-slash strings (_paths.mjs), and symlinks are resolved with
// $.fs.stat({ resolve: true }). Every hook here is advisory: a failure lets
// the call through, and nothing is denied.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { TaskRow } from '../types'

import { bashWrites } from './_bash-writes.mjs'
import { isLauncherPath, launcherRepo, rootIsTaskWorktree } from './_guard.mjs'
import { detectNoisyPattern } from './_noisy-bash.mjs'
import { LINKS_PER_QUERY, age, findLinks, lacksApprovals, previewQuery, previewText, readPreviews, usesGitlab } from './_gitlab-links.mjs'
import type { GitlabLink, GitlabPreview } from './_gitlab-links.mjs'
import { fold, inside, joinPath } from './_paths.mjs'
import { chatStartedAt, updateNotice } from './_update-notice.mjs'

const WARNING =
  "You're on main. All work should happen in a task worktree — repos/{repo}/.claude/worktrees/{slug}/, or .claude/worktrees/{slug}/ for the workspace repo itself. If this chat's open task now needs this repo, add the repo to that task, on the task's branch (/start-work, \"Add a repo to a running task\"), so /complete-work lands them together. Otherwise run /start-work to start a task."
const TOAST = 'Writing on the launcher, outside a task worktree. Run /start-work to start a task.'
const UPDATE_STATUS = 'Workspace update pending — run /workspace-update'
const PREVIEW_COLOR = { open: 'success', draft: 'inactive', merged: 'suggestion', closed: 'error' } as const
const tasksAtom = atom({ plugin: 'ulysses', key: 'tasks' } as const, [] as TaskRow[])

type Workspace = { root: string; scratchpad: string; disabledHooks: string[]; usesGitlab: boolean }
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
        usesGitlab: usesGitlab(config),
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

/** The workspace root and scratchpad as real paths, for _guard.mjs to compare against. */
async function realWorkspace($: EngineInterface, ws: Workspace): Promise<{ root: string; scratch: string }> {
  return { root: await realPathDeepest($, ws.root), scratch: await realPathDeepest($, ws.scratchpad) }
}

/** True when writing `target` changes a guarded folder of the launcher. */
export async function isLauncherWrite($: EngineInterface, ws: Workspace, target: string): Promise<boolean> {
  const { root, scratch } = await realWorkspace($, ws)
  return isLauncherPath(root, await realPathDeepest($, target), scratch)
}

/**
 * Whether the workspace repo at `root` sits on its default branch with an
 * origin to land work through: the state in which a commit at the launcher is
 * a commit on main (gh:245). A workspace with no origin commits its updates in
 * place (/workspace-update's one sanctioned launcher commit), and one on
 * another branch (/workspace-init's chore/workspace-init) is mid-setup.
 */
async function launcherOnDefaultBranch($: EngineInterface, root: string): Promise<boolean> {
  const git = (...args: string[]) => $.process.run(['git', '-C', root, ...args], { timeoutMs: 5000 })
  if ((await git('remote', 'get-url', 'origin')).exitCode !== 0) return false
  const head = (await git('symbolic-ref', '--quiet', '--short', 'HEAD')).stdout.trim()
  const remoteHead = (await git('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')).stdout.trim().replace(/^origin\//, '')
  return head !== '' && head === (remoteHead || 'main')
}

/**
 * True when a git write in `repoDir` changes a checkout that stays on its
 * default branch: a source clone, or the launcher while it is on its default
 * branch with an origin. git is asked only for the launcher.
 */
export async function isLauncherRepo($: EngineInterface, ws: Workspace, repoDir: string): Promise<boolean> {
  const { root, scratch } = await realWorkspace($, ws)
  const kind = launcherRepo(root, await realPathDeepest($, repoDir), scratch)
  if (kind === null) return false
  return kind === 'clone' || launcherOnDefaultBranch($, ws.root)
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

/**
 * The workspace the write guard judges for, or null when it says nothing: no
 * workspace, the guard switched off, or a chat launched inside a task
 * worktree on purpose, whose writes are the task's.
 */
async function guardedWorkspace($: EngineInterface): Promise<Workspace | null> {
  const ws = await findWorkspace($)
  if (ws === null || ws.disabledHooks.includes('repo-write-detection')) return null
  return rootIsTaskWorktree(await realPathDeepest($, ws.root)) ? null : ws
}

/** The warning for writing `filePath`, or null when the write is fine or the guard is off. */
async function judgeWrite($: EngineInterface, filePath: string): Promise<string | null> {
  const ws = await guardedWorkspace($)
  if (ws === null) return null
  const target = joinPath(await $.session.cwd(), filePath)
  return (await isLauncherWrite($, ws, target)) ? warning($, ws) : null
}

/**
 * The warning for a Bash command that writes the launcher, or null. It is
 * judged by what it writes and which repositories its git commands change
 * (gh:245), never by the paths it only mentions, from the session's working
 * directory.
 */
async function judgeBash($: EngineInterface, command: string): Promise<string | null> {
  const ws = await guardedWorkspace($)
  if (ws === null) return null
  const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
  const { paths, repos } = await bashWrites(command, await $.session.cwd(), { home, exists: p => $.fs.exists(p) })
  for (const p of paths) if (await isLauncherWrite($, ws, p)) return warning($, ws)
  for (const r of repos) if (await isLauncherRepo($, ws, r)) return warning($, ws)
  return null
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

/** A PR's state as the band shows it — "PR #187 open, checks 1/2" — or null when gh has none or cannot say. */
async function prState($: EngineInterface, ws: Workspace, repo: string, branch: string): Promise<string | null> {
  const cwd = repo === '.' ? ws.root : joinPath(ws.root, `repos/${repo}`)
  const run = await $.process
    .run(['gh', 'pr', 'view', branch, '--json', 'number,state,statusCheckRollup'], { cwd, timeoutMs: 4000 })
    .catch(() => null)
  if (!run || run.exitCode !== 0) return null
  try {
    const pr = JSON.parse(run.stdout) as { number: number; state: string; statusCheckRollup?: { conclusion?: string; state?: string }[] }
    const checks = pr.statusCheckRollup ?? []
    const passed = checks.filter(c => (c.conclusion ?? c.state) === 'SUCCESS').length
    const tally = checks.length > 0 ? `, checks ${passed}/${checks.length}` : ''
    return `PR #${pr.number} ${pr.state.toLowerCase()}${tally}`
  } catch {
    return null
  }
}

type ChatRecord = { sessionId?: unknown; tasks?: unknown }
type RecordTask = { workItem?: unknown; branch?: unknown; repo?: unknown }

/**
 * This chat's tasks, one row per branch with every repo it has a worktree in,
 * from the chat record whose sessionId is this session's. A record that does
 * not parse, or a task without a branch and a repo, is passed over.
 */
async function loadTasks($: EngineInterface): Promise<TaskRow[]> {
  const ws = await findWorkspace($)
  if (!ws) return []
  const id = await $.session.id()
  // Where chat-record.mjs writes the records: workspace-scratchpad/chats at
  // the root, whatever scratchpadDir says.
  const dir = joinPath(ws.root, 'workspace-scratchpad/chats')
  for (const entry of await $.fs.list(dir).catch(() => [])) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue
    const record = (await readJson($, `${dir}/${entry.name}`)) as ChatRecord | null
    if (record === null || typeof record !== 'object' || record.sessionId !== id) continue
    const byBranch = new Map<string, TaskRow>()
    for (const task of (Array.isArray(record.tasks) ? record.tasks : []) as RecordTask[]) {
      if (typeof task?.branch !== 'string' || typeof task.repo !== 'string') continue
      const row = byBranch.get(task.branch) ?? { workItem: typeof task.workItem === 'string' ? task.workItem : null, branch: task.branch, repos: [], pr: null }
      row.repos.push(task.repo)
      byBranch.set(task.branch, row)
    }
    // Every row and repo is asked at once; a row shows the first of its repos, in order, that has a PR.
    const rows = [...byBranch.values()]
    await Promise.all(
      rows.map(async row => {
        const states = await Promise.all(row.repos.map(repo => prState($, ws, repo, row.branch)))
        row.pr = states.find(state => state !== null) ?? null
      }),
    )
    return rows
  }
  return []
}

// Whether any surface draws this session: a terminal, the desktop app, an editor
// or a phone. claude -p has none, so its turns run no gh. Asked at each refresh
// rather than kept from session start, because isInteractive is false for every
// SDK host, Claude Desktop included, and surfaces attach and leave mid-session.
// A host that cannot say counts as drawing: a band nobody sees costs one gh call.
async function drawsSomewhere($: EngineInterface): Promise<boolean> {
  return $.session.surfaces().then(surfaces => surfaces.length > 0, () => true)
}
// The newest refresh; an older one that lands after it is dropped, not drawn.
let latestRefresh = 0

/**
 * Reload the band's rows, in the background: the caller does not wait. A
 * failure leaves the last rows drawn.
 */
function refreshTasks($: EngineInterface): void {
  const mine = ++latestRefresh
  void (async () => {
    const rows = await loadTasks($)
    if (mine === latestRefresh) await update($, tasksAtom, () => rows)
  })().catch(() => undefined)
}

// How long a preview stands before a redraw of its reply asks again. Nothing
// asks between redraws.
const OPEN_MS = 60_000
const DONE_MS = 30 * 60_000 // merged or closed
const NO_ANSWER_MS = 5 * 60_000

/** What is known of each link, null when glab could not say, and until when it is not asked again. */
const previews = new Map<string, { preview: GitlabPreview | null; until: number }>()
const linksToAsk = new Map<string, GitlabLink>()
const signedInHosts = new Set<string>()
const hostsWithoutApprovals = new Set<string>()
let isAskingGitlab = false

/** glab's answer about `links`, all on `host`: a preview or null for each. */
async function askGitlab($: EngineInterface, host: string, links: GitlabLink[]): Promise<(GitlabPreview | null)[]> {
  const glab = (args: string[], timeoutMs: number) => $.process.run(['glab', ...args], { timeoutMs }).catch(() => null)
  const unknown = links.map(() => null)
  // A reply can link to any host, and glab may send GITLAB_TOKEN to the host it
  // is given, so only one it is signed in to is asked. This reads glab's own
  // config: nothing leaves the machine, and no token is printed.
  if (!signedInHosts.has(host)) {
    const user = await glab(['config', 'get', 'user', '--host', host], 4000)
    if (user?.exitCode !== 0 || user.stdout.trim() === '') return unknown
    signedInHosts.add(host)
  }
  const ask = () =>
    glab(['api', 'graphql', '--hostname', host, '-f', `query=${previewQuery(links, { approvals: !hostsWithoutApprovals.has(host) })}`], 8000)
  let answer = await ask()
  if (answer && answer.exitCode !== 0 && !hostsWithoutApprovals.has(host) && lacksApprovals(answer.stdout + answer.stderr)) {
    hostsWithoutApprovals.add(host)
    answer = await ask()
  }
  return answer?.exitCode === 0 ? readPreviews(links, answer.stdout) : unknown
}

/** Ask about every link waiting, a host and a query at a time, and redraw as the answers land. */
async function askWaitingLinks($: EngineInterface): Promise<void> {
  if (isAskingGitlab) return
  isAskingGitlab = true
  try {
    await $.clock.sleep(150) // replies drawn together are asked about together
    while (linksToAsk.size > 0) {
      const waiting = [...linksToAsk.values()]
      const host = waiting[0]!.host
      const links = waiting.filter(link => link.host === host).slice(0, LINKS_PER_QUERY)
      for (const link of links) linksToAsk.delete(link.key)
      const answers = await askGitlab($, host, links)
      const now = await $.clock.now()
      links.forEach((link, i) => {
        const answer = answers[i] ?? null
        const isDone = answer?.state === 'merged' || answer?.state === 'closed'
        // No answer this time keeps the last one drawn.
        previews.set(link.key, {
          preview: answer ?? previews.get(link.key)?.preview ?? null,
          until: now + (answer === null ? NO_ANSWER_MS : isDone ? DONE_MS : OPEN_MS),
        })
      })
      if (answers.some(answer => answer !== null)) $.ui.invalidate('ui.render')
    }
  } finally {
    isAskingGitlab = false
  }
}

/** The links of a reply that get a preview: none when the workspace does not use GitLab or switched the previews off. */
async function linksToPreview($: EngineInterface, text: string): Promise<GitlabLink[]> {
  const links = findLinks(text)
  if (links.length === 0) return links
  const ws = await findWorkspace($)
  return ws?.usesGitlab && !ws.disabledHooks.includes('gitlab-link-previews') ? links : []
}

/** Ask, in the background, about each of `links` whose preview is missing or old. */
function refreshPreviews($: EngineInterface, links: GitlabLink[], now: number): void {
  for (const link of links) {
    const known = previews.get(link.key)
    if (known && known.until > now) continue
    // Holds the link while it waits and is asked about, so a redraw does not ask again.
    previews.set(link.key, { preview: known?.preview ?? null, until: now + NO_ANSWER_MS })
    linksToAsk.set(link.key, link)
  }
  if (linksToAsk.size > 0) void askWaitingLinks($).catch(() => undefined)
}

// The engine takes one tool.call hook per module without a matcher, so the
// checks share it. Each fails on its own — a check that throws says nothing —
// and the tool runs exactly once, after them.
export const register: Register = on => {
  on('tool.call', async ($, e, next) => {
    const update = await pendingUpdate($).catch(() => null)
    const write =
      e.tool === 'Edit' || e.tool === 'Write'
        ? await judgeWrite($, e.file_path).catch(() => null)
        : e.tool === 'Bash'
          ? await judgeBash($, e.command ?? '').catch(() => null)
          : null
    const advisory = e.tool === 'Bash' ? await bashAdvisory($, e.command ?? '').catch(() => null) : null
    const notes = [update, write, advisory].filter((n): n is string => n !== null)
    if (notes.length === 0) return next(e)

    if (write !== null) $.ui.toast(TOAST)
    const ran = await next(e)
    if (ran.deny !== undefined) return ran
    return { ...ran, context: [...(ran.context ?? []), ...notes] }
  }).catch(($, e, next) => next(e)) // advisory: a hook that fails before the tool runs lets the call through

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    if (await drawsSomewhere($)) refreshTasks($)
    return result
  })

  // A subagent's turn ends too (e.agentId set); only the main loop's refresh the band.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && (await drawsSomewhere($))) refreshTasks($)
    return result
  })

  // Box and Text only, the elements every surface draws.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rows = await read($, tasksAtom)
    if (e.props.hasSurvey || rows.length === 0) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {rows.map(row => (
          <Text key={row.branch} dimColor>
            {[row.workItem ?? 'no issue', row.branch, row.repos.join(', '), row.pr ?? 'no PR'].join(' · ')}
          </Text>
        ))}
      </Box>
    )
  })

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const links = await linksToPreview($, e.props.text)
    if (links.length === 0) return next(e)
    const now = await $.clock.now()
    // A surface that says a reply is scrolled out of view needs no answer yet.
    if ((e.props as { onScreen?: unknown }).onScreen !== null) refreshPreviews($, links, now)

    const previewOf = (key: string) => previews.get(key)?.preview
    const shown = links.flatMap(link => {
      const preview = previewOf(link.key)
      return preview ? [{ link, preview }] : []
    })
    if (shown.length === 0) return next(e)

    const reply = await next({ ...e, props: { ...e.props, text: previewText(e.props.text, previewOf) } })
    const { Box, Text, Link } = $.ui.resolve(e)
    // Numbers are a project's own, so a reply about several says which.
    const isOneProject = new Set(shown.map(({ link }) => `${link.host}/${link.project}`)).size === 1
    const shortLabel = (link: GitlabLink) => link.label.slice(isOneProject ? link.project.length : link.project.lastIndexOf('/') + 1)
    // The row lines up with the reply's text: past the terminal's bullet, and
    // half a cell in, with a gap above, where the app draws the reply.
    const isTerminal = e.surface === 'terminal'
    return (
      <Box flexDirection="column">
        {reply}
        <Box flexDirection="row" flexWrap="wrap" columnGap={2} marginTop={isTerminal ? 0 : 0.5} paddingLeft={isTerminal ? 2 : 0.5}>
          {shown.map(({ link, preview }) => {
            const color = PREVIEW_COLOR[preview.state]
            return (
              <Box key={`gitlab-${link.key}`}>
                <Link href={link.url}>
                  <Text color={color}>{`${shortLabel(link)} ${preview.state}`}</Text>
                </Link>
                <Box
                  position="absolute"
                  bottom={1}
                  left={0}
                  width={56}
                  flexDirection="column"
                  paddingX={1}
                  borderStyle="round"
                  borderColor="promptBorder"
                  backgroundColor="userMessageBackground"
                  display="none"
                  hover={{ display: 'flex' }}
                >
                  <Text bold>{preview.title}</Text>
                  <Text dimColor>{link.label}</Text>
                  <Text>{[preview.author, age(preview.createdAt, now), preview.changes].filter(Boolean).join(' · ')}</Text>
                  <Text color={color}>{[preview.state, ...preview.status].join(' · ')}</Text>
                  {preview.people === null ? null : <Text dimColor>{preview.people}</Text>}
                </Box>
              </Box>
            )
          })}
        </Box>
      </Box>
    )
  }).catch(($, e, next) => next(e)) // a preview that cannot be drawn leaves the reply as written
}
