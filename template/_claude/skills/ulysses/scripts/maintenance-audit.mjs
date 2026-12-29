#!/usr/bin/env node
// Scripted workspace audit: the mechanical, read-only checks of /maintenance
// Audit sections 1–8 in one shot (gh:180), from a workspace root or from the
// upgrade payload.
//
// Running those sections as prose made the audit slow, variable between runs,
// and impossible to reuse for post-update verification. This script owns the
// parts a program can decide:
//
//   1. cross-reference  — skills vs the CLAUDE.md skill list (both
//                         directions), dangling @-imports in CLAUDE.md's
//                         import graph, and an import of the canonical the
//                         builder has moved to a rule, which loads nothing
//   2. frontmatter      — live workspace-context/*.md parse, reference live
//                         branches/repos, and are not stale. Historical
//                         material (paths the indexer's .indexignore
//                         excludes, anything under an archive/ directory)
//                         and closed-out lifecycles are skipped
//   3. structure        — workspace.json and CLAUDE.md present and parseable,
//                         manifest repos cloned, expected directories there,
//                         no stale workspace-context/locked/ directory (older
//                         scaffolds created it there; only shared/locked/ is
//                         read — empty it is safe to delete, files in it never
//                         load), the template-modification registry sane:
//                         legacy workspace.json keys, keys that escape
//                         .claude/, and registrations the workspace abandoned
//                         are info, a registry that doesn't parse is a
//                         warning (gh:194), one info line for the sessions a
//                         workspace still holds under the legacy session
//                         lifecycle, decided by the sessions directory alone,
//                         one info line for each workspace.disabledHooks
//                         name that matches no shipped hook — an entry that
//                         switches nothing off — and one for each rule held
//                         under both names, an active .md with a .skip beside
//                         it that loads nothing and no update rewrites
//                         (gh:309). The gh account a workspace runs as
//                         (workspace.forge.account,
//                         workspace.tracker.account, gh:278): one that
//                         refuses is an issue, like a malformed writeIdentity;
//                         gh's active account being none of them, or the
//                         forge having one while a github-issues tracker has
//                         no identity of its own, is a warning
//   4. git              — launcher on its default branch with a clean tracked
//                         tree. Audited from a linked worktree (a task
//                         worktree), the launcher-level questions — the
//                         launcher's branch and dirty tree, manifest repos
//                         cloned — are asked against the launcher (the parent
//                         of the git common dir), while the worktree's own
//                         branch is only named in an info line and its dirty
//                         tracked tree is skipped as info: in-flight work, not
//                         drift (gh:183). The launcher's
//                         .claude/skills/workspace-update/ modification an
//                         --upgrade leaves when its content equals the staged
//                         payload's is the expected bootstrap, reported as
//                         info, never a dirty-tree warning (gh:190). Leftover
//                         Claude Code agent worktrees (worktree-agent-*
//                         branches, gh:205) are each listed as info with the
//                         facts and a strict removable verdict that fails
//                         closed — worktree integrity, clean, own-work
//                         analysis against the default branch (merge
//                         commits, git-cherry patch-id landing), locked,
//                         idle over an hour, chat-record claims (unreadable
//                         records block removal) — also exposed as
//                         summary.agentWorktrees for --json
//   5. auto-files       — workspace-context catalogs current, and canonical
//                         where the builder writes it: a rule under
//                         .claude/rules/. A generated copy still at its old
//                         path, workspace-context/canonical.md, is an issue:
//                         a CLAUDE.md that still imports it loads canonical a
//                         second time. So is a file of the workspace's own at
//                         either path, which the builder refuses to write
//                         over. (The same semantics as
//                         build-workspace-context.mjs --check.)
//   6. budget           — always-loaded context within
//                         workspace.alwaysLoadedBudgetBytes
//   7. freshness        — template version vs the npm registry: an outdated
//                         template is a warning; a pre-release the install
//                         does not compare against (a release candidate,
//                         for a workspace on the newest beta) is info
//   8. team             — the team roster (workspace.team, gh:133): the
//                         roster itself is consistent, every team-member/
//                         folder belongs to a member (an alias's folder is
//                         a split to merge), and this machine's
//                         workspace.user, git email and forge login agree
//                         with it. No roster, no checks — one ✓ line says so.
//                         With no account set anywhere and a forge login on
//                         workspace.user's entry that gh does not have
//                         active, one info hints at workspace.forge.account,
//                         and at workspace.tracker.account over a
//                         github-issues tracker
//
// Severity, and what each means for the exit code:
//   issue   — broken references, unparseable files, structural violations:
//             something that must be fixed. Any issue → exit 1.
//   warning — state drift a human should look at (uncommitted changes,
//             stale context, over budget) that breaks nothing.
//   info    — expected or ambient conditions (machine-local files absent,
//             optional stubs, untracked paths, a pre-release on offer).
//
// Rather than re-implementing, the checks reuse the shipped helpers:
// context-footprint.mjs (measure/readBudget/resolveImports) for sections 1
// and 6, build-workspace-context.mjs (regenerateAll/fingerprint) and
// lib/canonical-rule.mjs for section 5, lib/freshness.mjs (refreshIfStale) for
// section 7, and lib/team-roster.mjs for section 8 and the account checks.
// Subprocesses run with an argv array: git throughout, gh once from its
// config file for the account checks, and the forge CLI (gh or glab) once
// over the network, for section 8's login lookup.
//
// Two checks use the network, and --offline skips both. Section 7 asks the
// npm registry, and refreshIfStale also rewrites the
// local-only-template-freshness.md banner and the version cache, the same
// writes /maintenance section 7 has always made. Section 8 asks the forge
// who this machine is signed in as, and only when there is a roster and a
// workspace.user to compare it with. The account checks ask gh only for the
// account it has active (`gh config get`, read from its config file), which
// is no network read, so --offline keeps them. gh is asked at most once a
// run, and only when something is there to compare the answer with.
//
// Usage:
//   node maintenance-audit.mjs [--root <dir>] [--json] [--offline]
//                              [--changed <path-or-list-file>]...
//
//   --root <dir>   workspace root; defaults to the current working directory.
//                  Never derived from this script's location — the upgrade
//                  payload runs this file from
//                  <workspace>/.workspace-update/.claude/skills/ulysses/scripts/.
//   --json         emit { issues: [{section,severity,file,message,
//                  fromUpdate?}], summary } instead of the human report
//   --offline      skip section 7 and section 8's forge login lookup (no
//                  network, no banner/cache writes)
//   --changed      mark findings whose file is in the list with
//                  fromUpdate: true ("(from this update)" in text). The value
//                  is one path, or a file containing a newline-separated path
//                  list (recognized when the value names an existing file
//                  whose every non-empty line is whitespace-free). Repeatable.
//
// Exit codes: 0 — no issue-severity findings; 1 — at least one; 2 — argument
// or filesystem error before any check ran.

import { existsSync, readFileSync, readdirSync, statSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { measure, readBudget, resolveImports } from './context-footprint.mjs';
import {
  regenerateAll,
  fingerprint,
  gitIgnoredPaths,
  readIgnorePrefixes,
  isIgnored,
} from './build-workspace-context.mjs';
import {
  canonicalPlacement,
  blockedCanonicalFix,
  CANONICAL_RULE_PATH,
  LEGACY_CANONICAL_PATH,
} from '../lib/canonical-rule.mjs';
import { hashBytes, readBaseline } from './template-baseline.mjs';
import { readTemplateModifications } from './template-modifications.mjs';
import { identityFor } from './write-identity.mjs';
import { refreshIfStale } from '../lib/freshness.mjs';
import { channelOf, compareVersions } from '../lib/registry-check.mjs';
import { latestClaudeCodeVersion } from './workspace-diagnostics.mjs';
import { parseSessionContent } from '../lib/session-frontmatter.mjs';
import { listLegacySessions } from '../hooks/_utils.mjs';
import {
  normalizeRoster,
  identityFindings,
  folderFindings,
  listTeamFolders,
  readGitEmail,
  readForgeLogin,
  readActiveGhLogin,
  isGitHubLogin,
  lookup,
  memberByForge,
  workspaceAccounts,
  accountMismatchLine,
} from '../lib/team-roster.mjs';
import { wantsHelp, printUsage } from '../lib/usage.mjs';

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch { return false; }
}

const SECTIONS = [
  { key: 'cross-reference', n: 1, label: 'Cross-references', ok: 'skills and @-imports consistent with CLAUDE.md' },
  { key: 'frontmatter', n: 2, label: 'Frontmatter', ok: 'context files parse and reference live branches and repos' },
  { key: 'structure', n: 3, label: 'Workspace structure', ok: 'layout matches the workspace structure' },
  { key: 'git', n: 4, label: 'Git state', ok: 'on the default branch, tracked tree clean' },
  { key: 'auto-files', n: 5, label: 'Context auto-files', ok: 'index.md and canonical.md current' },
  { key: 'budget', n: 6, label: 'Always-loaded budget', ok: '' },
  { key: 'freshness', n: 7, label: 'Template freshness', ok: '' },
  { key: 'team', n: 8, label: 'Team identity', ok: '' },
];

const STALE_DAYS = 7;
const KB = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
// What section 7 calls a pre-release it offers: the `rc` tag is a release
// candidate, any other pre-release goes by the generic name.
const prereleaseNoun = (version) => (channelOf(version) === 'rc' ? 'release candidate' : 'pre-release');

function toPosix(p) {
  return p.split(sep).join('/');
}

/** Normalize a possibly-relative, possibly-absolute path against the root. */
function toRootRelative(absRoot, value) {
  const rel = relative(absRoot, resolve(absRoot, value));
  return rel.startsWith('..') ? toPosix(value) : toPosix(rel);
}

// An import of a generated catalog: section 5 is what reports it missing or
// stale, so section 1 does not also call it a dangling reference.
function isAutoFileRel(rel, wcDir) {
  return rel === `${wcDir}/index.md`
    || rel === `${wcDir}/canonical.md`
    || rel === CANONICAL_RULE_PATH
    || new RegExp(`^${wcDir}/team-member/[^/]+/index\\.md$`).test(rel);
}

// How to say "run the builder" in a finding, by where a workspace reaches it.
const REBUILD = 'run node .claude/skills/ulysses/scripts/build-workspace-context.mjs --write';

// The hooks that run in-process from the plugin's hooks module, by name. A
// copy of this audit staged without the list (an older payload) reads none.
const FUNCTION_HOOKS = await import('../hooks/_function-hooks.mjs')
  .then((module) => module.FUNCTION_HOOKS ?? [])
  .catch(() => []);

/**
 * The hooks this template ships, by name — the name a workspace.json
 * `disabledHooks` entry uses: each non-test, non-underscore .mjs file in
 * hooks/, the directory of the _utils.mjs this audit imports, together with
 * the function hooks hooks/_function-hooks.mjs lists. Null when no shipped
 * hook can be read there: a location that stages only part of the tree has
 * nothing to judge the list against.
 */
function shippedHookNames() {
  let entries = [];
  try {
    entries = readdirSync(fileURLToPath(new URL('../hooks/', import.meta.url)), { withFileTypes: true });
  } catch {
    entries = [];
  }
  const names = entries
    .filter((e) => e.isFile() && e.name.endsWith('.mjs') && !e.name.endsWith('.test.mjs') && !e.name.startsWith('_'))
    .map((e) => e.name.slice(0, -'.mjs'.length));
  const all = new Set([...names, ...FUNCTION_HOOKS]);
  return all.size === 0 ? null : all;
}

/**
 * The skills a workspace can call, sorted by name and named once each:
 * [{ name, dir }], with `dir` the skill's directory relative to the root.
 *
 * They sit in two places under .claude/skills/. A workspace's own skill is a
 * subdirectory there. A subdirectory holding .claude-plugin/plugin.json is a
 * skills-dir plugin — the Ulysses machinery arrives as one — which is no
 * skill itself and keeps the skills it ships under its own skills/.
 */
function installedSkills(absRoot) {
  const skillsDir = join(absRoot, '.claude', 'skills');
  let entries;
  try {
    entries = readdirSync(skillsDir);
  } catch {
    return []; // no skills directory: nothing is installed
  }
  const isDir = (path) => {
    try { return statSync(path).isDirectory(); } catch { return false; }
  };
  const found = new Map();
  const record = (name, dir) => {
    if (!found.has(name)) found.set(name, dir);
  };
  for (const name of entries.sort()) {
    const full = join(skillsDir, name);
    if (!isDir(full)) continue;
    if (existsSync(join(full, '.claude-plugin', 'plugin.json'))) {
      const shipped = join(full, 'skills');
      let names = [];
      try { names = readdirSync(shipped); } catch { /* a plugin that ships no skills */ }
      for (const skill of names.sort()) {
        if (isDir(join(shipped, skill))) record(skill, `.claude/skills/${name}/skills/${skill}`);
      }
    } else {
      record(name, `.claude/skills/${name}`);
    }
  }
  return [...found].map(([name, dir]) => ({ name, dir }));
}

/** Extract one `## heading` section, or null when the heading is absent. */
function extractHeadingSection(text, heading) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^##\s/.test(l));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

/**
 * Run the audit. Returns { issues, summary }; throws only on filesystem
 * errors that make the whole run impossible, never for what it finds.
 * fetchFn/nowFn are injectable so tests never touch the network or the wall
 * clock, hostVersionFn so they never read the machine's transcripts, and
 * forgeLoginFn/activeLoginFn so they never ask a forge CLI: activeLoginFn
 * answers gh's active GitHub login, or null when there is none to read.
 */
export async function runAudit({
  root = '.',
  changed = [],
  offline = false,
  fetchFn = fetch,
  nowFn = () => new Date(),
  hostVersionFn = (absRoot) => latestClaudeCodeVersion({ root: absRoot }),
  forgeLoginFn = (wsCfg) => readForgeLogin(wsCfg),
  activeLoginFn = () => readActiveGhLogin(),
} = {}) {
  const absRoot = resolve(root);
  const changedSet = new Set(changed.map((c) => toRootRelative(absRoot, c)));
  const findings = [];
  // Identical findings are reported once (gh:180 fix round): a file reached
  // through two walk roots must not double-report. (The dogfood run's
  // apparent duplicates were subtler still: one release branch is referenced
  // by both its notes-* and questions-* archive artifacts, so the same
  // message appeared under two file paths. Scoping section 2 to live content
  // removes those; this guard removes the exact kind.) The key is a JSON
  // array — a structural delimiter, never a byte that could appear in the
  // values (NUL separators made git treat this file as binary).
  const seenFindings = new Set();
  // opts.noFromUpdate: expected-absent findings (a machine-local import
  // missing inside a task worktree) stay ambient info even when their file
  // is on the --changed list — the update did not cause them (gh:190).
  const add = (section, severity, file, message, opts = {}) => {
    const key = JSON.stringify([section, severity, file, message]);
    if (seenFindings.has(key)) return;
    seenFindings.add(key);
    findings.push({
      section,
      severity,
      file,
      message,
      ...(changedSet.has(file) && !opts.noFromUpdate ? { fromUpdate: true } : {}),
    });
  };

  // ---------- shared inputs ----------

  let wsConfig = null;
  const wsJsonPath = join(absRoot, 'workspace.json');
  if (existsSync(wsJsonPath)) {
    try {
      wsConfig = JSON.parse(readFileSync(wsJsonPath, 'utf8'));
    } catch (err) {
      add('structure', 'issue', 'workspace.json', `workspace.json does not parse: ${err.message}`);
    }
  }
  const ws = wsConfig?.workspace && typeof wsConfig.workspace === 'object' ? wsConfig.workspace : {};
  const reposManifest = wsConfig?.repos && typeof wsConfig.repos === 'object' ? wsConfig.repos : {};
  const wcDir = typeof ws.workspaceContextDir === 'string' && ws.workspaceContextDir ? ws.workspaceContextDir : 'workspace-context';
  const sessionsDir = typeof ws.workSessionsDir === 'string' && ws.workSessionsDir ? ws.workSessionsDir : 'work-sessions';

  // gh's active account (gh:278): read at most once a run, and only when a
  // check has something to compare it with — an account in workspace.json,
  // or a roster entry holding a forge login. It is a fact about this
  // machine, so nothing that rests on it is "(from this update)".
  let ghAccountRead = false;
  let ghAccountLogin = null;
  const ghAccount = () => {
    if (!ghAccountRead) {
      ghAccountRead = true;
      let login = null;
      try { login = activeLoginFn(); } catch { /* an answer that cannot be had is no account */ }
      ghAccountLogin = isGitHubLogin(login) ? login : null;
    }
    return ghAccountLogin;
  };

  const git = (args) => spawnSync('git', args, { cwd: absRoot, encoding: 'utf8' });
  const gitInfo = (() => {
    const inside = git(['rev-parse', '--is-inside-work-tree']);
    if (inside.status !== 0 || String(inside.stdout).trim() !== 'true') return { isRepo: false };
    const cur = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = cur.status === 0 ? cur.stdout.trim() : null;
    // The launcher's default branch: the remote's HEAD when there is one
    // (origin/main → main), else the configured init default, else main.
    let defaultBranch = null;
    const sym = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    if (sym.status === 0 && sym.stdout.trim()) {
      const parts = sym.stdout.trim().split('/');
      defaultBranch = parts.slice(1).join('/') || parts[0];
    } else {
      const cfg = git(['config', '--get', 'init.defaultBranch']);
      defaultBranch = cfg.status === 0 && cfg.stdout.trim() ? cfg.stdout.trim() : 'main';
    }
    const status = git(['status', '--porcelain']);
    const porcelain = status.status === 0
      ? status.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
      : [];
    const branches = git(['branch', '--all', '--format=%(refname:short)']);
    // A linked worktree (a task worktree of the workspace repo) has its own
    // git dir under the repo's common dir, so the two rev-parse paths differ.
    // Launcher-level state — cloned repos, the launcher's branch — lives at
    // the launcher, the parent of the common dir; the worktree's own branch
    // and dirty tree are expected mid-task, not drift (gh:183).
    let launcherRoot = null;
    let launcherBranch = null;
    let launcherPorcelain = [];
    const gd = git(['rev-parse', '--git-dir']);
    const cd = git(['rev-parse', '--git-common-dir']);
    if (gd.status === 0 && cd.status === 0) {
      const resolveGitPath = (p) => {
        try { return realpathSync(resolve(absRoot, p.trim())); } catch { return null; }
      };
      const gitDir = resolveGitPath(gd.stdout);
      const commonDir = resolveGitPath(cd.stdout);
      if (gitDir && commonDir && gitDir !== commonDir) {
        launcherRoot = dirname(commonDir);
        const lb = spawnSync('git', ['-C', launcherRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
        launcherBranch = lb.status === 0 ? lb.stdout.trim() : null;
        const ls = spawnSync('git', ['-C', launcherRoot, 'status', '--porcelain'], { encoding: 'utf8' });
        if (ls.status === 0) {
          launcherPorcelain = ls.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
        }
      }
    }
    return {
      isRepo: true,
      branch,
      defaultBranch,
      porcelain,
      branches: new Set(branches.status === 0 ? branches.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : []),
      launcherRoot,
      launcherBranch,
      launcherPorcelain,
    };
  })();

  // ---------- 3. structure ----------

  // Names that hold no content when found in a directory the audit judges empty.
  const HOUSEKEEPING_FILES = new Set(['.gitkeep', '.keep', '.DS_Store', 'Thumbs.db']);

  if (!existsSync(wsJsonPath)) add('structure', 'issue', 'workspace.json', 'workspace.json is missing');
  // A malformed writeIdentity or account (gh:254, gh:278) stops every forge
  // or tracker operation at adapter construction — failing closed by design
  // — so the audit names it before the next /complete-work runs into it.
  // The block's type is workspace.json's alone here: a GitLab type an
  // adapter would infer from a repo's origin is not read, so an account on
  // such a forge passes this check and is refused when the forge is built.
  const blockOf = (kind) => (ws[kind] && typeof ws[kind] === 'object' ? ws[kind] : null);
  const forge = blockOf('forge');
  const tracker = blockOf('tracker');
  const refused = new Set();
  for (const kind of ['forge', 'tracker']) {
    try {
      identityFor(blockOf(kind) ?? undefined, kind);
    } catch (err) {
      refused.add(kind);
      add('structure', 'issue', 'workspace.json', `${err.message} — every ${kind} operation refuses until it is fixed`);
    }
  }
  // The gh account a workspace runs as (gh:278). gh keeps one active
  // account per machine and any session may switch it, so an account is
  // worth comparing with the active one: when they differ Ulysses still runs
  // as the account, but a bare gh command in a chat does not, and the 403
  // or 404 that follows reads as a permission problem. And each block sets
  // its own identity — the tracker takes nothing from the forge — so a forge
  // account over a GitHub tracker with no identity of its own leaves the
  // issue operations on the active account. Both are warnings: nothing is
  // broken until a call is made that the active account cannot make. A block
  // that refused above takes part in neither: its account is not one the
  // workspace runs as, and the issue has said all there is to say about it.
  const accounts = workspaceAccounts(wsConfig).filter((a) => !refused.has(a.kind));
  if (accounts.length > 0) {
    const mismatch = accountMismatchLine(accounts, ghAccount());
    if (mismatch) add('structure', 'warning', 'workspace.json', mismatch, { noFromUpdate: true });
  }
  const forgeAccount = accounts.find((a) => a.kind === 'forge')?.account;
  if (forgeAccount && tracker?.type === 'github-issues' && tracker.account == null && tracker.writeIdentity == null) {
    add('structure', 'warning', 'workspace.json',
      `workspace.forge.account is "${forgeAccount}" but the tracker has neither account nor writeIdentity, so its issue operations still run as gh's active account `
      + `— set workspace.tracker.account to the account the tracker repo belongs to ("${forgeAccount}" when it is the same one)`);
  }
  if (!existsSync(join(absRoot, 'CLAUDE.md'))) {
    add('structure', 'issue', 'CLAUDE.md', 'CLAUDE.md is missing — cross-reference checks skipped');
  }
  if (!existsSync(join(absRoot, wcDir))) {
    add('structure', 'warning', wcDir, `${wcDir}/ does not exist — team knowledge lives there`);
  }
  // The two directories every workspace has under .claude/. The scripts,
  // hooks and agents are not among them: they ship inside the Ulysses
  // plugin, under skills/, and a workspace with none of its own has no
  // scripts directory to miss.
  for (const dir of ['rules', 'skills']) {
    if (!existsSync(join(absRoot, '.claude', dir))) {
      add('structure', 'warning', `.claude/${dir}`, `.claude/${dir}/ does not exist — the workspace structure expects it`);
    }
  }

  // The Claude Code floor the Ulysses plugin declares (gh:199). Below it the
  // host takes the whole plugin off, skills and hooks alike, so nothing else
  // says why /start-work is unknown. The host is the version the workspace's
  // newest transcript names; an unknown one, or an engines range other than
  // `>=X.Y.Z`, claims nothing.
  {
    const manifest = '.claude/skills/ulysses/.claude-plugin/plugin.json';
    let range = null;
    try {
      range = JSON.parse(readFileSync(join(absRoot, manifest), 'utf8'))?.engines?.['claude-code'] ?? null;
    } catch {
      range = null; // no plugin, or a manifest section 3 reports elsewhere
    }
    const floor = typeof range === 'string' ? /^>=\s*(\d+\.\d+\.\d+)$/.exec(range.trim())?.[1] ?? null : null;
    let host = null;
    try {
      host = floor === null ? null : hostVersionFn(absRoot);
    } catch {
      host = null;
    }
    if (floor !== null && typeof host === 'string' && /^\d+\.\d+\.\d+/.test(host) && compareVersions(host, floor) < 0) {
      add('structure', 'warning', manifest,
        `this workspace last ran on Claude Code ${host}, and the Ulysses plugin needs ${floor} or later — below it the plugin does not load: no Ulysses skills, and no hooks. Update Claude Code.`);
    }
  }

  // A locked/ directory directly under workspace-context/ is a leftover from
  // older scaffolds, which created it there. canonical.md, the index,
  // /promote and the subagent hook all go through shared/locked/, so nothing
  // loads from it: empty, it is safe to delete; holding files, they never
  // load and belong in shared/locked/. Two are left alone, so those claims
  // stay true — a symlink, which may be a deliberate alias of shared/locked/,
  // and a directory CLAUDE.md's import graph reaches, as in a workspace moved
  // to workspace-context/ by hand before canonical.md existed. Judged in the
  // audited tree only. Nothing is deleted or moved here; that is cleanup's
  // call.
  {
    const staleLocked = join(absRoot, wcDir, 'locked');
    const files = [];
    const walk = (dir, prefix) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        // Dirents do not follow links, so a symlinked subdirectory cannot loop.
        if (entry.isDirectory()) walk(join(dir, entry.name), `${prefix}${entry.name}/`);
        // Housekeeping files hold no content, so a directory of only these
        // still reads as empty and safe to delete.
        else if (!HOUSEKEEPING_FILES.has(entry.name)) files.push(`${prefix}${entry.name}`);
      }
    };
    let present = false;
    try {
      if (lstatSync(staleLocked).isDirectory()) {
        walk(staleLocked, '');
        present = true;
      }
    } catch { /* absent or unreadable — nothing to judge */ }
    // CLAUDE.local.md counts too: a file one user imports does load for them.
    const imported = present && ['CLAUDE.md', 'CLAUDE.local.md']
      .map((name) => join(absRoot, name))
      .filter((file) => existsSync(file))
      .some((file) => resolveImports(file, new Set([file]), [])
        .some((p) => p === staleLocked || p.startsWith(staleLocked + sep)));
    if (present && !imported) {
      files.sort();
      const shown = files.slice(0, 5).join(', ') + (files.length > 5 ? ', …' : '');
      add('structure', 'warning', `${wcDir}/locked`, files.length === 0
        ? 'is empty — a leftover from an old scaffold that created it at the wrong path; nothing reads it, so it is safe to delete'
        : `holds ${files.length} file(s) that never load (${shown}) — canonical.md is built from ${wcDir}/shared/locked/ only; `
          + 'move the ones that belong in canonical there, then remove the directory');
    }
  }
  // Cloned repos live at the launcher. From a task worktree the audit root's
  // own repos/ holds only nested worktrees, if anything — resolve the clone
  // check against the launcher (gh:183).
  const reposRoot = gitInfo.launcherRoot ?? absRoot;
  for (const name of Object.keys(reposManifest)) {
    if (!existsSync(join(reposRoot, 'repos', name))) {
      add('structure', 'warning', 'workspace.json', `repo '${name}' is in the manifest but repos/${name}/ is not cloned`);
    }
  }

  // Template-modification registry (gh:194), still under section 3 — it is
  // workspace structure: which files the workspace owns outright and which
  // template files it deliberately edits, and why. Legacy workspace.json
  // keys awaiting migration, keys that escape .claude/ (the registry covers
  // .claude/ paths only), and registrations the workspace has abandoned are
  // info (all are /workspace-update offers, nothing is broken); a registry
  // that doesn't parse silently disables its exclusions and reasons, which
  // is worth a warning.
  {
    const mods = readTemplateModifications(absRoot);
    if (mods.parseError !== null) {
      add('structure', 'warning', '.claude/template-modifications.json',
        `does not parse (${mods.parseError}) — localFiles exclusions and modification reasons are being ignored; fix the JSON`);
    }
    if (mods.legacyKeys.length > 0) {
      add('structure', 'info', 'workspace.json',
        `legacy template-modification key(s) still present: ${mods.legacyKeys.map((k) => `workspace.${k}`).join(', ')} — /workspace-update offers to migrate them into .claude/template-modifications.json`);
    }
    if (mods.ignoredKeys.length > 0) {
      add('structure', 'info', '.claude/template-modifications.json',
        `key(s) outside .claude/ are ignored: ${mods.ignoredKeys.join(', ')} — the registry covers .claude/ paths only (root files are handled by their own merge paths); drop or fix them`);
    }
    const entries = Object.entries(mods.modifications);
    if (entries.length > 0) {
      const baseline = readBaseline(absRoot);
      if (baseline) {
        for (const [key, reason] of entries) {
          const rel = `.claude/${key}`;
          // An optional rule the workspace activated is installed under its
          // active name, while the baseline records it under the .skip the
          // template ships and not under the .md: that entry is the one the
          // active file is held against. The mark for tracking activated
          // rules (gh:306) makes no difference here. The entry says what the
          // template last shipped either way, and a file equal to it has
          // lost its edit.
          const skipEntry = rel.startsWith('.claude/rules/') && rel.endsWith('.md') ? `${rel}.skip` : null;
          const baselineHash = baseline.files[rel]
            ?? (skipEntry === null ? undefined : baseline.files[skipEntry]);
          const installed = join(absRoot, rel);
          // Stale = the installed file is back to exactly what the template
          // last shipped (its baseline hash): the recorded edit is gone. A
          // missing file is NOT stale — a deliberate deletion is a live
          // decision the next update's deletedLocally ask will explain with
          // this very reason — and neither is a key naming a directory:
          // only regular files compare.
          if (typeof baselineHash !== 'string') continue;
          let st;
          try { st = statSync(installed); } catch { continue; }
          if (!st.isFile()) continue;
          if (hashBytes(readFileSync(installed)) === baselineHash) {
            add('structure', 'info', '.claude/template-modifications.json',
              `entry for ${rel} is stale — the file matches the template baseline again, the recorded edit is gone (reason: ${reason}); drop the entry`);
          }
        }
      }
    }
  }
  // Sessions still under the legacy session lifecycle. New work is always a
  // task, so an entry under the sessions directory is work that predates the
  // task lifecycle and has yet to be drained — expected, not broken, hence
  // one info line for the whole set, naming where to start. Dot entries
  // (.archived/) are the migration's own and do not count, and
  // workspace.sessionModel is never consulted: the key selects nothing. The
  // sessions directory lives at the launcher, so an audit run from a task
  // worktree reads it from there, like the cloned repos above.
  {
    const legacy = listLegacySessions(gitInfo.launcherRoot ?? absRoot);
    if (legacy.length > 0) {
      add('structure', 'info', sessionsDir,
        `${legacy.length} work session(s) under the old session model: ${legacy.join(', ')} — /migrate-sessions can inventory and drain them`);
    }
  }
  // workspace.disabledHooks is where a workspace switches off a hook the
  // Ulysses plugin registers. An entry naming no shipped hook — a typo, or a
  // hook a later template renamed or removed — switches nothing off while
  // reading as though a guard were off, so each is one info line. An entry
  // that is not a string is not a name and is passed over. The hooks are read
  // from the tree this audit ships in, never from the audited workspace: the
  // question is what this version ships, whatever the workspace has left.
  if (Array.isArray(ws.disabledHooks)) {
    const shipped = shippedHookNames();
    if (shipped) {
      for (const name of ws.disabledHooks) {
        if (typeof name === 'string' && !shipped.has(name)) {
          add('structure', 'info', 'workspace.json',
            `workspace.disabledHooks names '${name}', which matches no shipped hook — the entry switches nothing off; remove it or correct the name`);
        }
      }
    }
  }
  // A rule the workspace holds under both names: activated by a copy
  // instead of a rename, or with a .skip an earlier update put back
  // (gh:309). Only the .md loads — the .skip beside it does nothing, and no
  // update rewrites it — so nothing is broken: each pair is one info line,
  // on the .skip, which is the workspace's to delete. Regular files under
  // rules/ only; a .md.skip anywhere else has no active twin.
  {
    const rulesDir = join(absRoot, '.claude', 'rules');
    const isFile = (name) => {
      try { return statSync(join(rulesDir, name)).isFile(); } catch { return false; }
    };
    let names = [];
    try { names = readdirSync(rulesDir).sort(); } catch { /* no rules directory: found above */ }
    for (const name of names) {
      if (!name.endsWith('.md') || !isFile(name) || !isFile(`${name}.skip`)) continue;
      add('structure', 'info', `.claude/rules/${name}.skip`,
        `sits beside the active rules/${name} — the .md is the rule that loads and this .skip does nothing; delete it if it is not wanted`);
    }
  }

  // ---------- 1. cross-reference ----------

  const claudeMdPath = join(absRoot, 'CLAUDE.md');
  if (existsSync(claudeMdPath)) {
    const text = readFileSync(claudeMdPath, 'utf8');
    const skills = installedSkills(absRoot);
    const installed = skills.map((skill) => skill.name);

    const skillsSection = extractHeadingSection(text, 'Skills');
    // Claude Code built-in commands can be mentioned alongside skills
    // without being workspace skills — never treat one as a list entry.
    const BUILTIN_COMMANDS = new Set([
      'goal', 'rename', 'clear', 'compact', 'help', 'config', 'permissions',
      'model', 'review', 'memory', 'init', 'doctor', 'hooks', 'mcp', 'agents',
      'resume', 'exit',
    ]);
    const listed = new Set();
    if (skillsSection !== null) {
      // Only a list entry counts as a skill reference: a line whose first
      // backticked token starts with `/name` (the token may carry argument
      // hints, as in `/start-work [handoff|blank]`). A `/name` mentioned
      // inside prose — the /goal-driven-work entry referencing the built-in
      // /goal — is not a skill claim and must not be flagged (gh:180 fix
      // round).
      for (const m of skillsSection.matchAll(/^\s*-\s+`\/([a-z0-9][a-z0-9-]*)[^`]*`/gm)) {
        if (!BUILTIN_COMMANDS.has(m[1])) listed.add(m[1]);
      }
    }
    for (const name of installed) {
      const isListed = skillsSection !== null ? listed.has(name) : text.includes(`/${name}`);
      if (!isListed) {
        add('cross-reference', 'issue', `${skills.find((skill) => skill.name === name).dir}/SKILL.md`,
          `skill /${name} is installed but not listed in CLAUDE.md — sessions cannot discover it`);
      }
    }
    for (const name of listed) {
      if (!installed.includes(name)) {
        add('cross-reference', 'issue', 'CLAUDE.md',
          `CLAUDE.md lists /${name} but no skill of that name is installed under .claude/skills/ or the Ulysses plugin's skills/`);
      }
    }

    // Dangling @-imports across CLAUDE.md's import graph.
    const missing = [];
    resolveImports(claudeMdPath, new Set([claudeMdPath]), missing);
    for (const spec of missing) {
      const posix = toPosix(spec);
      const base = posix.split('/').pop();
      if (base.startsWith('local-only-')) {
        // Machine-local files never materialize inside a task worktree (the
        // update flow audits from one), so this is ambient, never something
        // the update caused (gh:190).
        add('cross-reference', 'info', 'CLAUDE.md', `@${posix} is absent — machine-local, expected on other machines`, { noFromUpdate: true });
      } else if (posix === 'CODEBASE.md') {
        add('cross-reference', 'info', 'CLAUDE.md', '@CODEBASE.md is absent — the next /workspace-update drops the include, or codebase-map.mjs --write regenerates the map');
      } else if (posix === LEGACY_CANONICAL_PATH) {
        // The builder writes canonical as a rule and deletes this file, so
        // the line includes nothing. It stays a while: an update drops an
        // include only once its target is gone, so it is the update after
        // the one that moved the file that drops this one.
        add('cross-reference', 'info', 'CLAUDE.md',
          `@${posix} loads nothing — canonical is generated at ${CANONICAL_RULE_PATH} now and loads from there; the next /workspace-update offers to drop this line`);
      } else if (isAutoFileRel(posix, wcDir)) {
        continue; // section 5 owns the auto-generated artifacts
      } else {
        add('cross-reference', 'issue', 'CLAUDE.md', `@${posix} is imported by CLAUDE.md but does not exist`);
      }
    }
  }

  // ---------- 2. frontmatter ----------

  (() => {
    const files = [];
    const walk = (dir) => {
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir).sort()) {
        const full = join(dir, name);
        let st; try { st = statSync(full); } catch { continue; }
        if (st.isDirectory()) walk(full);
        else if (st.isFile() && name.endsWith('.md')) files.push(full);
      }
    };
    walk(join(absRoot, wcDir));
    if (files.length === 0) return; // a missing wcDir is section 3's finding

    const rels = files.map((f) => toPosix(relative(absRoot, f)));
    // Reuses build-workspace-context's batched check-ignore: gitignored .md
    // files are machine-local (local-only-* drafts, per-user indexes) and
    // not audited. No git → empty set → everything local gets audited.
    const ignored = gitIgnoredPaths(absRoot, rels);

    // Live-content scoping (gh:180 fix round): historical material is not
    // audited. Release archives reference branches that are gone by design
    // and predate frontmatter conventions, so auditing them buried a healthy
    // workspace under ~85 findings. Historical means: excluded from the
    // index by .indexignore (same interpretation as build-workspace-context
    // — prefix per line, trailing slash matches a directory), or inside any
    // directory named archive/.
    const ignorePrefixes = readIgnorePrefixes(join(absRoot, wcDir));
    const isHistorical = (rel) => {
      if (!rel.startsWith(`${wcDir}/`)) return false;
      const relToWC = rel.slice(wcDir.length + 1);
      if (isIgnored(relToWC, ignorePrefixes)) return true;
      return relToWC.split('/').includes('archive');
    };

    // Resolved lifecycles are closed out, not defects — however many there
    // are, they surface as ONE info line, not one per file (gh:190).
    const resolvedFiles = [];
    for (let i = 0; i < files.length; i++) {
      const rel = rels[i];
      if (ignored.has(rel) || isHistorical(rel)) continue;
      if (rel.split('/').pop().startsWith('local-only-')) continue;
      if (isAutoFileRel(rel, wcDir)) continue;

      const content = readFileSync(files[i], 'utf8');
      if (!content.startsWith('---')) {
        add('frontmatter', 'warning', rel, 'no YAML frontmatter — workspace-context files carry it by convention');
        continue;
      }
      let parsed;
      try {
        parsed = parseSessionContent(content);
      } catch (err) {
        add('frontmatter', 'issue', rel, `frontmatter does not parse: ${err.message}`);
        continue;
      }
      const f = parsed.fields;

      // Branch liveness is a property of live files: a resolved or otherwise
      // closed-out file legitimately references a branch deleted at
      // completion. Only active — or unlabeled — files flag it.
      const branchIsLive = !f.lifecycle || f.lifecycle === 'active';
      if (branchIsLive && typeof f.branch === 'string' && f.branch && gitInfo.isRepo && !gitInfo.branches.has(f.branch)) {
        add('frontmatter', 'warning', rel, `branch '${f.branch}' no longer exists`);
      }
      const repoRefs = [];
      if (typeof f.repo === 'string') repoRefs.push(f.repo);
      if (typeof f.repos === 'string') repoRefs.push(f.repos);
      for (const r of Array.isArray(f.repos) ? f.repos : []) {
        if (typeof r === 'string') repoRefs.push(r);
        else if (r && typeof r === 'object' && typeof r.repo === 'string') repoRefs.push(r.repo);
      }
      for (const r of repoRefs) {
        if (r !== '.' && !(r in reposManifest)) {
          add('frontmatter', 'warning', rel, `references repo '${r}' which is not in workspace.json`);
        }
      }
      if (f.lifecycle === 'active' && typeof f.updated === 'string') {
        const t = Date.parse(f.updated);
        if (!Number.isNaN(t)) {
          const ageDays = (nowFn().getTime() - t) / 86400000;
          if (ageDays > STALE_DAYS) {
            add('frontmatter', 'warning', rel,
              `lifecycle active but not updated in ${Math.floor(ageDays)} days — stale candidate`);
          }
        }
      }
      if (f.lifecycle === 'resolved') {
        resolvedFiles.push(rel);
      }
      if ('confidence' in f && !['high', 'medium', 'low'].includes(f.confidence)) {
        add('frontmatter', 'warning', rel, `confidence '${f.confidence}' is not one of high, medium, low`);
      }
    }
    if (resolvedFiles.length > 0) {
      const names = resolvedFiles.slice(0, 3).map((rel) => rel.split('/').pop());
      add('frontmatter', 'info', wcDir,
        `${resolvedFiles.length} lifecycle resolved file(s) — confirm /complete-work has processed them (${names.join(', ')}${resolvedFiles.length > 3 ? ', …' : ''})`);
    }
  })();

  // ---------- 4. git state ----------

  const agentWorktrees = [];
  if (!gitInfo.isRepo) {
    add('git', 'info', '.', 'not a git repository — git checks skipped');
  } else {
    const dirty = gitInfo.porcelain.filter((l) => !l.startsWith('??'));
    const untracked = gitInfo.porcelain.filter((l) => l.startsWith('??'));
    if (gitInfo.launcherRoot) {
      // Auditing a task worktree: its feature branch and dirty
      // tree are the in-flight work itself, so only the worktree's own checks
      // are skipped — the launcher-level questions are still asked, and
      // answered against the launcher.
      add('git', 'info', '.',
        `auditing from a worktree ('${gitInfo.branch}') — launcher checks resolved against ${toPosix(gitInfo.launcherRoot)}`);
      if (gitInfo.launcherBranch === 'HEAD') {
        add('git', 'warning', '.', 'launcher is in detached HEAD — it sits on its default branch');
      } else if (gitInfo.launcherBranch && gitInfo.launcherBranch !== gitInfo.defaultBranch) {
        add('git', 'warning', '.',
          `launcher is on branch '${gitInfo.launcherBranch}' — it stays on its default branch ('${gitInfo.defaultBranch}')`);
      }
      // --upgrade replaces the launcher's workspace-update skill before the
      // payload is applied, and the merged PR delivers the same content back:
      // a modification that equals the staged payload's copy is the expected
      // bootstrap, not drift — info, and out of the dirty warning (gh:190).
      // The skill is replaced where the workspace has it: inside the Ulysses
      // plugin, or — on a workspace that has no plugin yet — as a project
      // skill beside where the plugin will go. The payload's copy always sits
      // inside its plugin tree, whichever place it was copied to.
      const porcelainPath = (line) => line.slice(line.indexOf(' ') + 1).split(' -> ')[0];
      const IN_PLUGIN = '.claude/skills/ulysses/skills/workspace-update/';
      const bootstrapLocations = [IN_PLUGIN, '.claude/skills/workspace-update/'];
      const bootstrapLocationOf = (path) => bootstrapLocations.find((loc) => path.startsWith(loc));
      const launcherDirty = gitInfo.launcherPorcelain.filter((l) => !l.startsWith('??'));
      const bootstrap = launcherDirty.filter((l) => {
        const p = porcelainPath(l);
        const location = bootstrapLocationOf(p);
        if (!location) return false;
        try {
          return hashBytes(readFileSync(join(gitInfo.launcherRoot, p)))
            === hashBytes(readFileSync(join(gitInfo.launcherRoot, '.workspace-update', IN_PLUGIN + p.slice(location.length))));
        } catch {
          return false; // no staged payload copy to compare against
        }
      });
      if (bootstrap.length > 0) {
        const replaced = [...new Set(bootstrap.map((l) => bootstrapLocationOf(porcelainPath(l)).replace(/\/$/, '')))];
        add('git', 'info', '.',
          `launcher's ${replaced.join(' and ')} replaced by --upgrade (matches the staged payload) — expected until the update merges`);
      }
      const drift = launcherDirty.filter((l) => !bootstrap.includes(l));
      if (drift.length > 0) {
        const paths = drift.slice(0, 5).map((l) => l.slice(l.indexOf(' ') + 1).replace(/ -> /, ' → '));
        add('git', 'warning', '.',
          `launcher has ${drift.length} tracked file(s) with uncommitted changes: ${paths.join(', ')}${drift.length > 5 ? ', …' : ''}`);
      }
      add('git', 'info', '.',
        'uncommitted-changes check skipped — the worktree is expected to carry in-flight changes');
    } else {
      if (gitInfo.branch === 'HEAD') {
        add('git', 'warning', '.', 'detached HEAD — the launcher sits on its default branch');
      } else if (gitInfo.branch !== gitInfo.defaultBranch) {
        add('git', 'warning', '.',
          `on branch '${gitInfo.branch}' — the launcher stays on its default branch ('${gitInfo.defaultBranch}')`);
      }
      if (dirty.length > 0) {
        // Porcelain is "XY <path>" (the leading X is a space for unstaged
        // changes, and the line was trimmed), so the path starts after the
        // first space.
        const paths = dirty.slice(0, 5).map((l) => l.slice(l.indexOf(' ') + 1).replace(/ -> /, ' → '));
        add('git', 'warning', '.',
          `${dirty.length} tracked file(s) with uncommitted changes: ${paths.join(', ')}${dirty.length > 5 ? ', …' : ''}`);
      }
    }
    if (untracked.length > 0) {
      add('git', 'info', '.', `${untracked.length} untracked path(s) — gitignored content is not counted`);
    }

    // A project repo's task branches start from repos.{repo}.branch when it
    // is set, and a stale value fails silently: every task branch starts from
    // the wrong base. When the clone's origin/HEAD names another branch, say
    // so (gh:255). It is info, not a warning, because an integration branch
    // such as develop is a documented, deliberate choice. An unset value
    // already follows origin/HEAD, and a clone with no origin/HEAD has nothing
    // to compare against.
    for (const [name, entry] of Object.entries(reposManifest)) {
      const configured = entry && typeof entry.branch === 'string' ? entry.branch : '';
      const repoDir = join(reposRoot, 'repos', name);
      if (!configured || !existsSync(join(repoDir, '.git'))) continue;
      // The same lookup task-worktree.mjs's defaultBranchFor makes, inlined so
      // the audit's imports stay the small set a staged payload carries: an
      // origin/HEAD whose branch no longer exists on origin is stale, not a
      // default to compare against.
      const head = spawnSync('git', ['-C', repoDir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { encoding: 'utf8' });
      const named = head.status === 0 ? String(head.stdout).trim().replace(/^origin\//, '') : '';
      const live = named && spawnSync('git', ['-C', repoDir, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${named}`], { encoding: 'utf8' }).status === 0;
      const originDefault = live ? named : '';
      if (originDefault && originDefault !== configured) {
        add('git', 'info', 'workspace.json',
          `repos.${name}.branch is '${configured}' but origin's default branch is '${originDefault}' — `
          + `task branches in ${name} start from '${configured}'; unless that is deliberate, set it to '${originDefault}' or remove it to follow origin`);
      }
    }

    // Claude Code agent worktrees (gh:205): a subagent with worktree
    // isolation gets {repo}/.claude/worktrees/agent-{id}/ on a
    // worktree-agent-{id} branch, in the workspace repo and each project
    // repo. Claude Code removes a clean one when the subagent finishes and
    // sweeps the rest past cleanupPeriodDays — but the sweep keeps any
    // worktree holding work, and a subagent that commits without pushing is
    // exactly that, indefinitely. Each leftover is one info finding plus a
    // summary.agentWorktrees entry, and the script decides removal: facts
    // carry a strict removable verdict with the reasons behind it, and
    // cleanup offers removal only for removable: true — safety rests on the
    // script, not on prose re-deriving the facts. The branch prefix and the
    // path shape together keep task worktrees (feature/bugfix/chore
    // branches) and hand-added worktrees out of the list.
    const gitIn = (dir, args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    const inAgentSlot = (p) => {
      const parts = p.split(sep).join('/').split('/');
      for (let i = 1; i < parts.length - 1; i += 1) {
        if (parts[i] === 'worktrees' && parts[i - 1] === '.claude' && parts[i + 1].startsWith('agent-')) {
          return true;
        }
      }
      return false;
    };
    const agentEntries = (repoDir) => {
      const res = gitIn(repoDir, ['worktree', 'list', '--porcelain']);
      if (res.status !== 0) return [];
      const out = [];
      let cur = null;
      for (const line of String(res.stdout).split(/\r?\n/)) {
        if (!line) { cur = null; continue; }
        if (line.startsWith('worktree ')) {
          cur = { path: line.slice('worktree '.length), branch: null, locked: false, lockReason: null, prunable: false };
          out.push(cur);
        } else if (cur && line.startsWith('branch ')) {
          cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
        } else if (cur && line.startsWith('locked')) {
          cur.locked = true;
          cur.lockReason = line.slice('locked'.length).trim() || null;
        } else if (cur && line.startsWith('prunable')) {
          cur.prunable = true;
        }
      }
      return out.filter((w) => typeof w.branch === 'string'
        && w.branch.startsWith('worktree-agent-') && inAgentSlot(w.path));
    };
    // Native path resolution (Windows 8.3 short names) with a plain
    // fallback. On win32 the filesystem is case-insensitive and git may
    // spell a path with different casing than Node does, so real-path
    // comparisons there are case-insensitive too.
    const realPathNative = (p) => {
      try { return realpathSync.native(p); } catch { /* fall through */ }
      try { return realpathSync(p); } catch { /* fall through */ }
      return resolve(p);
    };
    const sameRealPath = (a, b) => {
      const x = realPathNative(a);
      const y = realPathNative(b);
      return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
    };
    // Counts arrive from git stdout; anything but a plain integer is a null
    // answer, never a coerced zero.
    const parseCount = (stdout) => {
      const t = String(stdout).trim();
      return /^[0-9]+$/.test(t) ? Number(t) : null;
    };
    // A repos/{name}/ directory that is not a git toplevel of its own would
    // make every git query walk up to the launcher and list the launcher's
    // worktrees under that repo's name — skip such directories entirely.
    const isOwnToplevel = (dir) => {
      const res = gitIn(dir, ['rev-parse', '--show-toplevel']);
      if (res.status !== 0) return false;
      return sameRealPath(String(res.stdout).trim(), dir);
    };
    // A worktree-agent-* branch a chat record still lists as a task belongs
    // to a chat, not to cleanup. The records are read directly (the same
    // layout chat-record.mjs owns) rather than imported, so the audit keeps
    // running from the upgrade payload, which stages only part of scripts/.
    // Every way a record can fail to be read — an unreadable chats
    // directory (anything but ENOENT), unparseable JSON, a tasks field
    // present but not an array — makes claims UNKNOWN, and unknown fails
    // closed: no agent worktree is removable while any record is unreadable.
    const claimedBranches = new Set();
    let claimsUnknown = false;
    {
      const chatsDir = join(reposRoot, 'workspace-scratchpad', 'chats');
      let names = [];
      try {
        names = readdirSync(chatsDir);
      } catch (err) {
        if (err?.code !== 'ENOENT') claimsUnknown = true;
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        let rec;
        try {
          rec = JSON.parse(readFileSync(join(chatsDir, name), 'utf8'));
        } catch {
          claimsUnknown = true;
          continue;
        }
        if (rec && rec.tasks !== undefined && !Array.isArray(rec.tasks)) {
          claimsUnknown = true;
          continue;
        }
        for (const t of Array.isArray(rec?.tasks) ? rec.tasks : []) {
          if (t && typeof t.branch === 'string') claimedBranches.add(t.branch);
        }
      }
    }
    const reposToScan = [
      { repo: '.', repoDir: reposRoot },
      ...Object.keys(reposManifest).map((name) => ({ repo: name, repoDir: join(reposRoot, 'repos', name) })),
    ];
    // git reports worktree paths as the filesystem spells them — a resolved
    // /private/var on macOS where the root arrived as /var, the long name of
    // a Windows 8.3 short path — so both sides go through the same native
    // realpath before relativizing. The plain JS realpath leaves a short
    // name as typed: an anchor still spelled that way never matched, and
    // every worktree was reported by its absolute path instead of its
    // root-relative one. A gone directory keeps its recorded spelling
    // (realPathNative's fallback) and reports as an absolute path rather
    // than being skipped.
    const reposAnchor = realPathNative(reposRoot);
    const asReal = realPathNative;
    // Idle gate: a worktree active within the last hour is not removable,
    // guarding a just-started agent even though Claude Code locks running
    // agent worktrees. Last activity is the newest of the directory's mtime
    // and the HEAD reflog's latest entry — under --date=unix the %gd
    // selector renders as HEAD@{<epoch-seconds>}, the entry's own time
    // (the commit's dates are something else entirely).
    const IDLE_MS = 60 * 60 * 1000;
    const lastActivityMs = (dir) => {
      let ms = NaN;
      try { ms = statSync(dir).mtimeMs; } catch { /* the directory may already be gone */ }
      const rl = gitIn(dir, ['reflog', 'show', '-1', '--date=unix', '--format=%gd', 'HEAD']);
      if (rl.status === 0) {
        const m = /@\{(\d+)\}/.exec(String(rl.stdout));
        if (m) ms = Math.max(ms, Number(m[1]) * 1000);
      }
      return ms;
    };
    for (const { repo, repoDir } of reposToScan) {
      if (!existsSync(repoDir)) continue; // an uncloned repo is section 3's finding
      if (!isOwnToplevel(repoDir)) continue; // not a repo of its own — see isOwnToplevel
      for (const w of agentEntries(repoDir)) {
        const wtRealPath = asReal(w.path);
        const facts = {
          repo,
          branch: w.branch,
          path: toRootRelative(reposAnchor, wtRealPath),
          absolutePath: wtRealPath,
          clean: null,
          commitsBeyond: null,
          patchIdsOnDefault: null,
          locked: w.locked,
          ...(w.lockReason ? { lockReason: w.lockReason } : {}),
        };
        const reasons = [];
        // Ref queries run from the repo, not the worktree, so the facts
        // survive a prunable entry whose directory is already gone.
        // Gate 1 — integrity: git must still map this directory to the
        // recorded worktree. A deleted .git file leaves a plain directory
        // whose git queries silently run against the owning repo (which may
        // well be clean) — the toplevel check is what catches that, and a
        // prunable record means the directory is already gone.
        if (w.prunable) {
          reasons.push('prunable worktree record — git no longer resolves this worktree');
        } else {
          const top = gitIn(w.path, ['rev-parse', '--show-toplevel']);
          if (top.status !== 0 || !sameRealPath(String(top.stdout).trim(), w.path)) {
            reasons.push('worktree integrity unverifiable — directory does not match its record');
          }
        }
        // Gate 2 — clean, untracked files included.
        const wtStatus = gitIn(w.path, ['status', '--porcelain']);
        if (wtStatus.status === 0) facts.clean = String(wtStatus.stdout).trim() === '';
        if (facts.clean === false) reasons.push('dirty worktree');
        else if (facts.clean === null) reasons.push('cleanliness unknown');
        // Gate 3 — no work of its own on the line. The base is the repo's
        // configured default, origin's copy when it exists, else the local
        // ref; with neither there is nothing to measure against.
        const configured = repo === '.'
          ? gitInfo.defaultBranch ?? 'main'
          : (reposManifest[repo] && typeof reposManifest[repo].branch === 'string' && reposManifest[repo].branch
            ? reposManifest[repo].branch
            : 'main');
        const base = [`origin/${configured}`, configured].find(
          (ref) => gitIn(repoDir, ['rev-parse', '--verify', '--quiet', ref]).status === 0,
        );
        if (!base) {
          reasons.push(`no ${configured} ref to measure the branch against`);
        } else {
          facts.base = base;
          const cnt = gitIn(repoDir, ['rev-list', '--count', `${base}..${w.branch}`]);
          if (cnt.status === 0) facts.commitsBeyond = parseCount(cnt.stdout);
          if (facts.commitsBeyond === null) {
            reasons.push(`commits beyond ${base} unknown`);
          } else if (facts.commitsBeyond > 0) {
            // git cherry marks each branch commit +/- by whether its
            // patch-id is already on the base — all "-" means the branch
            // holds nothing the base lacks, even when --merged sees none of
            // it (rebase and cherry-pick landings). A squash merge leaves
            // the branch's patch-ids unmatched, so it lands on the "+" side
            // — not removable, the safe direction. Patch-ids do not apply
            // to merge commits at all, and cherry must account for every
            // non-merge commit before its verdict is trusted.
            const merges = gitIn(repoDir, ['rev-list', '--merges', '--count', `${base}..${w.branch}`]);
            const noMerges = gitIn(repoDir, ['rev-list', '--no-merges', '--count', `${base}..${w.branch}`]);
            const mergeCount = merges.status === 0 ? parseCount(merges.stdout) : null;
            const noMergeCount = noMerges.status === 0 ? parseCount(noMerges.stdout) : null;
            const cherry = gitIn(repoDir, ['cherry', base, w.branch]);
            const cherryLines = cherry.status === 0
              ? String(cherry.stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
              : null;
            if (mergeCount === null) {
              reasons.push(`landing on ${base} unverifiable — merge count unreadable`);
            } else if (mergeCount > 0) {
              reasons.push(`${mergeCount} merge commit(s) beyond ${base} — patch-ids do not apply to merges`);
            } else if (cherryLines === null || noMergeCount === null || cherryLines.length !== noMergeCount) {
              reasons.push(`landing on ${base} unverifiable — git cherry could not account for every commit`);
            } else if (!cherryLines.every((l) => l.startsWith('-'))) {
              reasons.push(`commit(s) beyond ${base} not landed on it`);
              facts.patchIdsOnDefault = false;
            } else {
              facts.patchIdsOnDefault = true;
            }
          } else {
            facts.patchIdsOnDefault = true; // nothing beyond the base at all
          }
        }
        // Gate 4 — locked. Claude Code locks a worktree while its agent
        // runs; a stale lock still means removal needs a human decision.
        if (facts.locked) reasons.push(`locked${facts.lockReason ? ` (${facts.lockReason})` : ''}`);
        // Gate 5 — idle (see lastActivityMs above).
        const activity = lastActivityMs(w.path);
        if (Number.isNaN(activity)) reasons.push('last activity unknown');
        else if (nowFn().getTime() - activity < IDLE_MS) reasons.push('active within the last hour');
        // Gate 6 — not claimed (see claimedBranches above). Claims that
        // could not be read fail closed: unknown is not none.
        facts.claimed = !claimsUnknown && claimedBranches.has(w.branch);
        if (claimsUnknown) reasons.push('chat records unreadable — claims unknown');
        else if (facts.claimed) reasons.push('claimed by a chat record');
        facts.removable = reasons.length === 0;
        facts.reasons = reasons;
        agentWorktrees.push(facts);
        const state = facts.clean === null ? 'cleanliness unknown' : facts.clean ? 'clean' : 'dirty';
        const beyond = facts.commitsBeyond === null
          ? `commits beyond ${facts.base ?? 'the default branch'} unknown`
          : facts.commitsBeyond === 0
            ? `no commits beyond ${facts.base}`
            : `${facts.commitsBeyond} commit(s) beyond ${facts.base}`;
        const bits = [state, beyond];
        if (facts.locked) bits.push(`locked${facts.lockReason ? ` (${facts.lockReason})` : ''}`);
        if (facts.claimed) bits.push('claimed by a chat record');
        add('git', 'info', facts.path,
          `leftover Claude Code agent worktree (${w.branch}): ${bits.join(', ')} — `
          + (facts.removable ? 'removable' : `not removable (${facts.reasons.join('; ')})`));
      }
    }
  }

  // ---------- 5. auto-files ----------

  let canonicalSel = null;
  (() => {
    let artifacts;
    try {
      artifacts = regenerateAll(absRoot);
    } catch (err) {
      add('auto-files', 'issue', `${wcDir}/`, `catalog build failed: ${err.message}`);
      return;
    }
    if (artifacts.length === 0) return; // a missing wcDir is section 3's finding
    // Where canonical stands, as build-workspace-context.mjs --check reads it.
    // A file of the workspace's own at either path is an issue on its own
    // path, and is no catalog gone missing or drifted. A generated copy at
    // the old path is one too: beside the rule it is a second loading
    // wherever CLAUDE.md still imports it. Not while a file of the
    // workspace's own holds the rule's path, though: the old copy is then
    // what loads canonical, and the builder leaves it there. Nor in a
    // workspace that kept an older builder: that one writes the old path, and
    // neither path is out of place there.
    const buildsRule = artifacts.some((a) => toPosix(relative(absRoot, a.path)) === CANONICAL_RULE_PATH);
    const placement = buildsRule ? canonicalPlacement(absRoot) : { blocked: [], leftover: false };
    const ruleBlocked = placement.blocked.some((entry) => entry.path === CANONICAL_RULE_PATH);
    for (const { path, reason } of placement.blocked) {
      add('auto-files', 'issue', path, `${path} ${reason} — ${blockedCanonicalFix(path)}, then ${REBUILD}`);
    }
    if (placement.leftover && !ruleBlocked) {
      add('auto-files', 'issue', LEGACY_CANONICAL_PATH,
        `is the generated canonical at its old path: canonical is generated at ${CANONICAL_RULE_PATH} now, `
        + `and beside the rule this copy loads a second time wherever CLAUDE.md still imports it — ${REBUILD}`);
    }
    for (const a of artifacts) {
      const rel = toPosix(relative(absRoot, a.path));
      if (rel === CANONICAL_RULE_PATH && ruleBlocked) continue;
      if (!existsSync(a.path)) {
        // Mirrors build-workspace-context --check: a gitignored artifact
        // (per-user indexes) is regenerated per machine, so its absence is
        // the normal fresh-checkout state, not staleness.
        const gitignored = gitInfo.isRepo
          ? spawnSync('git', ['-C', absRoot, 'check-ignore', '-q', rel]).status === 0
          : false;
        if (gitignored) {
          add('auto-files', 'info', rel, `${a.label} is absent — gitignored, regenerated on demand`);
        } else {
          add('auto-files', 'issue', rel, `${a.label} is missing — ${REBUILD}`);
        }
        continue;
      }
      if (fingerprint(readFileSync(a.path, 'utf8')) !== fingerprint(a.content)) {
        add('auto-files', 'issue', rel, `${a.label} is stale — ${REBUILD}`);
      }
      if (a.label === 'canonical.md') canonicalSel = a.selection;
    }
    if (canonicalSel) {
      if (canonicalSel.status === 'over-budget') {
        add('auto-files', 'warning', CANONICAL_RULE_PATH,
          `canonical body exceeds its budget by ${canonicalSel.overBy} bytes after trimming and stubbing — triage via /maintenance cleanup`);
      } else if (canonicalSel.trimmedFiles.length + canonicalSel.stubbedFiles.length > 0) {
        add('auto-files', 'info', CANONICAL_RULE_PATH,
          `canonical fits its budget with ${canonicalSel.trimmedFiles.length} trimmed and ${canonicalSel.stubbedFiles.length} stubbed reference file(s)`);
      }
    }
  })();

  // ---------- 6. always-loaded budget ----------

  let alwaysLoaded = null;
  try {
    const m = measure({ root: absRoot });
    const budgetBytes = readBudget(absRoot);
    alwaysLoaded = {
      totalBytes: m.totalBytes,
      budgetBytes,
      overBudget: budgetBytes !== null && m.totalBytes > budgetBytes,
    };
    if (alwaysLoaded.overBudget) {
      const top = m.files.slice(0, 3).map((f) => `${f.path} (${KB(f.bytes)})`).join(', ');
      add('budget', 'warning', '.',
        `always-loaded context ${m.totalBytes}/${budgetBytes} bytes — top contributors: ${top}`);
    }
  } catch {
    // measure/readBudget throw only on unreadable or malformed inputs the
    // structure section has already reported; nothing to add here.
  }

  // ---------- 7. freshness ----------

  let freshness = null;
  if (offline) {
    freshness = { status: 'skipped', reason: 'offline' };
  } else {
    const r = await refreshIfStale({ workspaceRoot: absRoot, ttlMs: 24 * 60 * 60 * 1000, fetchFn });
    if (r.status === 'outdated') {
      add('freshness', 'warning', 'workspace.json',
        `template v${r.current} → v${r.latest} available — run npx @ulysses-ai/create-workspace@${r.latest} --upgrade`);
    } else if (r.status === 'unknown') {
      add('freshness', 'warning', 'workspace.json', 'could not reach the npm registry — template freshness unknown');
    } else if (r.skipped === 'uninitialized') {
      add('freshness', 'info', 'workspace.json', 'workspace not initialized — freshness check unavailable');
    } else if (r.prerelease) {
      // Offered as info, and only here: the banner tells an outdated
      // workspace to upgrade, and this one is current. No update causes a
      // pre-release, so it is never "(from this update)". The line says the
      // template is current because a finding replaces the ✓ line.
      add('freshness', 'info', 'workspace.json',
        `template v${r.current} is up to date; ${prereleaseNoun(r.prerelease)} v${r.prerelease} is available — run npx @ulysses-ai/create-workspace@${r.prerelease} --upgrade`,
        { noFromUpdate: true });
    }
    freshness = r.skipped ? { status: 'skipped', reason: r.skipped } : r;
  }

  // ---------- 8. team identity ----------

  // The roster is opt-in: with none, nothing is checked and the report says
  // so in its one ✓ line. workspace.user is machine-local and gitignored, so
  // it lives at the launcher. An audit run from a worktree reads it there,
  // as section 4 does for the launcher's branch. Machine findings are never
  // marked "(from this update)": an update cannot cause them.
  const roster = normalizeRoster(ws.team);
  const teamFolders = listTeamFolders(absRoot, wcDir);
  const team = { present: roster.present, members: roster.members.length, folders: teamFolders.length };
  for (const p of roster.problems) add('team', p.severity, 'workspace.json', p.message);
  if (roster.present) {
    for (const f of folderFindings(roster, teamFolders)) {
      add('team', f.severity, `${wcDir}/team-member/${f.folder}/`, f.message);
    }
    const identityRoot = gitInfo.launcherRoot ?? absRoot;
    let localUser = null;
    try {
      const s = JSON.parse(readFileSync(join(identityRoot, '.claude', 'settings.local.json'), 'utf8'));
      if (typeof s?.workspace?.user === 'string' && s.workspace.user) localUser = s.workspace.user;
    } catch {
      // No settings.local.json is the setup hint's business, not this section's.
    }
    // Whether this machine has been reported as signed in as another
    // member: the roster hint below would then say the same thing again.
    let signedInAsAnotherMember = false;
    if (localUser) {
      const forgeLogin = offline ? null : forgeLoginFn(ws);
      const gitEmail = readGitEmail(identityRoot);
      for (const f of identityFindings(roster, { user: localUser, forgeLogin, gitEmail })) {
        if (f.code === 'forge-mismatch') signedInAsAnotherMember = true;
        add('team', f.severity, '.claude/settings.local.json', f.message, { noFromUpdate: true });
      }
    }
    // A person with two GitHub accounts may have this workspace's repos on
    // the one gh does not have active, and no `account` for it. When the
    // roster gives workspace.user a forge login that is not the active
    // account, one info line points at workspace.forge.account — and, over a
    // github-issues tracker, at workspace.tracker.account, which the tracker
    // sets for itself. It is a hint, not drift: each account may be exactly
    // where it belongs. Nothing is said where the setting could not be
    // taken — a block already has an account or a writeIdentity, which an
    // account cannot accompany, or the forge is off or GitLab's, by its type
    // or by a `host` with no type, which names a self-managed one — nor where
    // there is nothing to go on: no roster entry for this user, no forge
    // login in it, no active login to read, or a machine already reported as
    // signed in as another member, which is another problem and has had its
    // warning.
    const member = localUser ? lookup(roster, localUser)?.member ?? null : null;
    const forgeType = typeof forge?.type === 'string' && forge.type ? forge.type : null;
    const forgeIsGitLab = forgeType === 'gitlab'
      || (forgeType === null && typeof forge?.host === 'string' && forge.host !== '');
    const noAccount = forge?.account == null && tracker?.account == null;
    if (!signedInAsAnotherMember && noAccount && member?.forge.length > 0
      && forge?.writeIdentity == null && tracker?.writeIdentity == null
      && ws.forge !== false && !forgeIsGitLab) {
      const active = ghAccount();
      if (active && memberByForge(roster, active) !== member) {
        const [only, ...more] = member.forge;
        const [logins, chosen] = more.length === 0
          ? [`the forge login ${only}`, `"${only}"`]
          : [`the forge logins ${member.forge.join(', ')}`, 'it'];
        const belongTo = more.length === 0 ? only : 'one of them';
        const githubTracker = tracker?.type === 'github-issues';
        const trackerSetting = githubTracker
          ? `, and workspace.tracker.account to ${chosen} too when the tracker repo belongs to ${belongTo}`
          : '';
        add('team', 'info', 'workspace.json',
          `gh's active account is ${active} here, but the roster gives ${member.key} ${logins} — `
            + `when this workspace's repos belong to ${belongTo}, set workspace.forge.account to ${chosen}${trackerSetting}, `
            + `so that its ${githubTracker ? 'forge and issue' : 'forge'} calls run as that account`,
          { noFromUpdate: true });
      }
    }
  }

  const count = (severity) => findings.filter((f) => f.severity === severity).length;
  return {
    issues: findings,
    summary: {
      root: absRoot,
      issues: count('issue'),
      warnings: count('warning'),
      infos: count('info'),
      alwaysLoaded,
      canonical: canonicalSel
        ? { status: canonicalSel.status, budget: canonicalSel.budgetBytes, current: canonicalSel.currentBytes }
        : null,
      freshness,
      agentWorktrees,
      team,
      exitCode: count('issue') > 0 ? 1 : 0,
    },
  };
}

export function renderReport({ issues, summary }) {
  const marks = { issue: '✗', warning: '⚠', info: 'ℹ' };
  // A section with more than this many findings of one severity prints one
  // summary line instead of the list — a report meant to be read caps its
  // own length; --json carries the full list (gh:180 fix round).
  const COLLAPSE_AT = 5;
  const lines = [`Workspace audit — ${summary.root}`, ''];
  for (const sec of SECTIONS) {
    lines.push(`${sec.n}. ${sec.label}`);
    const found = issues.filter((f) => f.section === sec.key);
    if (found.length > 0) {
      for (const severity of ['issue', 'warning', 'info']) {
        const group = found.filter((f) => f.severity === severity);
        if (group.length === 0) continue;
        if (group.length > COLLAPSE_AT) {
          const first3 = group.slice(0, 3).map((f) => f.file).join(', ');
          lines.push(
            `   ${marks[severity]} ${group.length} ${severity}(s) — ${first3}, +${group.length - 3} more (run with --json for the full list)`,
          );
        } else {
          for (const f of group) {
            lines.push(`   ${marks[severity]} ${f.file}: ${f.message}${f.fromUpdate ? ' (from this update)' : ''}`);
          }
        }
      }
    } else if (sec.key === 'budget') {
      lines.push(summary.alwaysLoaded && summary.alwaysLoaded.budgetBytes !== null
        ? `   ✓ Always-loaded context: ${KB(summary.alwaysLoaded.totalBytes)} / ${KB(summary.alwaysLoaded.budgetBytes)}`
        : '   ✓ Always-loaded context: no budget set (workspace.alwaysLoadedBudgetBytes absent)');
    } else if (sec.key === 'freshness') {
      const fr = summary.freshness;
      if (fr && fr.status === 'current') lines.push(`   ✓ Template is up to date (v${fr.latest}).`);
      else lines.push(`   - skipped (--offline)`);
    } else if (sec.key === 'team') {
      lines.push(summary.team?.present
        ? `   ✓ ${summary.team.members} member(s); team-member folders and this machine agree with the roster`
        : '   ✓ no team roster (workspace.team) — optional; identity checks are off');
    } else {
      lines.push(`   ✓ ${sec.ok}`);
    }
    lines.push('');
  }
  lines.push(
    `Result: ${summary.issues} issue(s), ${summary.warnings} warning(s), ${summary.infos} info — exit ${summary.exitCode}`,
  );
  return lines.join('\n');
}

export function parseArgs(argv) {
  const args = { root: process.cwd(), json: false, offline: false, changed: [] };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') args.root = argv[++i];
    else if (a === '--json') args.json = true;
    else if (a === '--offline') args.offline = true;
    else if (a === '--changed') args.changed.push(argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

/**
 * Expand --changed values into root-relative posix paths. A value naming an
 * existing file whose every non-empty line is whitespace-free is read as a
 * newline-separated path list; anything else is one path.
 */
function expandChanged(absRoot, values) {
  const out = new Set();
  for (const value of values) {
    let readAsList = false;
    if (typeof value === 'string' && value.length > 0) {
      let st; try { st = statSync(value); } catch { st = null; }
      if (st?.isFile()) {
        const lines = readFileSync(value, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
        if (lines.length > 0 && lines.every((l) => /^\S+$/.test(l))) {
          for (const l of lines) out.add(toRootRelative(absRoot, l));
          readAsList = true;
        }
      }
    }
    if (!readAsList) out.add(toRootRelative(absRoot, value));
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const absRoot = resolve(args.root);
  const changed = expandChanged(absRoot, args.changed);
  const result = await runAudit({ root: absRoot, changed: [...changed], offline: args.offline });
  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(renderReport(result) + '\n');
  }
  process.exitCode = result.summary.exitCode;
}

if (isMainModule(import.meta.url)) {
  if (wantsHelp(process.argv)) {
    printUsage(import.meta.url);
  } else {
    main().catch((err) => {
      process.stderr.write(`maintenance-audit: ${err.message}\n`);
      process.exit(2);
    });
  }
}
