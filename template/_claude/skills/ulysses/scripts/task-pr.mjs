#!/usr/bin/env node
// PR creation and merge for the task lifecycle (gh:163), including local
// mode for repos with no forge to push to (gh:173).
//
// The task path of /complete-work used to end with two hand-written
// JavaScript blocks — one to push and open a PR per repo, one to merge them
// in order and close the issue. Every run re-typed them, and every
// re-typing was a fresh chance to drop a guard: origins must be parsed
// before anything is pushed, body files must exist for every repo that
// gets a PR, and the workspace PR must never merge ahead of the project
// PRs it describes. This script is those blocks written once.
//
// It runs from the launcher and owns only this slice: the rebase and the
// drawer routing happen in the skill's earlier steps, and teardown stays
// in task-worktree.mjs --remove.
//
// Usage:
//   node task-pr.mjs --create --root <launcher> --branch <branch>
//                    [--work-item gh:N|gl:N] [--chat <name> | --repo <r> ...]
//                    [--worktree <r>=<path> ...] [--base <r>=<branch> ...]
//                    --body-file <forge-repo>=<path> ... [--out <file>]
//                    [--force-with-lease]
//   node task-pr.mjs --merge --root <launcher> --prs <json-from-create>
//                    [--work-item gh:N|gl:N] [--wait [--wait-timeout <min>]]
//                    [--skip-checks] [--approved]
//   node task-pr.mjs --checks --root <launcher> --prs <json-from-create>
//
// --worktree <repo>=<path> (repeatable, once per repo; "." is the workspace
// repo) names the checkout where a repo's --branch is checked out when that
// is not the task worktree derived from the branch — /migrate-sessions
// finishing a legacy session, whose branch sits at
// work-sessions/{name}/workspace/ for the workspace repo and at
// work-sessions/{name}/workspace/repos/{repo}/ for a project repo. A
// relative path is taken from the current directory. Every git command the
// run makes for that repo — counting its commits, reading its origin,
// pushing it — runs there, and the result is what the task worktree would
// give: a repository's branches and remotes are shared by all of its
// worktrees.
//
// The path is checked before anything is pushed. It must be the root of a
// git worktree, it must belong to the same repository as repos/{repo} (the
// launcher itself for "."), and it must be checked out on --branch;
// anything else refuses. The comparison needs the repo's source clone, so
// one that is missing, or is not a repository, is refused as that rather
// than as a different repository. A second --worktree for a repo already
// named is refused while the arguments are read.
//
// Every entry --create writes carries its checkout as `worktree`, which is
// all --checks and --merge need: they act on the entries as the PRs file
// records them. The flag is --create's alone — a path handed to one of the
// other two would go unchecked, so with either it is an error that says so.
//
// A repo's base is the branch its work merges into (gh:313): what --base
// names for it, else the `base` on its chat-record entry, else the repo's
// default branch. Commits are counted over it, the PR is opened against it,
// and the entry records it. One that is not the default — an integration
// branch — must already exist where the merge will land, on origin for a
// forge repo and in the source clone for a local one; a base that is missing,
// or is the task branch itself, refuses before anything is pushed.
//
// Every repo of the task resolves to a merge mode (mergeModeFor below):
// "forge" — its origin is forge-hosted (github.com, gitlab.com, or the
// configured self-managed GitLab host) — or "local" — no
// origin at all, or an explicit "local" override in workspace.json
// (repos.{repo}.merge / workspace.merge), the escape hatch for a clone
// whose origin is a third-party upstream nobody here may push to. An
// origin that is neither stops the run with the override spelled out.
//
// --create resolves the task's repos from the chat record's entries for
// the branch (--chat) or from repeated --repo flags, skips repos whose
// branch has no commits over the base — origin/{base} for a forge
// repo, the local {base} for a local repo, whose origin ref never
// advances — (reported as empty), pushes each remaining forge branch, and
// opens one PR per forge repo through a per-repo forge — a local repo is
// neither pushed nor PR'd, only recorded as a local entry for --merge (a
// body file is required per forge repo alone; one given for a local repo
// is ignored). The PR title is the linked issue's title when --work-item
// is given, else the branch's first commit subject; the body is the
// repo's body file with a closing reference appended — `Closes <ref>`
// when the tracker's forge matches the PR's, else the issue's URL (a
// GitHub `owner/repo#N` reference cannot resolve on GitLab). Prints
// `{ prs, empty, pushed }` — prs holds forge entries (mode "forge") and
// local entries (mode "local") alike, every entry carrying its commit
// count, the checkout the run used (`worktree`: the task worktree, or the
// path --worktree named), its `base` and its resolved merge-approval policy
// (mergeApprovalFor: "ask", "operator" or "auto", from
// repos.{repo}.mergeApproval / workspace.mergeApproval, which may differ by
// base, default "ask" — gh:202), so the skill reads it instead of
// re-deriving; a forge entry carries its merge method the same way
// (mergeMethodFor: "squash" by default). With --out the same JSON goes to a
// file, and a mid-run failure still writes what has landed so far, so the
// state survives the error. A repo that already has
// an open PR for the branch gets it reused, so a re-run never opens a
// duplicate.
//
// A workspace.forge writeIdentity runs the forge calls above as another
// identity (write-identity.mjs), and so does a workspace.forge account,
// which stands for one that covers every operation. For a GitHub repo the
// push runs as it too: each of its git pushes carries the identity's token in
// GH_TOKEN and GH_ENTERPRISE_TOKEN, which gh's credential helper honours for
// an https remote (pushEnvFor); a GitLab repo's push stays the person's. The
// token is minted before the first push, so a broken token command leaves
// nothing pushed.
//
// --merge finishes every entry in the file, all-or-nothing on CI (gh:201):
// before the FIRST merge, the checks of every forge PR not already merged
// are read through the forge adapter (prChecks) — projects and workspace
// alike, all of them up front. Any failure, or any entry still pending,
// stops the run with every entry's state listed and nothing merged: a
// task's PRs describe each other, so none may land ahead of a red sibling.
// Checks can lag PR creation, so a "none" from a PR opened within the last
// 90 seconds is re-read before it is accepted — every young "none" per
// round, one shared 30-second pause, twice at most — the PR's createdAt,
// from the same prView that detects already-merged PRs, is what tells a
// young PR from an old one. "pending" stops the run — it is re-runnable
// once checks finish — unless --wait was given: each round sleeps 20
// seconds and re-reads every still-pending entry, up to --wait-timeout
// minutes (default 30) counted from the end of the settle, and when the
// last pending entry goes terminal every entry is read once more so a
// green read from early in the wait cannot stand if the PR went red after
// it. A read the forge cannot answer — a 5xx, a network failure — is no
// state of the PR: under --wait it is read again at that same interval
// until the timeout, and without --wait the run stops with the forge's
// error (gh:310). It is never taken for pending, so a young PR's later
// "none" still goes through the settle — and a PR whose prView the forge
// could not answer, and whose age is therefore unknown, counts as touched
// just then, so that its "none" settles too. Time spent waiting out such an
// outage does not age a PR: which PRs are young is decided before the first
// checks read, and once any of the first or the settle reads has met an
// outage, every PR of the task that reads "none" settles whatever its age,
// since checks do not register while the forge is down (gh:323). "none" (no CI configured) and "success" proceed to the
// merges, in file order, un-re-gated. --skip-checks bypasses the gate and is
// recorded as checksSkipped in the output — the escape hatch for CI broken
// in ways the PR cannot fix. Local entries skip checks: there is no forge to
// ask.
//
// What was approved is a merge into the entry's `base`, and its merge method
// is that base's too, so a PR merges there or not at all (gh:328). A forge
// can move a PR to another base — GitHub retargets one whose base was merged
// and deleted — so an unmerged PR whose live base is not the recorded one
// stops the run with nothing merged, before the checks are read and again
// after them, since --wait can take half an hour. The adapter holds the base
// once more in the read it makes just before it sends the merge. An entry
// with no base recorded was opened against the default branch, and is held to
// that.
//
// Who may run those merges is mergeApproval (gh:202): any not-yet-merged
// entry stamped "operator" — one is enough; the workspace PR may never
// merge ahead of the project PRs it describes — refuses the run unless
// --approved is passed, which the skill does only once the operator has
// said merge in a later turn. Done-by-hand merges need no --approved: a
// PR the forge reports MERGED, and a local entry whose branch its base
// already contains, both drop out of the refusal. "auto" entries need no
// --approved either: the setting is the approval.
//
// Forge PRs merge by the entry's method (squash unless the repo's
// mergeMethod says otherwise for that base) and delete the branch; local
// branches merge as a `git merge --ff-only` in the repo's source clone —
// repos/{repo}, or the launcher itself for "." — which must sit clean on
// its default branch, and whose task branch must fast-forward or be
// rebased by hand. A local base that is not the default is fast-forwarded
// where it is, without checking it out: the clone stays on its default.
// The project repos merge first, the workspace repo only when every project
// merge succeeded; a PR the forge reports as already MERGED and a local
// branch already contained in its base both count as done — and read no
// checks — which is what makes re-running after a partial failure, or
// after the operator merged the PRs in the forge UI (gh:202's operator
// mode), safe. A merge call that fails is not a failed merge (gh:310): the
// adapter reads the PR before it sends anything, runs the merge command at
// most once — a CLI may resend the request by itself — and reads the PR
// again before anything is reported, for about half a minute behind a 5xx,
// because GitHub can merge a PR and still answer 504, while gh pr view
// goes on saying OPEN. A PR that has merged counts, and the run goes on to
// the pull and the close; one whose merge cannot be confirmed ends the
// run. An
// empty or malformed PRs file — or one naming a repo other than "." or a
// plain repo name, since a local entry's repo becomes a path — is refused
// outright: no entries means nothing to merge and nothing to close. Once
// everything is merged the launcher is pulled --ff-only — only when it
// sits on the workspace default branch (else pullSkipped), never when "."
// was itself merged locally (the launcher already has that work), when the
// workspace repo is local (no forge merge happened that a pull could
// fetch), or when the launcher branch has no upstream to pull from —
// pullSkipped names which — and a failed pull is reported as pullFailed in
// the JSON rather than an error, because the merges stand and the issue
// still closes — and then the linked issue closes with a Merged: comment,
// but only when --work-item is given AND a tracker is configured; with no
// tracker the JSON reports closed: null and closeSkipped. On a merge
// failure it stops and names what is still open, and what is not confirmed.
//
// --checks reads every entry's CI state without merging anything — the
// same prChecks read --merge gates on, surfaced for the summary
// /complete-work presents before the merge question (and before stopping
// in operator mode). Prints { checks: [...] } — one { repo, mode, state,
// url, failing } per forge PR, plus the adapter's note when it carries
// one (GitLab's manual-pipeline case); a local entry reports "none":
// there is no forge to ask.

import '../lib/require-node.mjs';
import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, statSync } from 'node:fs';
import { resolve, dirname, join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { taskWorktreePath, defaultBranchFor } from './task-worktree.mjs';
import { WORKSPACE_REPO, repoDirFor, readWorkspace, parseForgeRemote, forgeHosts, perRepoForge, mergeModeFor, mergeApprovalFor, mergeMethodFor, baseBranchName } from './merge-mode.mjs';
import { readRecord } from './chat-record.mjs';
import { createForge } from './forges/interface.mjs';
import { createTracker } from './trackers/interface.mjs';
import { identityFor, preflightWriteIdentity, mintToken, TOKEN_VARS } from './write-identity.mjs';
import { wantsHelp, printUsage } from '../lib/usage.mjs';

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch { return false; }
}

// `workspace.forge: false` is an explicit opt-out; spreading it into a
// per-repo config would silently produce a default GitHub forge instead.
function assertForgeEnabled(ws) {
  if (ws?.workspace?.forge === false) {
    throw new Error('workspace.forge is false — forge operations are disabled here. Nothing was pushed; open the PR by hand.');
  }
}

// perRepoForge (from merge-mode.mjs, re-exported below) builds each repo's
// forge config; see its definition there for why the origin wins over the
// workspace-level type.

// Which forge an issues adapter's references resolve on — `owner/repo#N`
// from github-issues only closes on GitHub, `group/sub#N` from
// gitlab-issues only on GitLab.
const TRACKER_FORGE = { 'github-issues': 'github', 'gitlab-issues': 'gitlab' };

// The closing line for a PR body. Same forge as the tracker: the native
// reference (issueRef). Cross-forge — a GitHub tracker's issue referenced
// from a GitLab MR, or the reverse — cannot use it, since the target forge
// cannot resolve the reference; the line carries the issue's URL instead.
// As `Closes {url}` when the tracker mints canonical URLs (issueUrl —
// both forges close issues referenced by full URL); otherwise as a bare
// `Refs {url}` on the URL getIssue already returned, which references the
// issue without claiming close semantics the target forge may not honor.
function closingLineFor(tracker, issue, workItem, target, trackerConfig) {
  const ref = tracker.issueRef(workItem, { fromRepo: `${target.owner}/${target.name}` });
  const trackerForge = trackerConfig?.type ? TRACKER_FORGE[trackerConfig.type] : undefined;
  if (!trackerForge || !target.forge || trackerForge === target.forge) {
    return `Closes ${ref}`;
  }
  if (typeof tracker.issueUrl === 'function') return `Closes ${tracker.issueUrl(workItem)}`;
  return issue?.url ? `Refs ${issue.url}` : `Closes ${ref}`;
}

// Branch names become refs, refspecs, and (via the slug) paths; git's own
// format check is the authority, and its --branch variant also rejects
// names a later git call could mistake for an option. It needs no
// repository, so it runs before any other git call this script makes.
function assertBranchName(gitFn, branch) {
  const res = gitFn('git', ['check-ref-format', '--branch', branch], { encoding: 'utf8' });
  if (res.error || res.status !== 0) throw new Error(`invalid branch name: ${branch}`);
}

// The --prs file may have been written by a BOM-emitting writer (PowerShell
// redirection among them); JSON.parse chokes on the marker, so strip it.
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function writeOut(path, payload) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

// env, when given, is the environment git runs with. Only a push under an
// identity covering every operation — writeIdentity "all", or an account,
// which stands for one — has an environment; every other call lets git
// inherit the process's.
function gitCheck(gitFn, cwd, args, env) {
  const res = gitFn('git', ['-C', cwd, ...args], env ? { encoding: 'utf8', env } : { encoding: 'utf8' });
  if (res.error) throw new Error(`git: ${res.error.message}`);
  return res;
}

function gitOut(gitFn, cwd, args) {
  const res = gitCheck(gitFn, cwd, args);
  if (res.status !== 0) {
    throw new Error(`git -C ${cwd} ${args.join(' ')} failed: ${String(res.stderr || '').trim()}`);
  }
  return String(res.stdout || '').trim();
}

// .native resolves Windows 8.3 short names; the plain fallback covers
// filesystems where the native binding is unavailable. Forward slashes on
// both sides, so a root that reached us through a symlink or a Windows
// drive still matches the path git prints.
function samePath(a, b) {
  const real = (p) => {
    try { return realpathSync.native(p); } catch { /* fall through */ }
    try { return realpathSync(p); } catch { /* fall through */ }
    return resolve(p);
  };
  return real(a).split(sep).join('/') === real(b).split(sep).join('/');
}

/**
 * The checkout a --worktree entry names, checked before anything is pushed.
 * It has to be the root of a git worktree (a directory inside one would run
 * git fine but says nothing about where the branch is), a worktree of the
 * same repository as the repo's source clone — repos/{repo}, the launcher
 * itself for "." — so the origin and default branch read here are the ones
 * that clone resolves to, and checked out on {branch}.
 *
 * The comparison needs the source clone, and it has to be a repository of
 * its own: one that is missing, or is a plain directory (which git would
 * still answer for, by walking up to the launcher), is refused as that — "a
 * different repository" would blame the checkout for something wrong on the
 * other side, and matching against the wrong repository would let a worktree
 * of the workspace repo pass for repos/{repo}. Each refusal names the flag
 * as given and what is wrong.
 */
function checkoutOverride(gitFn, rootDir, repo, given, branch) {
  const label = `--worktree ${repo}=${given}`;
  const dir = resolve(given);
  let st = null;
  try { st = statSync(dir); } catch { /* absent — reported below */ }
  if (!st || !st.isDirectory()) {
    throw new Error(`${label}: not a directory (${dir}) — nothing was pushed`);
  }
  const top = gitCheck(gitFn, dir, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || !samePath(String(top.stdout).trim(), dir)) {
    throw new Error(`${label}: not the root of a git worktree (${dir}) — nothing was pushed`);
  }
  // --git-common-dir is printed relative to the worktree it is asked in.
  const commonDirOf = (cwd) => {
    const res = gitCheck(gitFn, cwd, ['rev-parse', '--git-common-dir']);
    return res.status === 0 ? resolve(cwd, String(res.stdout).trim()) : null;
  };
  const home = repo === WORKSPACE_REPO ? 'the workspace repo' : `repos/${repo}`;
  const sourceClone = repoDirFor(rootDir, repo);
  let own = existsSync(sourceClone) ? commonDirOf(sourceClone) : null;
  // The answer only counts when it is the clone's own repository. A plain
  // directory there gets one too — git walks up and finds the launcher's —
  // and matching the checkout against that would let a worktree of the
  // workspace repo pass for repos/{repo}.
  if (own && !samePath(own, join(sourceClone, '.git'))) own = null;
  if (!own) {
    const state = existsSync(sourceClone) ? 'is not a git repository' : 'is not cloned';
    throw new Error(`${label}: ${home} ${state}, so the worktree cannot be checked against it — nothing was pushed`);
  }
  const common = commonDirOf(dir);
  if (!samePath(common, own)) {
    throw new Error(`${label}: a worktree of a different repository than ${home} — nothing was pushed`);
  }
  const on = gitCheck(gitFn, dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const current = on.status === 0 ? String(on.stdout).trim() : '';
  if (current !== branch) {
    throw new Error(`${label}: on ${current && current !== 'HEAD' ? current : 'a detached HEAD'}, not ${branch} — nothing was pushed`);
  }
  return dir;
}

// The merge base for "is this branch empty" and for the fallback PR title.
// A forge repo counts against origin/{base} — the truth the PR will
// merge against — with the local branch as the fallback for a repo whose
// remote-tracking ref is missing. A local-mode repo counts against the
// local {base}, where its merges actually land: its origin ref never
// advances, so counting against it would re-count every already-merged
// commit (and misjudge every follow-up task as non-empty).
function baseRefFor(gitFn, target, branch) {
  const { worktree, base, mode } = target;
  const refs = mode === 'local' ? [base, `origin/${base}`] : [`origin/${base}`, base];
  for (const ref of refs) {
    if (gitCheck(gitFn, worktree, ['rev-parse', '--verify', '--quiet', ref]).status === 0) return ref;
  }
  return null;
}

function commitsOverBase(gitFn, target, branch) {
  const base = baseRefFor(gitFn, target, branch);
  // No base ref at all: the branch cannot be proven empty, so it proceeds.
  if (!base) return null;
  return parseInt(gitOut(gitFn, target.worktree, ['rev-list', '--count', `${base}..${branch}`]), 10) || 0;
}

function firstCommitSubject(gitFn, target, branch) {
  const base = baseRefFor(gitFn, target, branch);
  const range = base ? `${base}..${branch}` : branch;
  const subjects = gitOut(gitFn, target.worktree, ['log', '--reverse', '--format=%s', range])
    .split(/\r?\n/).filter((l) => l.trim() !== '');
  if (subjects.length > 0) return subjects[0].trim();
  return gitOut(gitFn, target.worktree, ['log', '-1', '--format=%s', branch]);
}

// The environment a GitHub repo's git push runs with under an identity that
// covers every operation (operations "all", gh:281; an account, gh:278,
// which stands for one): the identity's freshly minted token in the variables
// gh's credential helper reads, on top of the environment git would have
// inherited. An https remote served by that helper takes the identity, so
// the branch reaches the forge as the account that will open the PR; an SSH
// remote goes on using its key. The identity is read first, so an `account`
// on a GitLab repo — GitHub-only, and refused everywhere else — is refused
// here too. Then the variables being GitHub's, a GitLab repo is given no
// environment and mints nothing for its push: it stays the person's, as does
// every repo whose writeIdentity is a list. A token that cannot be minted
// throws, which is what stops a run before it pushes.
function pushEnvFor(config, cwd, { spawnFn = spawnSync } = {}) {
  const identity = identityFor(config, 'forge');
  if (config?.type === 'gitlab') return undefined;
  if (identity?.operations !== 'all') return undefined;
  const env = { ...process.env };
  const token = mintToken(identity.tokenCommand, { cwd, spawnFn, label: identity.label });
  for (const v of TOKEN_VARS.gh) env[v] = token;
  return env;
}

// env, when given, is the push's environment (pushEnvFor); git inherits the
// process's without it.
function pushBranch(gitFn, worktree, repo, branch, { forceWithLease = false, env } = {}) {
  // `--` ends option parsing so the refspec can never read as a flag — git
  // accepts it on push. It is deliberately NOT used on the rev-parse /
  // rev-list / log calls, where git would flip the argument to a path.
  const res = gitCheck(gitFn, worktree, [
    'push', '-u', 'origin', ...(forceWithLease ? ['--force-with-lease'] : []), '--', branch,
  ], env);
  if (res.status === 0) return;
  const stderr = String(res.stderr || '').trim();
  if (!forceWithLease && /non-fast-forward|fetch first/i.test(stderr)) {
    throw new Error(
      `repo "${repo}": push rejected as non-fast-forward — the branch already exists on origin and the rebase rewrote it. Confirm and re-run with --force-with-lease; this script never forces on its own.`,
    );
  }
  throw new Error(`repo "${repo}": git push failed: ${stderr}`);
}

// The task's repos, and the base the chat record holds for each that has one.
// --repo decides the repos when given; a --chat beside it still supplies the
// recorded bases.
function resolveTaskRepos(rootDir, { chat, branch, repos }) {
  const entries = chat
    ? (readRecord(rootDir, chat)?.tasks ?? []).filter((t) => t.branch === branch && t.repo)
    : [];
  const recordedBases = new Map(entries.filter((t) => t.base).map((t) => [t.repo, t.base]));
  if (repos.length > 0) return { repos: [...new Set(repos)], recordedBases };
  if (!chat) {
    throw new Error("--create needs the task's repos: pass --chat <name> (its record entries for the branch) or repeat --repo");
  }
  if (entries.length === 0) {
    throw new Error(`chat record "${chat}" has no task entries for branch ${branch} — pass --repo explicitly`);
  }
  return { repos: [...new Set(entries.map((t) => t.repo))], recordedBases };
}

// A base other than the repo's default is checked before anything is pushed
// (gh:313). An integration branch is short-lived: once it has merged and been
// deleted, a push would succeed and the PR creation after it would not,
// leaving the task half-done.
function assertBase(gitFn, { repo, worktree, base, defaultBranch, mode }, branch) {
  if (base === branch) {
    throw new Error(`repo "${repo}": the base ${base} is the task's own branch — nothing was pushed`);
  }
  if (base === defaultBranch) return;
  const local = mode === 'local';
  const ref = local ? `refs/heads/${base}` : `refs/remotes/origin/${base}`;
  if (gitCheck(gitFn, worktree, ['rev-parse', '--verify', '--quiet', ref]).status === 0) return;
  throw new Error(
    `repo "${repo}": the base ${base} does not exist ${local ? 'in its source clone' : 'on origin, as last fetched'} — nothing was pushed. Fetch and retry; if the branch is gone, record the task's new base with chat-record.mjs --add-task … --base <branch>, or name it with --base ${repo}=<branch>.`,
  );
}

async function createPrs(args, deps) {
  assertBranchName(deps.gitFn, args.branch);
  const rootDir = resolve(args.root);
  const ws = readWorkspace(rootDir);

  // An override for a repo that is not part of the task is a typo, not a
  // request: left alone it would fall back to that repo's task worktree, or
  // to nothing. Named before any git runs.
  const { repos, recordedBases } = resolveTaskRepos(rootDir, args);
  for (const [flag, named] of [['--worktree', args.worktrees], ['--base', args.bases]]) {
    for (const repo of named.keys()) {
      if (!repos.includes(repo)) {
        throw new Error(`${flag} names repo "${repo}", which is not part of this task — pass --repo "${repo}" too, or drop the flag`);
      }
    }
  }
  const targets = repos.map((repo) => {
    // Where the branch is checked out: the task worktree, unless --worktree
    // named another checkout of the same repository (checkoutOverride
    // checks it here, before anything is pushed).
    const override = args.worktrees.get(repo);
    const worktree = override
      ? checkoutOverride(deps.gitFn, rootDir, repo, override, args.branch)
      : taskWorktreePath(rootDir, repo, args.branch);
    if (!override && !existsSync(worktree)) {
      throw new Error(`no task worktree at ${worktree} for repo "${repo}" — create it with task-worktree.mjs --create, or name where its branch is checked out with --worktree ${repo}=<path>`);
    }
    const defaultBranch = defaultBranchFor(rootDir, repo, deps.gitFn);
    const base = baseBranchName(args.bases.get(repo) ?? recordedBases.get(repo) ?? defaultBranch);
    return { repo, worktree, isWorkspace: repo === WORKSPACE_REPO, defaultBranch, base };
  });

  // Mode first, because the commit count itself depends on it: a local
  // repo counts against its local base, not the origin ref that never
  // advances (gh:173). The merge-approval policy (gh:202) and the merge
  // method (gh:313) resolve the same way — per repo and base, with the
  // workspace repo reading its own key — and ride the entries below so the
  // skill never re-derives them.
  for (const t of targets) t.mode = mergeModeFor(rootDir, t.repo, { gitFn: deps.gitFn });
  for (const t of targets) assertBase(deps.gitFn, t, args.branch);
  for (const t of targets) {
    t.mergeApproval = mergeApprovalFor(rootDir, t.repo, t.base);
    t.mergeMethod = mergeMethodFor(rootDir, t.repo, t.base);
  }
  for (const t of targets) t.commits = commitsOverBase(deps.gitFn, t, args.branch);
  const empty = targets.filter((t) => t.commits === 0).map((t) => t.repo);
  const active = targets.filter((t) => t.commits !== 0);

  // Every guard runs before the first push: a repo whose origin can neither
  // host a PR nor opt out with "local", or whose body file is missing, must
  // stop the whole task with nothing pushed and nothing half-opened. The
  // same pass splits the task: local repos are recorded for --merge instead
  // of being pushed. An empty repo is exempt from the origin check — there
  // is nothing to merge however its remote is shaped.
  for (const t of active) {
    if (t.mode !== null) continue;
    const url = gitOut(deps.gitFn, t.worktree, ['remote', 'get-url', 'origin']);
    const setting = t.isWorkspace ? 'workspace.merge' : `repos.${t.repo}.merge`;
    throw new Error(`repo "${t.repo}": origin (${url}) is not a forge-hosted repository — stopped before pushing anything. Set ${setting} to "local" in workspace.json to merge this repo without a forge, or push and merge it by hand.`);
  }
  const forgeActive = active.filter((t) => t.mode === 'forge');
  // Only the forge half of the task needs a forge; an all-local task must
  // still complete with forge operations disabled.
  if (forgeActive.length > 0) assertForgeEnabled(ws);
  for (const t of forgeActive) {
    Object.assign(t, parseForgeRemote(gitOut(deps.gitFn, t.worktree, ['remote', 'get-url', 'origin']), { hosts: forgeHosts(ws) }));
  }
  for (const t of forgeActive) {
    const bodyFile = args.bodyFiles.get(t.repo);
    if (!bodyFile) {
      throw new Error(`repo "${t.repo}" has commits to merge but no --body-file — one is required for every repo that gets a PR`);
    }
    if (!existsSync(bodyFile)) {
      throw new Error(`repo "${t.repo}": body file not found: ${bodyFile}`);
    }
  }

  let issueTitle = null;
  let closingLines = null;
  if (args.workItem && ws.workspace?.tracker) {
    const tracker = deps.trackerFactory(ws.workspace.tracker);
    const issue = await tracker.getIssue(args.workItem);
    issueTitle = issue.title;
    closingLines = new Map(forgeActive.map((t) => [t.repo, closingLineFor(tracker, issue, args.workItem, t, ws.workspace.tracker)]));
  }

  // Local entries are recorded up front, before anything can fail: they are
  // the run's only side effect for those repos, and losing one to a later
  // forge failure would leave --merge unable to finish the task.
  const prs = active
    .filter((t) => t.mode === 'local')
    .map((t) => ({
      repo: t.repo, mode: 'local', branch: args.branch, base: t.base,
      worktree: t.worktree, commits: t.commits, mergeApproval: t.mergeApproval,
    }));
  // A configured identity must be able to mint its token before anything is
  // pushed: a branch pushed for a PR that then cannot be opened under the
  // right identity is a half-done task (gh:254). An identity that covers
  // every operation lends its token to the push itself, and those tokens are
  // minted here too, every repo's before the first push, so one that cannot
  // mint — or an account on a repo it cannot apply to — leaves the whole
  // task unpushed.
  for (const t of forgeActive) {
    const config = perRepoForge(ws, t);
    deps.identityPreflight?.(config, 'forge', ['prCreate']);
    t.pushEnv = deps.pushEnv?.(config);
  }
  const pushed = [];
  try {
    for (const t of forgeActive) {
      pushBranch(deps.gitFn, t.worktree, t.repo, args.branch, { forceWithLease: args.forceWithLease, env: t.pushEnv });
      pushed.push(t.repo);
    }

    for (const t of forgeActive) {
      const forge = deps.forgeFactory(perRepoForge(ws, t));
      // Idempotency: a re-run must not open a second PR for a branch that
      // already has one open against the same base. Reuse it as-is —
      // re-titling or re-bodying an existing PR is a decision, not a
      // default, and the one already open is the one reviewers watch.
      const existing = (await forge.prList({ state: 'open', head: args.branch, base: t.base }))
        .find((p) => p.headRefName === args.branch && p.baseRefName === t.base);
      const title = issueTitle ?? firstCommitSubject(deps.gitFn, t, args.branch);
      let body = readFileSync(args.bodyFiles.get(t.repo), 'utf8').replace(/\s*$/, '');
      if (closingLines) body = `${body}\n\n${closingLines.get(t.repo)}\n`;
      const pr = existing ?? await forge.prCreate({ title, body, head: args.branch, base: t.base });
      prs.push({
        repo: t.repo, mode: 'forge', owner: t.owner, name: t.name,
        forge: t.forge, host: t.host, base: t.base,
        mergeApproval: t.mergeApproval, mergeMethod: t.mergeMethod,
        number: pr.number, id: pr.id, url: pr.url, isWorkspace: t.isWorkspace, commits: t.commits,
        worktree: t.worktree,
      });
    }
  } catch (err) {
    // A failure after the first push must not lose the run's state: the
    // pushes and PRs that landed go to --out so a re-run (or a --merge of
    // what exists) starts from reality. Before the first push nothing has
    // happened, and an earlier run's file stays untouched rather than
    // being clobbered with a no-op result.
    if (args.out && (pushed.length > 0 || prs.length > 0)) {
      writeOut(args.out, { prs, empty, pushed });
    }
    throw err;
  }
  const result = { prs, empty, pushed };
  if (args.out) writeOut(args.out, result);
  return result;
}

// Merge one local-mode entry in its repo's source clone — repos/{repo} for
// a project repo, the launcher itself for ".". The clone must be sitting
// clean on its default branch: merging anywhere else would strand the
// checkout or swallow uncommitted work. --ff-only because a task branch
// that diverged from the local default needs a rebase first — deciding how
// to combine is the user's, not this script's. A branch already contained
// in the default branch counts as merged, which is what makes a re-run
// after a partial failure safe.
//
// An integration base (gh:313) is not what the clone sits on, and never
// should be: source clones stay on their default branch. It is
// fast-forwarded in place by fetching the task branch into it from the clone
// itself, which git refuses when the update is not a fast-forward or the
// base is checked out in some worktree.
function mergeLocalEntry(gitFn, rootDir, entry) {
  const repoDir = repoDirFor(rootDir, entry.repo);
  const base = entry.base || defaultBranchFor(rootDir, entry.repo, gitFn);
  const onBranch = gitOut(gitFn, repoDir, ['branch', '--show-current']);
  if (onBranch !== base && base !== defaultBranchFor(rootDir, entry.repo, gitFn)) {
    for (const b of [entry.branch, base]) {
      if (gitCheck(gitFn, repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]).status !== 0) {
        throw new Error(`branch ${b} not found in its source clone — nothing to merge`);
      }
    }
    if (localEntryMerged(gitFn, rootDir, entry)) return { alreadyMerged: true };
    const res = gitCheck(gitFn, repoDir, ['fetch', '.', `refs/heads/${entry.branch}:refs/heads/${base}`]);
    if (res.status !== 0) {
      throw new Error(`${base} could not be fast-forwarded to ${entry.branch} — rebase the task branch onto ${base}, make sure no worktree has ${base} checked out, and re-run --merge (${String(res.stderr || '').trim()})`);
    }
    return { alreadyMerged: false };
  }
  if (onBranch !== base) {
    throw new Error(`its source clone is on ${onBranch || 'a detached HEAD'}, not ${base} — check out ${base} and re-run --merge`);
  }
  if (String(gitCheck(gitFn, repoDir, ['status', '--porcelain']).stdout || '').trim() !== '') {
    throw new Error('its source clone has uncommitted changes — commit or stash them and re-run --merge');
  }
  if (gitCheck(gitFn, repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${entry.branch}`]).status !== 0) {
    throw new Error(`branch ${entry.branch} not found in its source clone — nothing to merge`);
  }
  if (gitCheck(gitFn, repoDir, ['merge-base', '--is-ancestor', entry.branch, base]).status === 0) {
    return { alreadyMerged: true };
  }
  const res = gitCheck(gitFn, repoDir, ['merge', '--ff-only', entry.branch]);
  if (res.status !== 0) {
    throw new Error(`${entry.branch} is not fast-forwardable onto ${base} — rebase the task branch onto ${base} and re-run --merge`);
  }
  return { alreadyMerged: false };
}

// A local entry's "already merged" is git's to say: the task branch is
// contained in the source clone's default branch — the same containment
// mergeLocalEntry acts on. An operator entry this far along needs no
// --approved: the merge already happened, by hand or in an earlier run,
// which is what lets a re-run finish the task.
function localEntryMerged(gitFn, rootDir, entry) {
  const repoDir = repoDirFor(rootDir, entry.repo);
  const base = entry.base || defaultBranchFor(rootDir, entry.repo, gitFn);
  return gitCheck(gitFn, repoDir, ['merge-base', '--is-ancestor', entry.branch, base]).status === 0;
}

// Entries written before modes existed carry no `mode`; they are forge
// PRs, the only kind --create used to emit.
const modeOfEntry = (p) => p?.mode ?? 'forge';

// The PRs file --create wrote, validated once for --merge and --checks
// alike. An empty or malformed file is a refusal, not a no-op: with
// nothing to merge there is nothing that earns an issue close, and
// "Merged: " with no URLs would tell the tracker a lie. A local entry's
// repo becomes a path under repos/, so the file cannot be allowed to name
// anything but "." or a plain single segment.
function loadPrs(path) {
  let parsed;
  try {
    parsed = JSON.parse(stripBom(readFileSync(path, 'utf-8')));
  } catch (err) {
    throw new Error(`cannot read PRs file ${path}: ${err.message}`);
  }
  if (!parsed || !Array.isArray(parsed.prs)) {
    throw new Error(`PRs file ${path} is malformed — expected the JSON from a --create run ({ prs: [...] })`);
  }
  const prs = parsed.prs;
  if (prs.length === 0) {
    throw new Error(`PRs file ${path} lists no PRs — nothing to merge, nothing to check, nothing to close; an empty merge never earns an issue close`);
  }
  const REPO_NAME_RE = /^[A-Za-z0-9._-]+$/;
  for (const p of prs) {
    if (!p) throw new Error(`PRs file entry is missing owner/name/id: ${JSON.stringify(p)}`);
    if (p.repo !== WORKSPACE_REPO
      && (typeof p.repo !== 'string' || p.repo === '..' || !REPO_NAME_RE.test(p.repo))) {
      throw new Error(`PRs file entry has an invalid repo name: ${JSON.stringify(p.repo)} — expected "." or a plain repo name`);
    }
    if (modeOfEntry(p) === 'local') {
      if (!p.branch) throw new Error(`PRs file entry is missing branch: ${JSON.stringify(p)}`);
    } else if (!p.owner || !p.name || !p.id) {
      throw new Error(`PRs file entry is missing owner/name/id: ${JSON.stringify(p)}`);
    }
  }
  return prs;
}

// Entries carry their repo's forge and host since GitLab support landed;
// older files predate the fields and fall back to the workspace block —
// the GitHub default those runs were built under.
function entryForge(ws, deps, p) {
  return deps.forgeFactory({
    ...(ws.workspace?.forge ?? {}),
    ...(p.forge ? { type: p.forge, host: p.host } : {}),
    repo: `${p.owner}/${p.name}`,
  });
}

// --wait polls the still-pending PRs at this interval, giving up after
// this many minutes unless --wait-timeout said otherwise.
const CHECK_POLL_MS = 20000;
const CHECK_WAIT_DEFAULT_MIN = 30;

// The settle (gh:201, gh:242): GitHub's checks and GitLab's pipeline both
// lag a PR's creation and every push to it, so a "no checks yet" from a PR
// created or updated less than this long ago is re-read before it is
// believed — every young one per round, one shared pause, at most two
// rounds. Age counts from the last update, not only from creation: a push
// to an hours-old PR leaves its new head with no checks for a while, and
// believing that "none" merged a PR whose CI had not started (gh:242).
const YOUNG_PR_MS = 90000;
const SETTLE_MS = 30000;
const SETTLE_TRIES = 2;

// The pre-flight CI gate (gh:201): every forge PR that is not already
// merged is checked BEFORE the first merge, so the run is all-or-nothing —
// a red PR can never leave its siblings merged behind it.
//
// The read runs over every entry at once, in phases. A first pass of
// prChecks. Then the settle: entries that read 'none' while young — created
// or updated within YOUNG_PR_MS when the gate starts — are re-read after a
// shared pause, twice at most — a fresh 'none' can be a race rather than a
// verdict, and one pause serves every entry that needs it. An entry whose age
// its prView cannot tell — the forge answered without timestamps, or refused
// the view — is taken at its word; one whose view the forge could not answer
// counts as touched just then (mergePrs), so that its "none" settles too
// (gh:310).
// Then, under --wait, the poll: each round sleeps once and re-reads every
// entry still pending, under a deadline computed after the settle so its
// pauses do not eat the wait budget — and when the last pending entry goes
// terminal, every entry is read once more, because a PR read green early
// may have gone red while the wait lasted and the merge decision needs
// every entry's current word. Without --wait a pending entry stops the run
// (re-runnable once checks finish). Anything not green
// throws with every entry's state listed. Local entries never reach this —
// there is no forge to ask — and already-merged PRs are skipped unchecked:
// their CI question is settled.
//
// A read the forge cannot answer is no state of the PR (gh:310): a 5xx
// from the checks call, or a network failure, leaves the PR's CI unknown,
// which is neither pending nor none nor failed. So it is never recorded as
// any of them — as pending it would keep a young PR out of the settle set,
// and the "none" read after it would skip the settle. Every read of every
// phase goes through `read`, which under --wait tries again at the poll
// interval until the wait runs out, and without it lets the forge's error
// end the run at once, as any other error does. The deadline is set when
// the gate starts, so an early read cannot be retried forever, and again
// after the settle, so that its pauses still do not eat the wait budget.
//
// Waiting out such an outage must not cost a PR its settle (gh:323). A PR
// opened just before GitHub went down is minutes old when GitHub answers
// again, and its checks have still not registered. So youth is decided
// before the first read, and an outage met by the first pass or by a settle
// round gives every entry both its re-reads, whatever its age. Every entry,
// because reads run one after another: the first to meet the outage sits all
// of it out, and its siblings then answer at once, as if nothing had been
// wrong.
async function preFlightChecks(ws, deps, prs, args, alreadyMerged, touchedAtById) {
  if (args.skipChecks) return;
  const entries = prs.filter((p) => modeOfEntry(p) === 'forge' && !alreadyMerged.has(p.id));
  if (entries.length === 0) return;
  const forges = new Map(entries.map((p) => [p.id, entryForge(ws, deps, p)]));
  const states = new Map();
  const gateStart = Date.now();
  const young = new Set(entries.map((p) => p.id).filter((id) => gateStart - (touchedAtById.get(id) ?? -Infinity) < YOUNG_PR_MS));
  const waitMin = args.waitTimeout ? Number(args.waitTimeout) : CHECK_WAIT_DEFAULT_MIN;
  let deadline = args.wait ? Date.now() + waitMin * 60000 : null;

  // One prChecks read, keeping the state it answers with. A read the forge
  // cannot answer keeps nothing: under --wait it is tried again after a
  // poll interval, and without --wait its error ends the run.
  let metOutage = false;
  const read = async (p) => {
    for (;;) {
      try {
        states.set(p.id, await forges.get(p.id).prChecks({ id: p.id }));
        return;
      } catch (err) {
        if (!args.wait || err?.code !== 'FORGE_UNAVAILABLE' || Date.now() >= deadline) throw err;
        metOutage = true;
        await deps.sleepFn(CHECK_POLL_MS);
      }
    }
  };
  // How many re-reads each entry's 'none' still has to survive. A young
  // entry keeps its tries as the pauses age it past the window. A pass that
  // met an outage starts everyone's over, once the whole pass is through.
  const settleTries = new Map(entries.map((p) => [p.id, young.has(p.id) ? SETTLE_TRIES : 0]));
  const readPass = async (batch) => {
    metOutage = false;
    for (const p of batch) {
      await read(p);
    }
    if (metOutage) for (const p of entries) settleTries.set(p.id, SETTLE_TRIES);
  };
  const unsettled = () => entries.filter((p) => states.get(p.id).state === 'none' && settleTries.get(p.id) > 0);
  await readPass(entries);
  for (let settling = unsettled(); settling.length > 0; settling = unsettled()) {
    await deps.sleepFn(SETTLE_MS);
    for (const p of settling) settleTries.set(p.id, settleTries.get(p.id) - 1);
    await readPass(settling);
  }
  if (args.wait) {
    deadline = Date.now() + waitMin * 60000;
    while (entries.some((p) => states.get(p.id).state === 'pending') && Date.now() < deadline) {
      await deps.sleepFn(CHECK_POLL_MS);
      for (const p of entries) {
        if (states.get(p.id).state !== 'pending') continue;
        await read(p);
      }
    }
    if (!entries.some((p) => states.get(p.id).state === 'pending')) {
      // The wait paid off — confirm it with one read of everything: an
      // early green cannot stand if the PR went red after it.
      for (const p of entries) {
        await read(p);
      }
    }
  }
  const blocked = entries.filter((p) => states.get(p.id).state !== 'success' && states.get(p.id).state !== 'none');
  if (blocked.length === 0) return;
  const lines = entries.map((p) => {
    const c = states.get(p.id);
    const jobs = c.state === 'failure' && c.failing?.length
      ? ` — failing: ${c.failing.map((f) => `${f.name} ${f.url}`).join(', ')}`
      : '';
    const note = c.note ? ` (${c.note})` : '';
    const timedOut = args.wait && c.state === 'pending' ? ' (still pending at the --wait-timeout)' : '';
    return `${p.repo}: ${c.state}${note}${timedOut}${jobs} ${c.url ?? ''}`.trim();
  });
  const hint = args.wait
    ? `Still pending after ${waitMin} minutes — re-run --merge later.`
    : 'Re-run --merge once they finish, or pass --wait to poll here.';
  throw new Error(`CI checks are not green — nothing merged: ${lines.join('; ')}. ${hint}`);
}

// What to say about a PR that targets `actual` now although its merge was
// approved into `base` (gh:328).
function movedBaseText(p, base, actual) {
  return `${p.repo}: ${p.url ?? p.id} targets ${actual ?? 'an unknown branch'} now, not ${base}, the branch its merge was approved for`;
}

// One argument of a command a person or an agent is told to run. Git allows a
// branch name to hold characters a shell acts on, so anything but a plain
// name is quoted.
const shellArg = (v) => (/^[A-Za-z0-9._\/=-]+$/.test(v) ? v : `'${v.replaceAll("'", "'\\''")}'`);

// And the two ways on from there. Re-running --create for the new base finds
// the open PR and records that branch's own approval and merge method. It
// must name every entry that is not merged yet, because its --out replaces
// the PRs file, and none that is: --create looks for open PRs only, so it
// would open a second one for a branch already merged. So the flags are
// printed only when every entry's state is known, and still with a word to
// look first, since `gh pr view` can go on saying OPEN after a merge (gh:310).
function movedBaseAdvice(unmerged, baseNow, { unknown = [] } = {}) {
  if (unknown.length > 0) {
    return `Whether ${unknown.map((p) => p.repo).join(', ')} merged is not known: look at the PR on the forge, then re-run --merge first, which reads every PR again and says how to go on with the one that moved.`;
  }
  const flags = unmerged.map((p) => `--repo ${p.repo} --base ${shellArg(`${p.repo}=${baseNow(p)}`)}`).join(' ');
  return 'To keep the old base, point the PR back at it and re-run --merge. To merge where the PR points now, re-run --create '
    + 'for exactly these repos and bases, and then --merge under the approval that records. Check on the forge first that each of these PRs is still open, because '
    + `--create opens a second one for a branch that has merged: ${flags}`;
}

async function mergePrs(args, deps) {
  const rootDir = resolve(args.root);
  const ws = readWorkspace(rootDir);

  const prs = loadPrs(args.prs);
  if (prs.some((p) => modeOfEntry(p) === 'forge')) assertForgeEnabled(ws);

  // State first, so a re-run knows what an earlier run already finished.
  // A PR the forge reports MERGED is done; anything else is offered to
  // prMerge, which reports its own failure if the PR cannot merge. If the
  // view itself fails, fall through to the merge attempt — that path
  // produces the honest error when something is genuinely wrong. The PR's
  // last touch — the later of createdAt and updatedAt, which a push bumps —
  // rides the same view: it is what the settle uses to tell a genuinely
  // check-less PR from one whose checks have not landed yet.
  //
  // A view the forge cannot answer leaves the age unknown at the worst
  // moment. GitHub down for a minute right after --create is exactly when
  // the checks have not registered yet, so the checks read answers "none",
  // and a PR of unknown age is taken at its word — merged with its CI never
  // seen. So such a PR is recorded as touched now, which puts its "none"
  // through the settle (gh:310). A view that fails any other way — the PR
  // is gone, access is refused — leaves the age unknown as before.
  //
  // The view also says which branch the PR targets now, and one that is not
  // the recorded base ends the run here (gh:328). A view that failed says
  // nothing about the base, and the fall-through above is still safe: prMerge
  // is given the recorded base, reads the PR itself before it sends anything,
  // and sends nothing when that read fails or names another branch.
  const recordedBase = (p) => p.base || defaultBranchFor(rootDir, p.repo, deps.gitFn);
  const doneBefore = (p) => (modeOfEntry(p) === 'local' ? localEntryMerged(deps.gitFn, rootDir, p) : alreadyMerged.has(p.id));
  const refuseMovedBases = (views) => {
    const isMerged = (p) => doneBefore(p) || views.get(p.id)?.state === 'MERGED';
    const baseNow = (p) => views.get(p.id)?.baseRefName || recordedBase(p);
    const moved = prs.filter((p) => modeOfEntry(p) === 'forge' && !isMerged(p) && baseNow(p) !== recordedBase(p));
    if (moved.length === 0) return;
    throw new Error(`this run merged nothing — ${moved.map((p) => movedBaseText(p, recordedBase(p), baseNow(p))).join('; ')}. `
      + movedBaseAdvice(prs.filter((p) => !isMerged(p)), baseNow, {
        unknown: prs.filter((p) => modeOfEntry(p) === 'forge' && !isMerged(p) && !views.has(p.id)),
      }));
  };
  const views = new Map();
  const alreadyMerged = new Set();
  const touchedAtById = new Map();
  for (const p of prs) {
    if (modeOfEntry(p) !== 'forge') continue;
    let view;
    try {
      view = await entryForge(ws, deps, p).prView({ id: p.id });
    } catch (err) {
      if (err?.code === 'FORGE_UNAVAILABLE') touchedAtById.set(p.id, Date.now());
      continue; // state unknown — the merge attempt below decides
    }
    views.set(p.id, view);
    if (view?.state === 'MERGED') alreadyMerged.add(p.id);
    const stamps = [view?.createdAt, view?.updatedAt].map((s) => Date.parse(s ?? '')).filter(Number.isFinite);
    if (stamps.length > 0) touchedAtById.set(p.id, Math.max(...stamps));
  }
  refuseMovedBases(views);

  // gh:202: an "operator" entry hands the merge decision to a person. One
  // anywhere governs the whole task — the workspace PR may never merge
  // ahead of the project PRs it describes, so the task cannot merge
  // part-way — and the run refuses until the operator says merge in a
  // later turn (--approved, which the skill passes only then) or merges
  // without this script: a forge PR merged in the UI is alreadyMerged
  // above, and a local entry whose branch the source clone already
  // contains is just as done (localEntryMerged — the same containment
  // mergeLocalEntry acts on). Entries from before the field existed carry
  // none and read as "ask".
  if (!args.approved) {
    const waiting = prs.filter((p) => {
      if (alreadyMerged.has(p.id) || (p.mergeApproval ?? 'ask') !== 'operator') return false;
      return modeOfEntry(p) === 'local' ? !localEntryMerged(deps.gitFn, rootDir, p) : true;
    });
    if (waiting.length > 0) {
      throw new Error(
        `mergeApproval "operator" is set for ${waiting.map((p) => p.repo).join(', ')} — this task's merges wait for the operator. Re-run --merge with --approved once they have said merge, or after the merges are done by hand: a PR in the forge UI, a local branch fast-forwarded into its default branch.`,
      );
    }
  }

  // The CI gate runs before the first merge, over every PR at once, so a
  // red one leaves nothing merged behind it (gh:201).
  await preFlightChecks(ws, deps, prs, args, alreadyMerged, touchedAtById);

  // The gate can take as long as --wait allows, and a base can move
  // meanwhile. Looking at every PR again here, before the first merge, is
  // what keeps such a move from leaving a task merged part-way.
  const viewsNow = new Map();
  for (const p of prs) {
    if (modeOfEntry(p) !== 'forge' || alreadyMerged.has(p.id)) continue;
    try {
      viewsNow.set(p.id, await entryForge(ws, deps, p).prView({ id: p.id }));
    } catch { /* prMerge makes its own read, and sends nothing without it */ }
  }
  refuseMovedBases(viewsNow);

  // A writeIdentity covering the merge or the issue close mints once before
  // anything merges (gh:254): a token failure after the merges would leave
  // a finished task with its issue still open, and one between repos would
  // merge the task part-way.
  if (prs.some((p) => modeOfEntry(p) === 'forge' && !alreadyMerged.has(p.id))) {
    deps.identityPreflight?.(ws.workspace?.forge, 'forge', ['prMerge']);
  }
  if (args.workItem && ws.workspace?.tracker) {
    deps.identityPreflight?.(ws.workspace.tracker, 'tracker', ['closeIssue', 'comment']);
  }

  // Ordering rule: the project repos merge first — forge PRs and local
  // branches alike, in file order — and the workspace repo last, only when
  // every project merge succeeded: the workspace branch's promoted context
  // describes the project merges and must never land ahead of them.
  //
  // A merge that failed is one of two kinds. A refusal, a PR that is gone,
  // a local branch that will not fast-forward: the entry is known not to
  // have merged, and is still open. And MERGE_UNCONFIRMED (gh:310): the
  // forge gave the merge call no answer and the PR could not be read
  // afterwards, so nobody knows whether it merged. That entry is listed as
  // not confirmed and never as still open; the error's own text says that
  // re-running is safe. The workspace repo waits for either kind.
  const merged = [];
  const failures = [];
  const unconfirmed = new Set();
  const movedTo = new Map();
  const workspaceEntry = prs.find((p) => p.repo === WORKSPACE_REPO) ?? null;
  const mergeOne = async (p) => {
    if (modeOfEntry(p) === 'local') {
      await mergeLocalEntry(deps.gitFn, rootDir, p);
    } else if (!alreadyMerged.has(p.id)) {
      await entryForge(ws, deps, p).prMerge({
        id: p.id, strategy: p.mergeMethod ?? 'squash', deleteBranch: true, base: recordedBase(p),
      });
    }
    merged.push(p);
  };
  const attemptMerge = async (p) => {
    try {
      await mergeOne(p);
    } catch (err) {
      if (err?.code === 'BASE_CHANGED') movedTo.set(p, err.actual ?? '<branch>');
      failures.push(movedTo.has(p) ? movedBaseText(p, err.expected, err.actual) : `${p.repo}: ${err.message}`);
      if (err?.code === 'MERGE_UNCONFIRMED') unconfirmed.add(p);
    }
  };
  for (const p of prs.filter((x) => x !== workspaceEntry)) {
    await attemptMerge(p);
  }
  if (failures.length === 0 && workspaceEntry) await attemptMerge(workspaceEntry);
  if (failures.length > 0) {
    const named = (p) => `${p.repo}: ${p.url ?? p.branch}`;
    // The workspace entry is not attempted after a failure, but it may have
    // been merged before this run.
    const left = prs.filter((p) => !merged.includes(p) && !doneBefore(p));
    const open = left.filter((p) => !unconfirmed.has(p)).map(named);
    // A clause is printed only when it has an entry: "Still open:" with
    // nothing after it would say less than nothing.
    const clauses = [];
    if (open.length > 0) clauses.push(`Still open: ${open.join(', ')}`);
    if (unconfirmed.size > 0) {
      clauses.push(`Not confirmed: ${prs.filter((p) => unconfirmed.has(p)).map(named).join(', ')}`);
    }
    const next = movedTo.size === 0
      ? 'Fix the failure and re-run --merge.'
      : movedBaseAdvice(left, (p) => movedTo.get(p) ?? recordedBase(p), { unknown: [...unconfirmed] });
    throw new Error(
      `merge stopped (${failures.join('; ')}). ${clauses.join('. ')}. The workspace repo is never merged ahead of the project repos. ${next}`,
    );
  }

  // Every entry in the file is merged from here on. The launcher pull is a
  // convenience, not a gate: it happens only when the launcher sits on the
  // workspace default branch and "." itself was not merged locally — that
  // merge ran in the launcher, so it already has the work — a failure is a
  // reported flag rather than an error (the merges stand and the issue
  // still closes), and the user is told to pull by hand before teardown.
  const result = {
    merged: merged.map((p) => (modeOfEntry(p) === 'local'
      ? { repo: p.repo, mode: 'local', branch: p.branch, base: p.base }
      : { repo: p.repo, mode: 'forge', number: p.number, url: p.url })),
    closed: null,
  };
  // The bypass is logged, not silent: whoever reads the JSON can see the
  // gate was skipped, not passed.
  if (args.skipChecks) result.checksSkipped = true;
  if (merged.some((p) => p.repo === WORKSPACE_REPO && modeOfEntry(p) === 'local')) {
    result.pullSkipped = 'workspace merged locally';
  } else {
    const launcherBranch = gitOut(deps.gitFn, rootDir, ['branch', '--show-current']) || '(detached HEAD)';
    if (launcherBranch !== defaultBranchFor(rootDir, WORKSPACE_REPO, deps.gitFn)) {
      result.pullSkipped = `launcher on ${launcherBranch}`;
    } else if (mergeModeFor(rootDir, WORKSPACE_REPO, { gitFn: deps.gitFn }) === 'local') {
      // The workspace repo merges into the launcher itself — or was not part
      // of this task at all; either way no forge merge happened that a pull
      // could fetch.
      result.pullSkipped = 'workspace repo is local';
    } else if (gitCheck(deps.gitFn, rootDir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).status !== 0) {
      result.pullSkipped = 'launcher has no upstream';
    } else {
      // --no-rebase, because --ff-only alone does not keep `git pull` from
      // rebasing: with pull.rebase set, pull runs a rebase, and a rebase
      // refuses to start while the tree has uncommitted changes — even in
      // files the incoming commits never touch — so the launcher stayed
      // behind with pullFailed (gh:303). The flag outranks pull.rebase and
      // branch.<name>.rebase alike; -c pull.rebase=false would lose to the
      // per-branch setting. A merge still stops short of overwriting an edit
      // the fast-forward would change.
      const pull = gitCheck(deps.gitFn, rootDir, ['pull', '--no-rebase', '--ff-only']);
      if (pull.status !== 0) result.pullFailed = true;
    }
  }

  // The close needs both halves: a work item to close, and a tracker to
  // close it on. A workspace without a tracker still merges everything —
  // it just reports the skipped close instead of pretending one happened.
  if (args.workItem) {
    if (!ws.workspace?.tracker) {
      result.closeSkipped = 'no tracker configured';
    } else {
      const tracker = deps.trackerFactory(ws.workspace.tracker);
      const parts = merged.map((p) => (modeOfEntry(p) === 'local' ? `${p.repo} ${p.branch}->${p.base}` : p.url));
      await tracker.closeIssue(args.workItem, { comment: `Merged: ${parts.join(' ')}` });
      result.closed = args.workItem;
    }
  }
  return result;
}

// --checks (gh:201/gh:202): read every entry's CI through the same
// prChecks call --merge gates on, without merging anything — the state
// /complete-work shows before the merge question, and before stopping in
// operator mode. Local entries report 'none': there is no forge to ask.
async function readChecks(args, deps) {
  const rootDir = resolve(args.root);
  const ws = readWorkspace(rootDir);
  const prs = loadPrs(args.prs);
  if (prs.some((p) => modeOfEntry(p) === 'forge')) assertForgeEnabled(ws);
  const checks = [];
  for (const p of prs) {
    if (modeOfEntry(p) === 'local') {
      checks.push({ repo: p.repo, mode: 'local', state: 'none', url: null, failing: [] });
      continue;
    }
    const result = await entryForge(ws, deps, p).prChecks({ id: p.id });
    checks.push({
      repo: p.repo, mode: 'forge', state: result.state, url: result.url,
      failing: result.failing ?? [], ...(result.note ? { note: result.note } : {}),
    });
  }
  return { checks };
}

const MODE_FLAGS = new Set(['--create', '--merge', '--checks']);
const VALUE_FLAGS = new Set(['--root', '--branch', '--work-item', '--chat', '--prs', '--out', '--wait-timeout']);

function parseArgs(argv) {
  const args = {
    root: '.', mode: null, branch: null, workItem: null, chat: null,
    repos: [], bodyFiles: new Map(), worktrees: new Map(), bases: new Map(), prs: null, out: null, forceWithLease: false,
    wait: false, waitTimeout: null, skipChecks: false, approved: false,
  };
  const rest = argv.slice(2);
  const value = (i, flag) => {
    const v = rest[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} requires a value`);
    return v;
  };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (MODE_FLAGS.has(a)) {
      if (args.mode) throw new Error(`only one of --create, --merge, --checks may be given (already have --${args.mode})`);
      args.mode = a.slice(2);
      continue;
    }
    if (a === '--repo') { args.repos.push(value(i, a)); i += 1; continue; }
    if (a === '--worktree') {
      // <repo>=<path>, "." for the workspace repo, like --body-file. The repo
      // is checked here because it becomes a key the entries are matched by.
      const v = value(i, a);
      const eq = v.indexOf('=');
      const repo = eq > 0 ? v.slice(0, eq) : '';
      const path = eq >= 0 ? v.slice(eq + 1) : '';
      const shaped = path !== '' && (repo === WORKSPACE_REPO || (repo !== '..' && /^[A-Za-z0-9._-]+$/.test(repo)));
      if (!shaped) {
        throw new Error(`--worktree expects <repo>=<path> ("." is the workspace repo), got: ${v}`);
      }
      // One checkout per repo. A second flag for the same repo is two
      // answers to one question, not a revision of the first: refused here,
      // before any git runs.
      if (args.worktrees.has(repo)) {
        throw new Error(`--worktree names repo "${repo}" twice (${args.worktrees.get(repo)}, then ${path}) — give each repo one checkout`);
      }
      args.worktrees.set(repo, path);
      i += 1;
      continue;
    }
    if (a === '--base') {
      const v = value(i, a);
      const eq = v.indexOf('=');
      if (eq <= 0 || eq === v.length - 1) throw new Error(`--base expects <repo>=<branch> ("." is the workspace repo), got: ${v}`);
      const repo = v.slice(0, eq);
      if (args.bases.has(repo)) throw new Error(`--base names repo "${repo}" twice — give each repo one base`);
      args.bases.set(repo, v.slice(eq + 1));
      i += 1;
      continue;
    }
    if (a === '--body-file') {
      const v = value(i, a);
      const eq = v.indexOf('=');
      if (eq <= 0) throw new Error(`--body-file expects <repo>=<path>, got: ${v}`);
      args.bodyFiles.set(v.slice(0, eq), v.slice(eq + 1));
      i += 1;
      continue;
    }
    if (a === '--force-with-lease') { args.forceWithLease = true; continue; }
    if (a === '--wait') { args.wait = true; continue; }
    if (a === '--skip-checks') { args.skipChecks = true; continue; }
    if (a === '--approved') { args.approved = true; continue; }
    if (VALUE_FLAGS.has(a)) {
      args[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value(i, a);
      i += 1;
      continue;
    }
    throw new Error(`unknown argument: ${a}`);
  }
  if (!args.mode) throw new Error('one of --create, --merge, --checks is required');
  if (args.mode === 'create') {
    if (!args.branch) throw new Error('--create requires --branch');
    if (!args.chat && args.repos.length === 0) throw new Error('--create requires --chat or at least one --repo');
    if (args.prs) throw new Error('--prs is only valid with --merge or --checks');
    if (args.wait) throw new Error('--wait is only valid with --merge');
    if (args.waitTimeout) throw new Error('--wait-timeout is only valid with --merge');
    if (args.skipChecks) throw new Error('--skip-checks is only valid with --merge');
    if (args.approved) throw new Error('--approved is only valid with --merge');
  } else {
    if (!args.prs) throw new Error(`--${args.mode} requires --prs`);
    // These two act on the entries as the PRs file records them. A checkout
    // passed here would be stored unchecked, so it is refused, not taken.
    if (args.worktrees.size > 0) {
      throw new Error(`--worktree is only valid with --create — --${args.mode} uses the checkout recorded in the PRs file`);
    }
    for (const flag of ['branch', 'chat']) {
      if (args[flag]) throw new Error(`--${flag} is only valid with --create`);
    }
    if (args.repos.length > 0) throw new Error('--repo is only valid with --create');
    if (args.bodyFiles.size > 0) throw new Error('--body-file is only valid with --create');
    if (args.bases.size > 0) throw new Error('--base is only valid with --create');
    if (args.forceWithLease) throw new Error('--force-with-lease is only valid with --create');
    if (args.out) throw new Error('--out is only valid with --create');
    if (args.mode === 'checks') {
      if (args.workItem) throw new Error('--work-item is only valid with --create or --merge');
      if (args.wait) throw new Error('--wait is only valid with --merge');
      if (args.waitTimeout) throw new Error('--wait-timeout is only valid with --merge');
      if (args.skipChecks) throw new Error('--skip-checks is only valid with --merge');
      if (args.approved) throw new Error('--approved is only valid with --merge');
    } else if (args.waitTimeout) {
      if (!args.wait) throw new Error('--wait-timeout is only valid with --wait');
      const n = Number(args.waitTimeout);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`--wait-timeout needs a positive number of minutes, got: ${args.waitTimeout}`);
      }
    }
  }
  return args;
}

/**
 * Run one task-pr command. `argv` is a process.argv-shaped array; `deps`
 * is injectable so tests can fake git, the forge, the tracker, the --wait
 * polling sleep, the two identity hooks, and gh, glab and a token command
 * themselves. spawnFn is what those three CLIs and commands run with;
 * identityPreflight mints a token and discards it, to stop a run whose token
 * command is broken before it pushes or merges; pushEnv is the environment
 * one repo's git push runs with (pushEnvFor), or undefined. sleepFn is every
 * wait the run makes, a real forge's re-reads through an outage included
 * (gh:310), so a test that injects one never waits for real:
 *   { gitFn, spawnFn, forgeFactory, trackerFactory, identityPreflight, pushEnv, sleepFn }
 * Resolves with the command's JSON result; throws on any failure.
 */
async function run(argv, deps = {}) {
  const args = parseArgs(argv);
  // An identity's token command (gh:254) runs from the launcher, so its
  // paths resolve the way workspace.json writes them.
  const cwd = resolve(args.root ?? '.');
  const spawnFn = deps.spawnFn ?? spawnSync;
  const resolved = {
    gitFn: spawnSync,
    // `resolved` is complete by the time a forge is built, so its sleepFn
    // is the run's — a test's, when one is injected.
    forgeFactory: (config) => createForge(config, { cwd, spawnFn, sleepFn: (ms) => resolved.sleepFn(ms) }),
    trackerFactory: (config) => createTracker(config, { cwd, spawnFn }),
    // Mint one token now for an identity covering any of ops, so a broken
    // token command stops the run before its first push or merge (gh:254).
    identityPreflight: (config, kind, ops) => preflightWriteIdentity(identityFor(config, kind), ops, { cwd, spawnFn }),
    pushEnv: (config) => pushEnvFor(config, cwd, { spawnFn }),
    sleepFn: (ms) => new Promise((r) => setTimeout(r, ms)),
    ...deps,
  };
  if (args.mode === 'create') return createPrs(args, resolved);
  if (args.mode === 'merge') return mergePrs(args, resolved);
  return readChecks(args, resolved);
}

async function main() {
  const out = await run(process.argv);
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

if (isMainModule(import.meta.url)) {
  if (wantsHelp(process.argv)) {
    printUsage(import.meta.url);
  } else {
    main().catch((err) => {
      process.stderr.write(`task-pr: ${err.message}\n`);
      process.exit(2);
    });
  }
}

export { run, parseArgs, pushEnvFor };
export { parseForgeRemote, mergeModeFor, mergeApprovalFor, mergeMethodFor, perRepoForge, forgeConfigForRepo } from './merge-mode.mjs';
