// GitHub Issues adapter. Wraps the `gh` CLI via an injectable spawnFn.
// Issue IDs are opaque strings: "gh:N" for an issue in the tracker's repo,
// "gh:owner/name#N" for one in any other (gh:313). Code outside this file does
// not need to parse them; routing is handled by interface.mjs.

import '../../lib/require-node.mjs';
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import { parseForgeRemote, sshHostname } from '../merge-mode.mjs';
import { AlreadyAssignedError, resolveEpicLabelPrefix } from './interface.mjs';

const ISSUE_FIELDS = 'number,title,body,state,assignees,labels,milestone,url,createdAt,updatedAt';

const STANDARD_LABELS = [
  { name: 'bug', color: 'd73a4a' },
  { name: 'feat', color: 'a2eeef' },
  { name: 'chore', color: 'cfd3d7' },
  { name: 'P1', color: 'b60205' },
  { name: 'P2', color: 'fbca04' },
  { name: 'P3', color: '0e8a16' },
];

// Epic labels share one colour so they read as a family in the UI;
// createEpic never rewrites a label that already exists, so a team that
// recolours theirs keeps their choice.
const EPIC_LABEL_COLOR = '5319e7';

export function createGithubAdapter(config, { spawnFn = nodeSpawnSync } = {}) {
  const repo = resolveRepo(config, spawnFn);
  let loginCache = null;

  function gh(args, { input } = {}) {
    const result = spawnFn('gh', args, {
      input,
      encoding: 'utf-8',
      stdio: input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['inherit', 'pipe', 'pipe'],
    });
    if (result.status !== 0) {
      throw new Error(`gh ${args.join(' ')} failed: ${(result.stderr || '').trim()}`);
    }
    return result.stdout || '';
  }

  function getLogin() {
    if (loginCache) return loginCache;
    loginCache = gh(['api', 'user', '--jq', '.login']).trim();
    return loginCache;
  }

  function sameRepo(a, b) {
    return a.toLowerCase() === b.toLowerCase();
  }

  function idFor(num, inRepo) {
    return sameRepo(inRepo, repo) ? `gh:${num}` : `gh:${inRepo}#${num}`;
  }

  function normalize(raw, inRepo = repo) {
    return {
      id: idFor(raw.number, inRepo),
      number: raw.number,
      title: raw.title,
      body: raw.body || '',
      state: (raw.state || '').toLowerCase() === 'closed' ? 'closed' : 'open',
      assignees: (raw.assignees || []).map(a => a.login),
      labels: (raw.labels || []).map(l => l.name),
      milestone: raw.milestone?.title ?? null,
      url: raw.url,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    };
  }

  // An id names its repo when that is not the tracker's (gh:313): a
  // workspace may track its own work in one repo and take tasks from issues
  // that live beside the code. A qualified id naming the tracker's own repo
  // is the same issue as the bare one.
  function parseIssueId(issueId) {
    const m = String(issueId).match(/^gh:(?:([\w.-]+\/[\w.-]+)#)?(\d+)$/);
    if (!m) throw new Error(`Not a GitHub issue ID: ${issueId} — expected gh:N, or gh:owner/name#N for an issue outside ${repo}`);
    const own = !m[1] || sameRepo(m[1], repo);
    return { number: parseInt(m[2], 10), repo: own ? repo : m[1] };
  }

  async function listAssignedToMe() {
    const me = getLogin();
    const stdout = gh(['issue', 'list', '--repo', repo, '--assignee', me, '--state', 'open', '--json', ISSUE_FIELDS]);
    return JSON.parse(stdout).map((raw) => normalize(raw));
  }

  async function listUnassigned() {
    const stdout = gh(['issue', 'list', '--repo', repo, '--search', 'no:assignee', '--state', 'open', '--json', ISSUE_FIELDS]);
    return JSON.parse(stdout).map((raw) => normalize(raw));
  }

  async function getIssue(issueId) {
    const target = parseIssueId(issueId);
    const stdout = gh(['issue', 'view', String(target.number), '--repo', target.repo, '--json', ISSUE_FIELDS]);
    return normalize(JSON.parse(stdout), target.repo);
  }

  async function claim(issueId) {
    const me = getLogin();
    const issue = await getIssue(issueId);
    const others = issue.assignees.filter(a => a !== me);
    if (others.length > 0) {
      throw new AlreadyAssignedError(issueId, others);
    }
    if (!issue.assignees.includes(me)) {
      gh(['issue', 'edit', String(issue.number), '--repo', parseIssueId(issueId).repo, '--add-assignee', me]);
      return getIssue(issueId);
    }
    return issue;
  }

  async function createIssue({ title, body = '', labels = [], milestone = null }) {
    const args = ['issue', 'create', '--repo', repo, '--title', title, '--body-file', '-'];
    if (labels.length > 0) args.push('--label', labels.join(','));
    if (milestone) args.push('--milestone', milestone);
    const stdout = gh(args, { input: body });
    const m = stdout.match(/\/issues\/(\d+)/);
    if (!m) throw new Error(`Could not parse issue number from: ${stdout.trim()}`);
    return getIssue(`gh:${m[1]}`);
  }

  async function comment(issueId, body) {
    const target = parseIssueId(issueId);
    gh(['issue', 'comment', String(target.number), '--repo', target.repo, '--body-file', '-'], { input: body });
  }

  // A closing reference for PR bodies: `#N` closes an issue in the PR's own
  // repo, `owner/repo#N` reaches one living elsewhere. GitHub only honors a
  // bare `#N` when the PR and the issue share a repo, so callers pass the
  // PR's repo as fromRepo and this decides which shape closes the right
  // issue. No `fromRepo` means the PR is in the tracker's repo.
  function issueRef(issueId, { fromRepo = repo } = {}) {
    const target = parseIssueId(issueId);
    return !sameRepo(fromRepo, target.repo) ? `${target.repo}#${target.number}` : `#${target.number}`;
  }

  async function closeIssue(issueId, { comment: commentBody } = {}) {
    const target = parseIssueId(issueId);
    if (commentBody) {
      gh(['issue', 'comment', String(target.number), '--repo', target.repo, '--body-file', '-'], { input: commentBody });
    }
    gh(['issue', 'close', String(target.number), '--repo', target.repo]);
  }

  async function ensureLabels() {
    for (const { name, color } of STANDARD_LABELS) {
      gh(['label', 'create', name, '--repo', repo, '--color', color, '--force']);
    }
  }

  async function ensureMilestone({ title, description = '', dueOn = null } = {}) {
    if (!title) throw new Error('ensureMilestone: title is required');
    const listStdout = gh(['api', `repos/${repo}/milestones?state=all&per_page=100`]);
    const existing = JSON.parse(listStdout).find(m => m.title === title);
    if (existing) return normalizeMilestone(existing);

    const args = ['api', `repos/${repo}/milestones`, '-X', 'POST', '-f', `title=${title}`];
    if (description) args.push('-f', `description=${description}`);
    if (dueOn) args.push('-f', `due_on=${dueOn}`);
    const created = JSON.parse(gh(args));
    return normalizeMilestone(created);
  }

  // ---- Epics --------------------------------------------------------------
  // Label mode: an epic is a single label `epicLabelPrefix + name` on every
  // issue in it, so an issue carries exactly one epic and `listEpicIssues`
  // is a label query. GitHub has no native epic object — sub-issues could
  // back a native mode one day, but until then `epics: "native"` fails
  // loudly per call rather than degrading to labels, because a team that
  // asked for native must find out, not silently get label semantics.
  const epicLabelPrefix = resolveEpicLabelPrefix(config);

  function requireLabelEpics(method) {
    if (config?.epics === 'native') {
      throw new Error(
        `github-issues does not support epics: "native" (${method}) — GitHub has no epic object; `
        + `sub-issues may back one later. Set workspace.tracker.epics to "label" (or remove it) `
        + `to use ${epicLabelPrefix}* labels.`,
      );
    }
  }

  function isEpicLabel(name) {
    return name.startsWith(epicLabelPrefix) && name !== epicLabelPrefix;
  }

  async function listEpics({ state } = {}) {
    // `state` exists for signature parity with native mode — a label has no
    // state, so every epic label is listed.
    requireLabelEpics('listEpics');
    // `--paginate` concatenates raw JSON pages into invalid JSON; the `--jq`
    // filter runs per page and streams names one per line, so both the walk
    // and the parse stay well-formed. (`gh label list --limit N` silently
    // caps at N — gh:195.)
    const stdout = gh(['api', '--paginate', `repos/${repo}/labels`, '--jq', '.[].name']);
    return stdout.split('\n')
      .map((name) => name.trim())
      .filter(isEpicLabel)
      .map((name) => ({ name: name.slice(epicLabelPrefix.length), native: false }));
  }

  // GitHub treats label names case-insensitively, so epic names match the
  // same way — and the label's own casing wins, so every later write uses
  // the canonical form.
  async function getEpic(name) {
    const wanted = String(name).toLowerCase();
    return (await listEpics()).find((e) => e.name.toLowerCase() === wanted) ?? null;
  }

  async function requireEpic(name) {
    const epic = await getEpic(name);
    if (!epic) {
      throw new Error(`Unknown epic "${name}" — create it with createEpic() first (assignment never mints epics).`);
    }
    return epic;
  }

  async function createEpic({ name, description = '' } = {}) {
    requireLabelEpics('createEpic');
    if (!name) throw new Error('createEpic: name is required');
    const existing = await getEpic(name);
    if (existing) return existing;
    const args = ['label', 'create', `${epicLabelPrefix}${name}`, '--repo', repo, '--color', EPIC_LABEL_COLOR];
    if (description) args.push('--description', description);
    gh(args);
    return { name, native: false };
  }

  // Exactly one epic per issue: stale epic labels (anything that is not the
  // target) drop and the target adds only when absent — one edit carries
  // both halves, and null strips every epic label.
  async function setIssueEpic(issueId, name) {
    requireLabelEpics('setIssueEpic');
    const { number: num, repo: issueRepo } = parseIssueId(issueId);
    // Epics are read from the tracker's repo, and another repo's issue
    // cannot carry them.
    if (issueRepo !== repo) throw new Error(`${issueId} is not in ${repo} — an epic covers the tracker's own issues`);
    let toAdd = null;
    if (name !== null && name !== undefined) {
      toAdd = `${epicLabelPrefix}${(await requireEpic(name)).name}`; // canonical casing
    }
    const issue = await getIssue(issueId);
    const current = issue.labels.filter(isEpicLabel);
    const stale = toAdd === null ? current : current.filter((l) => l !== toAdd);
    const needsAdd = toAdd !== null && !current.includes(toAdd);
    if (stale.length === 0 && !needsAdd) return;
    const args = ['issue', 'edit', String(num), '--repo', repo];
    for (const label of stale) args.push('--remove-label', label);
    if (needsAdd) args.push('--add-label', toAdd);
    gh(args);
  }

  async function listEpicIssues(name, { state = 'open' } = {}) {
    requireLabelEpics('listEpicIssues');
    if (!['open', 'closed', 'all'].includes(state)) {
      throw new Error(`listEpicIssues: state must be "open", "closed" or "all" — got "${state}"`);
    }
    const epic = await requireEpic(name);
    const stdout = gh([
      'issue', 'list', '--repo', repo, '--label', `${epicLabelPrefix}${epic.name}`,
      '--state', state, '--limit', '1000', '--json', ISSUE_FIELDS,
    ]);
    return JSON.parse(stdout).map((raw) => normalize(raw));
  }

  return {
    listAssignedToMe,
    listUnassigned,
    getIssue,
    claim,
    createIssue,
    comment,
    closeIssue,
    issueRef,
    ensureLabels,
    ensureMilestone,
    listEpics,
    getEpic,
    createEpic,
    setIssueEpic,
    listEpicIssues,
    get identity() { return `github-issues:${repo}`; },
  };
}

function normalizeMilestone(raw) {
  return {
    number: raw.number,
    title: raw.title,
    description: raw.description || '',
    state: raw.state, // 'open' | 'closed'
    dueOn: raw.due_on || null,
    url: raw.html_url,
  };
}

function resolveRepo(config, spawnFn) {
  if (config.repo && config.repo !== 'auto') return config.repo;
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
