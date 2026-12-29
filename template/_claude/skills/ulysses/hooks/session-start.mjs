#!/usr/bin/env node
// SessionStart hook — name this chat's record and surface the workspace's
// config, setup state and shared context.
import { readdirSync, statSync, readFileSync, existsSync } from 'fs';
import { join, basename, relative } from 'path';
import { execFileSync } from 'child_process';
import {
  getWorkspaceRoot,
  isHookDisabled,
  readJSON,
  readStdin,
  respond,
  listLegacySessions,
  configSummary,
  setupHint,
} from './_utils.mjs';
import {
  reconcile, readRecord, readSessionRegistry, resolveChatName, isPlanTopic, planPath,
} from '../scripts/chat-record.mjs';
import { normalizeRoster, sessionStartLines, readGitEmail, accountLine } from '../lib/team-roster.mjs';

const root = getWorkspaceRoot();
if (isHookDisabled(root, 'session-start')) process.exit(0);
const input = await readStdin();
const config = readJSON(join(root, 'workspace.json'));

const chatId = input.session_id || null;
let chatName = null;
const contextDir = join(root, 'workspace-context');
const sharedDir = join(contextDir, 'shared');
const reposDir = join(root, 'repos');
const lines = [];

if (!config) {
  respond('No workspace.json found. Run /workspace-init to initialize this workspace.', 'SessionStart');
  process.exit(0);
}

lines.push(`Workspace: ${config.workspace?.name || 'unnamed'}`);

// One compact config summary (gh:196). CLAUDE.md no longer imports
// workspace.json, so this line is what a session sees of the config without
// reading the file — it names the file so sessions know where the values
// live, and skills that need more than these fields read it on demand. Keep
// it small: every session pays for it, which is exactly why the import was
// dropped. configSummary (_utils.mjs) prints invalid/absent states rather
// than inventing defaults the scripts don't apply.
lines.push(`Workspace config (workspace.json): ${configSummary(config)}`);

// Keep this chat's record in step with its identity (gh:132). The record is
// keyed on sessionId and filed under the chat name, so a rename moves the file
// and its drawer rather than orphaning them.
//
// No live set is passed, deliberately: the registry lists running processes,
// not chats that exist, so a chat the operator merely closed is
// indistinguishable from one that is gone. Pruning here would delete the scope
// and open tasks of every chat not currently open.
if (chatId) {
  try {
    const registry = readSessionRegistry();
    const me = registry.find((r) => r.sessionId === chatId);
    // The registry only knows names for chats it has seen. An unnamed chat
    // keeps whatever name its record already carries rather than being
    // relabeled with its raw UUID; only a truly new chat falls back to the id.
    const name = resolveChatName(root, { sessionId: chatId, registryName: me?.name });
    chatName = name;
    // /clear gives the chat a new session id and leaves its name, so the record
    // under that name is its own — unless a session still running holds it.
    const cleared = input.source === 'clear'
      && !registry.some((r) => r.sessionId === readRecord(root, name)?.sessionId);
    const res = reconcile(root, { sessionId: chatId, name, cleared });
    if (res.renamed) {
      lines.push(`Chat renamed: ${res.renamed.from} -> ${res.renamed.to} (record and drawer moved)`);
    }
    // Name the record so a skill can find its own chat's state without
    // guessing (gh:132) — /start-work's task flow keys off this line.
    lines.push(`Chat record: ${name}`);
    // A chat that leads a plan (/lead) is pointed back to it at every start,
    // and after a compaction most of all: a summary goes out of date, the
    // plan does not. The topic is read from the record just reconciled, so it
    // follows a rename; a value that is no topic adds no line.
    const topic = readRecord(root, name)?.plan;
    if (isPlanTopic(topic)) {
      const path = planPath(root, topic);
      if (existsSync(path)) {
        const changed = input.source === 'compact' ? 'since the summary was written' : 'since you last read it';
        lines.push(`Plan: ${path}. You lead this plan. It may have changed ${changed}. `
          + 'Read it before acting, and invoke ulysses:lead if its rules are not in context.');
      } else {
        lines.push(`Plan: ${path} is missing, although this chat leads it. Tell the operator before acting on it.`);
      }
    }
    // After a compaction, this is the hook whose context reaches Claude
    // (gh:241). pre-compact has the summary list what was not yet captured,
    // and post-compact keeps each summary in the drawer. The line claims each
    // only while that hook is switched on, so it never points at a list or a
    // file a workspace has turned off.
    if (input.source === 'compact') {
      const parts = ['This chat was just compacted.'];
      parts.push(isHookDisabled(root, 'pre-compact')
        ? 'Details from before this point survive only in the summary: save any decision or progress not yet in a file with /braindump or /handoff.'
        : 'Anything the summary lists under "Not yet captured" now exists only in that summary: save it with /braindump or /handoff.');
      if (!isHookDisabled(root, 'post-compact')) {
        parts.push(`Compaction summaries are kept in workspace-scratchpad/chats/${name}/compaction-*.md.`);
      }
      lines.push(parts.join(' '));
    }
  } catch {
    // The chat record is a convenience, not a precondition for a session.
    // A failure here must never stop Claude from starting.
  }

  // Name the workspace root so skills can address it without deriving it
  // from git internals — which resolve to the source clone, not the
  // launcher, when a chat runs from inside a task worktree (gh:132).
  lines.push(`Workspace root: ${root}`);
}

// Surface the workspace's setup state, repos and context.

// Fetch each project clone, then mirror the clones onto this repo as remotes
// a pull request can be matched by (repo-remotes.mjs). Both are conveniences:
// a failure in either changes what the session is told, never whether it
// starts.
const repoNames = Object.keys(config.repos || {});
const missing = [];
const existing = [];
for (const name of repoNames) {
  const repoPath = join(reposDir, name);
  if (existsSync(repoPath)) {
    existing.push(name);
    try {
      execFileSync('git', ['fetch', '--quiet'], { cwd: repoPath, stdio: 'pipe', timeout: 10000 });
    } catch {}
  } else {
    missing.push(name);
  }
}
// The module is imported here rather than at the top of the file so that a
// workspace whose update left the script out still starts: a module that
// cannot be loaded is one more failure for this try to absorb.
let repoRemotesNote = '';
try {
  const { syncRepoRemotes, repoRemotesLine } = await import('../scripts/repo-remotes.mjs');
  repoRemotesNote = repoRemotesLine(syncRepoRemotes(root, { enabled: config.workspace?.repoRemotes !== false }));
} catch {
  // These remotes only help match pull requests to a chat. A session that
  // starts without them has lost nothing it needs.
}
// A teammate's fresh clone of an initialized workspace has no repos/ and no
// user identity; point it at /workspace-init's join flow (gh:130).
const localSettings = readJSON(join(root, '.claude', 'settings.local.json'));
const localUser = typeof localSettings?.workspace?.user === 'string' && localSettings.workspace.user !== ''
  ? localSettings.workspace.user
  : null;
const hint = setupHint({
  initialized: config.workspace?.initialized === true,
  missingRepos: missing,
  hasUser: localUser !== null,
  hasClaudeLocal: existsSync(join(root, 'CLAUDE.local.md')),
});
if (hint) lines.push(hint);
// The team roster (gh:133). When workspace.json declares one, say so as
// soon as this machine's identity disagrees with it: workspace.user is an
// alias or missing from the roster, or git commits as someone else. Only
// local facts are checked here; the forge login needs the network, so
// /maintenance checks that one.
const roster = normalizeRoster(config.workspace?.team);
if (roster.present && localUser) {
  lines.push(...sessionStartLines(roster, { user: localUser, gitEmail: readGitEmail(root) }));
}
// The gh account this workspace runs as. `account` on workspace.forge and/or
// workspace.tracker makes Ulysses take that account's stored token for its
// own calls and pushes, but it is no global switch: gh keeps one active
// account per machine, and any session may change it with `gh auth switch`.
// While another account is active, a bare gh command in this chat acts as
// that one and gets a 403 or a 404 on this workspace's repos, so the session
// is told — once, and only when they differ. gh's answer comes from its
// config file (gh config get), offline; a gh that is missing, failing or
// slow adds nothing, and a workspace with no account is not asked at all.
try {
  const mismatch = accountLine(config);
  if (mismatch) lines.push(mismatch);
} catch {
  // A hint, not a precondition for a session: losing it must never stop one.
}
if (existing.length > 0) lines.push(`Repos synced: ${existing.join(', ')}`);
// One line, and only when a remote changed or a clone could not get one:
// every session pays for each line here.
if (repoRemotesNote) lines.push(repoRemotesNote);

// Sessions left under the legacy session lifecycle. New work is always a
// task now, so whatever is still under the sessions directory is work from
// before the task lifecycle: one line says how many there are and where to
// start draining them. The count is the directory's alone (listLegacySessions
// in _utils.mjs) — dot entries such as .archived/ never count, and
// workspace.sessionModel is not consulted, because the key selects nothing.
const legacySessions = listLegacySessions(root);
if (legacySessions.length > 0) {
  lines.push(`This workspace still has ${legacySessions.length} work session(s) under the old session model — /migrate-sessions can inventory and drain them.`);
}

// What finished work left behind (gh:30): worktrees, branches, empty chat
// records and old notes. One line when enough has piled up, at the launcher
// only, and once a day. It is counted from local files and refs, so it costs
// a session no network; /maintenance tidy checks each one before offering it.
// Loaded here, like the repo remotes, so that a session starts without it.
try {
  const { tidyLine } = await import('../scripts/tidy.mjs');
  const line = tidyLine(root, chatName ? { chat: chatName } : {});
  if (line) lines.push(line);
} catch {
  // A reminder, not a precondition for a session.
}

// Surface team-shared workspace context (secondary)
// Only scan shared/ — locked/ is now a sub-dir of shared/ and is included
// naturally. team-member/ is per-user (loaded via CLAUDE.local.md).
if (existsSync(sharedDir)) {
  const entries = [];

  function scanDir(dir, depth = 0) {
    if (depth > 3) return;
    for (const entry of readdirSync(dir)) {
      const fullPath = join(dir, entry);
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        if (entry === '.keep') continue;
        scanDir(fullPath, depth + 1);
      } else if (entry.endsWith('.md') && entry !== '.keep' && !entry.startsWith('local-only-')) {
        const relPath = relative(contextDir, fullPath);
        const content = readFileSync(fullPath, 'utf-8');
        const topicMatch = content.match(/^topic:\s*(.+)$/m);
        const lifecycleMatch = content.match(/^lifecycle:\s*(.+)$/m);
        const topic = topicMatch ? topicMatch[1].trim() : basename(entry, '.md');
        const lifecycle = lifecycleMatch ? lifecycleMatch[1].trim() : 'active';
        const mtime = stat.mtime.toISOString().slice(0, 16).replace('T', ' ');
        entries.push(`- ${topic} (${lifecycle}, updated ${mtime}) — ${relPath}`);
      }
    }
  }

  scanDir(sharedDir);
  if (entries.length > 0) {
    lines.push('');
    lines.push('Workspace context:');
    lines.push(...entries);
  }
}

respond(lines.join('\n'), 'SessionStart');
