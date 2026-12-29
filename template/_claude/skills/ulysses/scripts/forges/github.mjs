// GitHub forge adapter. Wraps the `gh` CLI via an injectable spawnFn so
// tests can mock without spawning a real subprocess (mirrors the pattern
// in trackers/github-issues.mjs).
//
// All operations target a single default `repo` resolved at construction
// time from `config.repo` (e.g. `"owner/name"`) or from the local git
// origin remote when `config.repo` is unset or `"auto"`. Per-call `repo`
// overrides allow targeting a different repo when needed.

import '../../lib/require-node.mjs';
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import { parseForgeRemote, sshHostname } from '../merge-mode.mjs';
import {
  PrNotFound,
  ReleaseNotFound,
  WorkflowNotFound,
  MergeRejected,
  BaseChanged,
  ForgeUnavailable,
  isUnavailable,
  readBeforeMerge,
  settleUnprovenMerge,
} from './interface.mjs';

const PR_VIEW_FIELDS = 'number,url,state,title,mergeable,mergeStateStatus,reviewDecision,headRefName,baseRefName,isDraft,mergedAt,createdAt,updatedAt';

// sleepFn is how a re-read waits for the forge to answer again (gh:310);
// unset, it is a real timer. Tests inject one that records instead.
export function createGithubAdapter(config, { spawnFn = nodeSpawnSync, sleepFn } = {}) {
  const defaultRepo = resolveRepo(config, spawnFn);

  function gh(args, { input } = {}) {
    const result = spawnFn('gh', args, {
      input,
      encoding: 'utf-8',
      stdio: input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['inherit', 'pipe', 'pipe'],
    });
    return result;
  }

  function ghOrThrow(args, opts) {
    const result = gh(args, opts);
    if (result.status !== 0) {
      throw new Error(`gh ${args.join(' ')} failed: ${(result.stderr || '').trim()}`);
    }
    return result.stdout || '';
  }

  function repoFor(override) {
    return override || defaultRepo;
  }

  async function prCreate({ title, body = '', draft = false, base, head, repo }) {
    if (!title) throw new Error('prCreate: title is required');
    const args = ['pr', 'create', '--repo', repoFor(repo), '--title', title, '--body-file', '-'];
    if (draft) args.push('--draft');
    if (base) args.push('--base', base);
    if (head) args.push('--head', head);
    const stdout = ghOrThrow(args, { input: body }).trim();
    // gh pr create prints the PR URL on success; sometimes preceded by warnings.
    const url = stdout.split('\n').filter(Boolean).pop();
    const m = url.match(/\/pull\/(\d+)/);
    if (!m) throw new Error(`Could not parse PR number from gh output: ${stdout}`);
    const number = parseInt(m[1], 10);
    return { id: `${repoFor(repo)}#${number}`, url, number };
  }

  // The PR's merge state, read over REST: `merged`, the branch it targets,
  // and where its head branch lives. `gh pr view` is GraphQL, and GraphQL can keep answering
  // OPEN for minutes after a PR merged — which is how re-runs came to send
  // a merge again behind a 504 (gh:310). REST answers at once. Only stdout
  // is the PR: gh can print a hint on stderr beside a good read. The forge
  // being down for the count is ForgeUnavailable, and is checked before
  // not-found, since a 5xx body can carry not-found words.
  function readMergeState(repo, number, id) {
    const path = `repos/${repo}/pulls/${number}`;
    const result = gh(['api', path]);
    const stderr = (result.stderr || '').trim();
    if (result.status !== 0) {
      if (isUnavailable(stderr)) {
        throw new ForgeUnavailable(`gh api ${path} failed: ${stderr}`);
      }
      if (/not\s+found|\b404\b/i.test(stderr)) {
        throw new PrNotFound(id);
      }
      throw new Error(`gh api ${path} failed: ${stderr}`);
    }
    let raw;
    try {
      raw = JSON.parse(result.stdout || '');
    } catch (err) {
      throw new Error(`gh api ${path} returned unparseable output: ${err.message}`);
    }
    const head = raw?.head ?? {};
    return {
      merged: raw?.merged === true,
      baseRef: raw?.base?.ref ?? null,
      headRef: head.ref ?? null,
      headRepo: head.repo?.full_name ?? null,
    };
  }

  // gh deletes the head branch itself, but only when its merge call runs
  // through to the end. A merge that landed without that — the server
  // merged, then the gateway answered 504 — leaves the branch behind, so it
  // is deleted here, after a merge this adapter sent. Never for a PR that
  // was merged before the call: that call merged nothing, and somebody may
  // have pushed to the branch since. Best-effort: the merge stands whatever
  // this call says, and the branch may be gone already. A fork's branch
  // belongs to another repository and is never touched; this repository's
  // name is compared without regard to case, as GitHub compares its own.
  // Each segment of the ref is encoded for its place in the path: a `#`, a
  // `?` or a space in a branch name would otherwise end it, and
  // `feature/foo#12` would delete `feature/foo`.
  function deleteHeadBranch(repo, state) {
    if (!state.headRef || !state.headRepo || state.headRepo.toLowerCase() !== repo.toLowerCase()) return;
    const ref = state.headRef.split('/').map(encodeURIComponent).join('/');
    gh(['api', '--method', 'DELETE', `repos/${repo}/git/refs/heads/${ref}`]);
  }

  // The merge command is run at most once, and only once the PR is known to
  // be unmerged. That first read is what makes a re-run safe behind a 504: a
  // PR an earlier run merged is read merged, and nothing is sent. It is also
  // the last look at where the PR points: with `base` given, one that targets
  // any other branch by now is refused (gh:328). And the
  // command's exit is not taken as the merge's story — gh can merge a PR and
  // then fail to delete its branch — so after any failure the PR is read
  // once more before anything is reported (settleUnprovenMerge). Read merged
  // is success, with the branch deleted as gh would have; read not merged,
  // the call's own error stands. Behind a 5xx the read is kept up longer,
  // since a merge can land a few seconds after its 504 (gh:310).
  async function prMerge({ id, strategy = 'merge', deleteBranch = false, base, repo }) {
    if (!id) throw new Error('prMerge: id is required');
    const { number, repo: parsedRepo } = parsePrId(id, repoFor(repo));
    const args = ['pr', 'merge', String(number), '--repo', parsedRepo];
    switch (strategy) {
      case 'merge': args.push('--merge'); break;
      case 'squash': args.push('--squash'); break;
      case 'rebase': args.push('--rebase'); break;
      default: throw new Error(`prMerge: unknown strategy: ${strategy}`);
    }
    if (deleteBranch) args.push('--delete-branch');
    const url = `https://github.com/${parsedRepo}/pull/${number}`;
    const read = () => readMergeState(parsedRepo, number, id);

    const before = await readBeforeMerge(read, { what: 'the pull request', sleepFn });
    // Merged before this call, so nothing to send — and no branch to delete.
    if (before.merged) return { merged: true, url };
    if (base && before.baseRef !== base) throw new BaseChanged(id, { expected: base, actual: before.baseRef });

    const result = gh(args);
    if (result.status === 0) return { merged: true, url };
    const stderr = (result.stderr || '').trim();
    // Distinguish "not found" from "rejected" so callers can react.
    const notFound = /not\s+found|could\s+not\s+resolve/i.test(stderr);
    const settled = await settleUnprovenMerge({
      call: isUnavailable(stderr) ? 'unanswered' : 'refused',
      id,
      reason: stderr || 'gh pr merge exited non-zero',
      read,
      isMerged: (state) => state.merged,
      sleepFn,
    });
    if (settled.merged) {
      // The merge this call sent landed, and gh's call did not run through
      // to the end: the branch is still to delete.
      if (deleteBranch) deleteHeadBranch(parsedRepo, settled.value);
      return { merged: true, url };
    }
    if (notFound) throw new PrNotFound(id);
    throw new MergeRejected(id, stderr || 'gh pr merge exited non-zero');
  }

  async function prView({ id, repo, json }) {
    if (!id) throw new Error('prView: id is required');
    const { number, repo: parsedRepo } = parsePrId(id, repoFor(repo));
    const fields = json || PR_VIEW_FIELDS;
    const result = gh(['pr', 'view', String(number), '--repo', parsedRepo, '--json', fields]);
    if (result.status !== 0) {
      const stderr = (result.stderr || '').trim();
      // The forge not answering is not the PR being gone: unavailable is
      // checked first, since its text can carry not-found words (gh:310).
      if (isUnavailable(stderr)) {
        throw new ForgeUnavailable(`gh pr view failed: ${stderr}`);
      }
      if (/not\s+found|could\s+not\s+resolve/i.test(stderr)) {
        throw new PrNotFound(id);
      }
      throw new Error(`gh pr view failed: ${stderr}`);
    }
    const raw = JSON.parse(result.stdout);
    return {
      id,
      number: raw.number,
      url: raw.url,
      state: raw.state,
      title: raw.title,
      mergeable: raw.mergeable,
      mergeStateStatus: raw.mergeStateStatus,
      reviewDecision: raw.reviewDecision,
      headRefName: raw.headRefName,
      baseRefName: raw.baseRefName,
      isDraft: raw.isDraft,
      mergedAt: raw.mergedAt,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      _raw: raw,
    };
  }

  // Listing merged PRs is how /release proves the unreleased-notes pile is
  // complete rather than merely empty (gh:89). `search` takes gh's raw search
  // syntax so callers can bound by merge date without this adapter growing a
  // date-range vocabulary of its own.
  async function prList({ state = 'merged', base, head, search, limit = 100, repo }) {
    const target = repoFor(repo);
    const args = [
      'pr', 'list', '--repo', target,
      '--state', state,
      '--limit', String(limit),
      '--json', 'number,title,url,headRefName,headRefOid,baseRefName,mergedAt,state',
    ];
    if (base) args.push('--base', base);
    if (head) args.push('--head', head);
    if (search) args.push('--search', search);
    const stdout = ghOrThrow(args).trim();
    const raw = stdout ? JSON.parse(stdout) : [];
    const list = raw.map((p) => ({
      id: `${target}#${p.number}`,
      number: p.number,
      title: p.title,
      url: p.url,
      headRefName: p.headRefName,
      headSha: p.headRefOid ?? null,
      baseRefName: p.baseRefName,
      mergedAt: p.mergedAt,
      state: p.state,
    }));
    if (raw.length >= limit) Object.defineProperty(list, 'truncated', { value: true });
    return list;
  }

  // The PR's CI picture, from `gh pr checks` (which categorizes each check
  // row into a `bucket`: pass, fail, pending, skipping, cancel — the
  // aggregate state derives from those, not from `state`, whose vocabulary
  // is wider and matters less). gh exits non-zero when any check fails or
  // is pending, so the exit status carries nothing the JSON does not. A PR
  // with no CI at all prints no JSON: gh 2.89 exits 1 with "no checks
  // reported on the '<branch>' branch" on stderr — that absence is the
  // answer, 'none', while any other prose (auth, not-found) is a real
  // error. A forge that cannot answer is its own case, ForgeUnavailable
  // (gh:310): the PR's CI is unknown, not absent and not failed, and it is
  // never 'none' — that would let a merge through. It is not retried here;
  // a caller that can wait reads again. A cancelled check never passed and
  // reads as failing; a skipped one is an expected matrix leg and counts as
  // a pass.
  async function prChecks({ id, repo }) {
    if (!id) throw new Error('prChecks: id is required');
    const { number, repo: parsedRepo } = parsePrId(id, repoFor(repo));
    const result = gh(['pr', 'checks', String(number), '--repo', parsedRepo, '--json', 'name,state,bucket,link']);
    let rows;
    try {
      rows = JSON.parse(result.stdout || '');
    } catch {
      const stderr = (result.stderr || result.stdout || '').trim();
      if (isUnavailable(stderr)) {
        throw new ForgeUnavailable(`gh pr checks ${number} failed: ${stderr}`);
      }
      if (/not\s+found|could\s+not\s+resolve/i.test(stderr)) {
        throw new PrNotFound(id);
      }
      if (/no checks reported/i.test(stderr)) {
        return {
          state: 'none',
          url: `https://github.com/${parsedRepo}/pull/${number}/checks`,
          failing: [],
        };
      }
      throw new Error(`gh pr checks ${number} failed: ${stderr}`);
    }
    if (!Array.isArray(rows)) {
      throw new Error(`gh pr checks ${number} returned unparseable output: ${result.stdout}`);
    }
    const failing = rows
      .filter((c) => c.bucket === 'fail' || c.bucket === 'cancel')
      .map((c) => ({ name: c.name, url: c.link }));
    const state = failing.length > 0 ? 'failure'
      : rows.some((c) => c.bucket === 'pending') ? 'pending'
      : rows.length === 0 ? 'none'
      : 'success';
    return {
      state,
      url: `https://github.com/${parsedRepo}/pull/${number}/checks`,
      failing,
    };
  }

  async function releaseView({ tag, repo }) {
    if (!tag) throw new Error('releaseView: tag is required');
    const target = repoFor(repo);
    const result = gh(['release', 'view', tag, '--repo', target, '--json', 'name,tagName,url,publishedAt,isDraft,isPrerelease']);
    if (result.status !== 0) {
      const stderr = (result.stderr || '').trim();
      if (/release\s+not\s+found|not\s+found/i.test(stderr)) {
        throw new ReleaseNotFound(tag);
      }
      throw new Error(`gh release view failed: ${stderr}`);
    }
    const raw = JSON.parse(result.stdout);
    return {
      tag: raw.tagName,
      name: raw.name,
      url: raw.url,
      publishedAt: raw.publishedAt,
      isDraft: raw.isDraft,
      isPrerelease: raw.isPrerelease,
    };
  }

  // Creating the release is where release notes now come from: with
  // --generate-notes the forge builds them from merged PR titles, so the
  // workspace keeps no notes files of its own (gh:157).
  async function releaseCreate({ tag, target, title, generateNotes = true, repo }) {
    if (!tag) throw new Error('releaseCreate: tag is required');
    const args = ['release', 'create', tag, '--repo', repoFor(repo)];
    if (target) args.push('--target', target);
    if (title) args.push('--title', title);
    if (generateNotes) args.push('--generate-notes');
    const stdout = ghOrThrow(args).trim();
    // gh prints the release URL on success; sometimes preceded by warnings.
    const url = stdout.split('\n').filter(Boolean).pop();
    return { url, tag };
  }

  async function workflowRunFind({ workflow, branch, repo, limit = 1 }) {
    if (!workflow) throw new Error('workflowRunFind: workflow is required');
    const target = repoFor(repo);
    const args = [
      'run', 'list',
      '--repo', target,
      '--workflow', workflow,
      '--limit', String(limit),
      '--json', 'databaseId,status,conclusion,url,headBranch,createdAt',
    ];
    if (branch) args.push('--branch', branch);
    const result = gh(args);
    if (result.status !== 0) {
      throw new Error(`gh run list failed: ${(result.stderr || '').trim()}`);
    }
    const runs = JSON.parse(result.stdout);
    if (runs.length === 0) return null;
    const first = runs[0];
    return {
      runId: String(first.databaseId),
      status: first.status,
      conclusion: first.conclusion,
      url: first.url,
      branch: first.headBranch,
      createdAt: first.createdAt,
    };
  }

  async function workflowRunWatch({ runId, repo, exitStatus = false }) {
    if (!runId) throw new Error('workflowRunWatch: runId is required');
    const target = repoFor(repo);
    const args = ['run', 'watch', String(runId), '--repo', target];
    if (exitStatus) args.push('--exit-status');
    const result = gh(args);
    if (result.status === 0) return { exitCode: 0 };
    // Distinguish "couldn't find" from "ran but failed".
    const stderr = (result.stderr || '').trim();
    if (/not\s+found|could\s+not\s+find/i.test(stderr)) {
      throw new WorkflowNotFound({ runId });
    }
    // `--exit-status` makes gh exit non-zero on workflow failure; surface
    // that without throwing so callers can record the failure URL.
    return { exitCode: result.status, stderr };
  }

  return {
    prCreate,
    prMerge,
    prView,
    prList,
    prChecks,
    releaseView,
    releaseCreate,
    workflowRunFind,
    workflowRunWatch,
    get identity() { return `github:${defaultRepo}`; },
  };
}

// "owner/name#NUMBER" or just NUMBER (defaulting to the adapter's repo).
function parsePrId(id, fallbackRepo) {
  if (typeof id === 'number') return { number: id, repo: fallbackRepo };
  const m1 = String(id).match(/^(?<repo>[^#\s]+\/[^#\s]+)#(?<number>\d+)$/);
  if (m1) return { number: parseInt(m1.groups.number, 10), repo: m1.groups.repo };
  const m2 = String(id).match(/^#?(\d+)$/);
  if (m2) return { number: parseInt(m2[1], 10), repo: fallbackRepo };
  throw new Error(`Unparseable PR id: ${id}`);
}

function resolveRepo(config, spawnFn) {
  if (config?.repo && config.repo !== 'auto') return config.repo;
  const result = spawnFn('git', ['remote', 'get-url', 'origin'], { encoding: 'utf-8' });
  if (result.status !== 0) {
    throw new Error(`git remote get-url failed: ${(result.stderr || '').trim()}`);
  }
  const m = result.stdout.trim().match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/);
  if (!m) {
    // An SSH host alias (git@github-work:owner/repo) — resolve it the way
    // task-pr does, through ~/.ssh/config (gh:280).
    const parsed = parseForgeRemote(result.stdout.trim(), { resolveHost: (h) => sshHostname(h, { spawnFn }) });
    if (parsed?.forge === 'github') return parsed.slug;
    throw new Error(`Cannot parse GitHub remote: ${result.stdout.trim()}`);
  }
  return `${m[1]}/${m[2]}`;
}
