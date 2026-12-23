// GitLab Issues adapter. Wraps the `glab` CLI via an injectable spawnFn
// (mirrors trackers/github-issues.mjs). Issue IDs are opaque strings:
// "gl:N" for an issue in the tracker's project, "gl:group/sub/project#N" for
// one in any other on the same host (gh:313). Code outside this file does not
// need to parse them; routing is handled by interface.mjs.
//
// The repo is a `group/sub/project` path (any depth); a self-managed
// instance is selected with `host` in the tracker config (GITLAB_HOST for
// glab, --hostname for `glab api`), defaulting to gitlab.com.

import '../../lib/require-node.mjs';
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import { parseForgeRemote, sshHostname } from '../merge-mode.mjs';
import { AlreadyAssignedError, resolveEpicLabelPrefix } from './interface.mjs';

const GITLAB_DEFAULT_HOST = 'gitlab.com';

const STANDARD_LABELS = [
  { name: 'bug', color: 'd73a4a' },
  { name: 'feat', color: 'a2eeef' },
  { name: 'chore', color: 'cfd3d7' },
  { name: 'P1', color: 'b60205' },
  { name: 'P2', color: 'fbca04' },
  { name: 'P3', color: '0e8a16' },
];

// Epic labels share one colour so they read as a family in the UI;
// createEpic never rewrites a label that already exists (there is no
// --force here anyway), so a team that recolours theirs keeps their
// choice. Native epics ignore it — GitLab owns their appearance.
const EPIC_LABEL_COLOR = '5319e7';

export function createGitlabAdapter(config, { spawnFn = nodeSpawnSync } = {}) {
  const repo = resolveRepo(config, spawnFn);
  const host = typeof config?.host === 'string' && config.host ? config.host : GITLAB_DEFAULT_HOST;
  let loginCache = null;

  function glab(args, { input } = {}) {
    // GITLAB_HOST always names the resolved instance — always, because an
    // exported foreign value must not leak into a gitlab.com run — and
    // aims the -R/--repo slugs at it.
    const env = { ...process.env, GITLAB_HOST: host };
    const result = spawnFn('glab', args, {
      input,
      encoding: 'utf-8',
      env,
      stdio: input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['inherit', 'pipe', 'pipe'],
    });
    if (result.status !== 0) {
      const err = new Error(`glab ${args.join(' ')} failed: ${(result.stderr || '').trim()}`);
      // Callers that classify failures (nativeEpicCall) must look at the
      // stderr alone — the argv in the message can contain numbers that
      // merely look like status codes (an epic iid of 404, say).
      err.stderr = (result.stderr || '').trim();
      throw err;
    }
    return result.stdout || '';
  }

  // `glab api` resolves its host from the CWD's git remote, not from
  // GITLAB_HOST, so the resolved host is always passed explicitly.
  function apiArgs(path) {
    return ['api', path, '--hostname', host];
  }

  // Paged walk over a `glab api` list endpoint — 100 at a time until a
  // short page. The list subcommands fetch a single page and cannot
  // express the server-side filters some of these calls need, so `glab
  // api` does both jobs.
  function apiListAll(path, params = []) {
    const found = [];
    for (let page = 1; ; page += 1) {
      const query = [...params, 'per_page=100', `page=${page}`].join('&');
      const batch = JSON.parse(glab(apiArgs(`${path}?${query}`)));
      if (!Array.isArray(batch)) {
        throw new Error(`glab api ${path} returned a non-list: ${JSON.stringify(batch).slice(0, 80)}`);
      }
      found.push(...batch);
      if (batch.length < 100) break;
    }
    return found;
  }

  function currentUser() {
    if (loginCache) return loginCache;
    loginCache = JSON.parse(glab(apiArgs('user'))).username;
    return loginCache;
  }

  function sameRepo(a, b) {
    return a.toLowerCase() === b.toLowerCase();
  }

  function idFor(num, inRepo) {
    return sameRepo(inRepo, repo) ? `gl:${num}` : `gl:${inRepo}#${num}`;
  }

  function normalize(raw, inRepo = repo) {
    return {
      id: idFor(raw.iid, inRepo),
      number: raw.iid,
      title: raw.title,
      body: raw.description || '',
      state: (raw.state || '').toLowerCase() === 'closed' ? 'closed' : 'open',
      assignees: (raw.assignees || []).map((a) => a.username),
      labels: (raw.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
      milestone: raw.milestone?.title ?? null,
      url: raw.web_url,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  // An id names its repo when that is not the tracker's (gh:313): a
  // workspace may track its own work in one repo and take tasks from issues
  // that live beside the code. A qualified id naming the tracker's own repo
  // is the same issue as the bare one.
  function parseIssueId(issueId) {
    const m = String(issueId).match(/^gl:(?:([\w.-]+(?:\/[\w.-]+)+)#)?(\d+)$/);
    if (!m) throw new Error(`Not a GitLab issue ID: ${issueId} — expected gl:N, or gl:group/sub/project#N for an issue outside ${repo}`);
    const own = !m[1] || sameRepo(m[1], repo);
    return { number: parseInt(m[2], 10), repo: own ? repo : m[1] };
  }

  async function listAssignedToMe() {
    const me = currentUser();
    // `glab issue list` defaults to open issues; JSON output is -O here,
    // -F on the single-entity commands.
    const stdout = glab(['issue', 'list', '--repo', repo, '--assignee', me, '-O', 'json', '--per-page', '100']);
    return JSON.parse(stdout).map((raw) => normalize(raw));
  }

  async function listUnassigned() {
    // The API's server-side `assignee_id=None` filter, paged to the end —
    // a client-side filter over one `issue list` page saw only the first
    // hundred open issues.
    return apiListAll(`projects/${encodeURIComponent(repo)}/issues`, ['state=opened', 'assignee_id=None'])
      .map((raw) => normalize(raw));
  }

  async function getIssue(issueId) {
    const target = parseIssueId(issueId);
    const stdout = glab(['issue', 'view', String(target.number), '--repo', target.repo, '-F', 'json']);
    return normalize(JSON.parse(stdout), target.repo);
  }

  async function claim(issueId) {
    const me = currentUser();
    const issue = await getIssue(issueId);
    const others = issue.assignees.filter((a) => a !== me);
    if (others.length > 0) {
      throw new AlreadyAssignedError(issueId, others);
    }
    if (!issue.assignees.includes(me)) {
      // --assignee replaces the assignee list; with no other assignees
      // (checked above) that is exactly "assign me".
      glab(['issue', 'update', String(issue.number), '--repo', parseIssueId(issueId).repo, '--assignee', me]);
      return getIssue(issueId);
    }
    return issue;
  }

  // `glab issue create` prints the new issue's URL: older GitLab/glab says
  // /-/issues/N, newer says /-/work_items/N (issues became work items
  // under the hood) — the number is the same iid either way. If neither
  // shape appears the issue still WAS created (glab exited 0 and the
  // server accepted it), so the error must say so and carry glab's output
  // — otherwise the caller retries and duplicates the issue.
  async function createIssue({ title, body = '', labels = [], milestone = null }) {
    const args = ['issue', 'create', '--repo', repo, '--title', title, '--description', body, '--yes'];
    if (labels.length > 0) args.push('--label', labels.join(','));
    if (milestone) args.push('--milestone', milestone);
    const stdout = glab(args);
    const m = stdout.match(/\/-\/(?:issues|work_items)\/(\d+)/);
    if (!m) {
      throw new Error(
        `glab issue create succeeded, but the new issue's number could not be parsed from its output `
        + `— the issue WAS created; do NOT retry (a retry would create a duplicate). glab output: ${stdout.trim()}`);
    }
    return getIssue(`gl:${m[1]}`);
  }

  async function comment(issueId, body) {
    const target = parseIssueId(issueId);
    // glab has no --body-file: the message travels as an argv element.
    glab(['issue', 'note', String(target.number), '--repo', target.repo, '--message', body]);
  }

  // A closing reference for MR bodies: `#N` closes an issue in the MR's own
  // project, `group/sub/project#N` reaches one living elsewhere — the same
  // shapes github-issues renders, with GitLab's full-path reference for the
  // cross-project case. No `fromRepo` means the MR is in the tracker's
  // project.
  function issueRef(issueId, { fromRepo = repo } = {}) {
    const target = parseIssueId(issueId);
    return !sameRepo(fromRepo, target.repo) ? `${target.repo}#${target.number}` : `#${target.number}`;
  }

  // The canonical URL for an issue — what a cross-forge reference needs
  // (a `group/sub#N` reference cannot resolve on a GitHub PR), minted from
  // the same host/repo every other URL here is built from. `/-/issues/N`
  // stays the link form even though GitLab now serves issues at work_items
  // URLs — those links still resolve — and every method but createIssue
  // takes `gl:N` ids rather than parsing glab's printed URLs, so this is
  // the only other place the URL shape is chosen, deliberately.
  function issueUrl(issueId) {
    const target = parseIssueId(issueId);
    return `https://${host}/${target.repo}/-/issues/${target.number}`;
  }

  async function closeIssue(issueId, { comment: commentBody } = {}) {
    const target = parseIssueId(issueId);
    if (commentBody) {
      glab(['issue', 'note', String(target.number), '--repo', target.repo, '--message', commentBody]);
    }
    glab(['issue', 'close', String(target.number), '--repo', target.repo]);
  }

  async function ensureLabels() {
    // No --force equivalent: labels that exist are left as they are, so
    // this stays idempotent without rewriting a team's chosen colors.
    const stdout = glab(['label', 'list', '--repo', repo, '-F', 'json', '--per-page', '100']);
    const existing = new Set(JSON.parse(stdout).map((l) => l.name));
    for (const { name, color } of STANDARD_LABELS) {
      if (existing.has(name)) continue;
      glab(['label', 'create', '--repo', repo, '--name', name, '--color', `#${color}`]);
    }
  }

  // `glab milestone create` prints human text (it has no JSON output flag),
  // and `milestone list` fetches a single page — so listing goes through
  // the API paged to the end, and a create is verified by re-listing
  // rather than by parsing what glab printed.
  async function ensureMilestone({ title, description = '', dueOn = null } = {}) {
    if (!title) throw new Error('ensureMilestone: title is required');
    const findByTitle = () => apiListAll(`projects/${encodeURIComponent(repo)}/milestones`)
      .find((m) => m.title === title);
    const existing = findByTitle();
    if (existing) return normalizeMilestone(existing);
    const args = ['milestone', 'create', '--repo', repo, '--title', title];
    if (description) args.push('--description', description);
    if (dueOn) args.push('--due-date', dueOn);
    glab(args);
    const created = findByTitle();
    if (!created) {
      throw new Error(`milestone "${title}" was not in the milestone list after glab milestone create`);
    }
    return normalizeMilestone(created);
  }

  // ---- Epics --------------------------------------------------------------
  // Label mode (default) mirrors github-issues: one `epicLabelPrefix + name`
  // label per epic, exactly one epic per issue. Native mode
  // (workspace.tracker.epics: "native") uses GitLab's group epics instead —
  // the group is the project path minus its last segment — and needs
  // Premium/Ultimate: without it the group-epic endpoints answer 403 (404
  // when the group itself is missing or out of reach). Either must surface
  // as a clear pointer back to label mode, never a silent fallback — a
  // native-configured team that quietly got labels would have epics living
  // in two places. (This speaks the epics REST API, deprecated in favor of
  // the work-item epics API as of GitLab 17.0, because glab has no
  // high-level epic commands; the endpoints still serve.)
  const nativeEpics = config?.epics === 'native';
  const epicLabelPrefix = resolveEpicLabelPrefix(config);

  // Epics live at the group level in native mode; a single-segment project
  // path has no group to hang them on.
  function epicGroup() {
    const segments = repo.split('/');
    if (segments.length < 2) {
      throw new Error(`cannot derive a group for native epics from project "${repo}" — epics live at the group level`);
    }
    return segments.slice(0, -1).join('/');
  }

  // Epic iids are unique only within their group, so native epic paths name
  // the epic's group — its numeric id when the entity carries one (the
  // listing and an issue's embedded epic both do), the configured group
  // path otherwise.
  function epicGroupRef(groupId) {
    return groupId != null ? String(groupId) : encodeURIComponent(epicGroup());
  }

  function isEpicLabel(name) {
    return name.startsWith(epicLabelPrefix) && name !== epicLabelPrefix;
  }

  // Runs a native-epic call and translates glab's 403/404 into an
  // actionable error pointing at label mode; any other failure passes
  // through untouched. Only the stderr is classified — the argv baked into
  // the message can contain numbers that merely look like status codes.
  function nativeEpicCall(run) {
    try {
      return run();
    } catch (e) {
      const where = e.stderr ?? e.message;
      if (!/\b40[34]\b|Forbidden|Not Found/i.test(where)) throw e;
      throw new Error(
        `native epics are unavailable for group "${epicGroup()}" on ${host} — typically no `
        + `Premium/Ultimate licence, or the group is missing. Set workspace.tracker.epics to "label" `
        + `(or remove it) to use ${epicLabelPrefix}* labels instead. Underlying error: ${e.message}`,
      );
    }
  }

  const nativeEpicState = (raw) => (raw.state === 'closed' ? 'closed' : 'open');

  async function listEpics({ state = 'open' } = {}) {
    if (nativeEpics) {
      // Descendants and ancestors excluded: an iid collision with another
      // group's epic must never be mistaken for this group's epic. Closed
      // epics drop out of the default listing — a done epic is not a
      // picker choice — but stay reachable via state: "all".
      const epics = nativeEpicCall(() => apiListAll(
        `groups/${encodeURIComponent(epicGroup())}/epics`,
        ['include_descendant_groups=false', 'include_ancestor_groups=false'],
      ));
      return epics
        .map((e) => ({
          name: e.title, id: e.iid, native: true, url: e.web_url,
          state: nativeEpicState(e), groupId: e.group_id,
        }))
        .filter((e) => state === 'all' || e.state === state);
    }
    // Label mode has no epic state; the option exists for signature parity.
    const labels = await apiListAll(`projects/${encodeURIComponent(repo)}/labels`);
    return labels
      .map((l) => l.name)
      .filter(isEpicLabel)
      .map((name) => ({ name: name.slice(epicLabelPrefix.length), native: false }));
  }

  // GitLab treats label names — and epic titles for our purposes —
  // case-insensitively, so epic names match the same way; the existing
  // object's own casing wins, so every later write uses the canonical form.
  async function getEpic(name) {
    const wanted = String(name).toLowerCase();
    return (await listEpics({ state: 'all' }))
      .find((e) => e.name.toLowerCase() === wanted) ?? null;
  }

  async function requireEpic(name) {
    const epic = await getEpic(name);
    if (!epic) {
      throw new Error(`Unknown epic "${name}" — create it with createEpic() first (assignment never mints epics).`);
    }
    return epic;
  }

  async function createEpic({ name, description = '' } = {}) {
    if (!name) throw new Error('createEpic: name is required');
    const existing = await getEpic(name);
    if (existing) return existing;
    if (nativeEpics) {
      const args = ['api', `groups/${encodeURIComponent(epicGroup())}/epics`, '-X', 'POST', '-f', `title=${name}`];
      if (description) args.push('-f', `description=${description}`);
      args.push('--hostname', host);
      const raw = JSON.parse(nativeEpicCall(() => glab(args)));
      return {
        name: raw.title, id: raw.iid, native: true, url: raw.web_url,
        state: nativeEpicState(raw), groupId: raw.group_id,
      };
    }
    const args = ['label', 'create', '--repo', repo, '--name', `${epicLabelPrefix}${name}`, '--color', `#${EPIC_LABEL_COLOR}`];
    if (description) args.push('--description', description);
    glab(args);
    return { name, native: false };
  }

  // Native identity is group + iid together — the same iid under another
  // group is a different epic. Without a group_id on one side, the iid is
  // all there is to compare.
  function sameNativeEpic(rawEpic, epic) {
    if (!rawEpic || rawEpic.iid !== epic.id) return false;
    if (rawEpic.group_id != null && epic.groupId != null) return rawEpic.group_id === epic.groupId;
    return true;
  }

  // Exactly one epic per issue, both modes. Label mode writes one atomic
  // PUT — add_labels/remove_labels change only the named labels, so a
  // concurrent label edit on the same issue is not clobbered the way a
  // read-modify-write of the full set would be; the read happens only for
  // no-op detection and to learn which epic labels to drop. Native mode
  // assigns through the epic-issue endpoints: assigning POSTs the issue's
  // global id (GitLab unassigns its previous epic server-side), and
  // unassigning DELETEs the association id, which only the epic's own
  // issue list carries.
  async function setIssueEpic(issueId, name) {
    const { number: num, repo: issueRepo } = parseIssueId(issueId);
    // Epics are read from the tracker's repo, and another repo's issue
    // cannot carry them.
    if (issueRepo !== repo) throw new Error(`${issueId} is not in ${repo} — an epic covers the tracker's own issues`);
    const epic = name === null || name === undefined ? null : await requireEpic(name);
    const raw = JSON.parse(glab(['issue', 'view', String(num), '--repo', repo, '-F', 'json']));

    if (nativeEpics) {
      if (epic) {
        if (sameNativeEpic(raw.epic, epic)) return; // already there
        nativeEpicCall(() => glab([
          'api', `groups/${epicGroupRef(epic.groupId)}/epics/${epic.id}/issues/${raw.id}`,
          '-X', 'POST', '--hostname', host,
        ]));
        return;
      }
      // The current epic may belong to an ancestor group — its own group,
      // not the tracker's, is where the association lives.
      const current = raw.epic ?? (raw.epic_iid != null ? { iid: raw.epic_iid } : null);
      if (!current) return;
      const groupRef = epicGroupRef(current.group_id);
      nativeEpicCall(() => {
        const members = apiListAll(`groups/${groupRef}/epics/${current.iid}/issues`);
        const association = members.find((i) => i.id === raw.id);
        if (association) {
          glab([
            'api', `groups/${groupRef}/epics/${current.iid}/issues/${association.epic_issue_id}`,
            '-X', 'DELETE', '--hostname', host,
          ]);
        }
      });
      return;
    }

    const current = (raw.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
    const epicLabels = current.filter(isEpicLabel);
    const toAdd = epic === null ? null : `${epicLabelPrefix}${epic.name}`; // canonical casing
    const remove = toAdd === null ? epicLabels : epicLabels.filter((l) => l !== toAdd);
    const add = toAdd !== null && !current.includes(toAdd) ? toAdd : null;
    if (remove.length === 0 && add === null) return;
    const args = ['api', `projects/${encodeURIComponent(repo)}/issues/${num}`, '-X', 'PUT'];
    if (remove.length > 0) args.push('-f', `remove_labels=${remove.join(',')}`);
    if (add !== null) args.push('-f', `add_labels=${add}`);
    args.push('--hostname', host);
    glab(args);
  }

  async function listEpicIssues(name, { state = 'open' } = {}) {
    if (!['open', 'closed', 'all'].includes(state)) {
      throw new Error(`listEpicIssues: state must be "open", "closed" or "all" — got "${state}"`);
    }
    const epic = await requireEpic(name);
    // The API spells it "opened"; closed and all pass through as-is.
    const gitlabState = state === 'open' ? 'opened' : state;
    if (nativeEpics) {
      // The epic-issue list endpoint has no state filter of its own.
      const members = nativeEpicCall(() =>
        apiListAll(`groups/${epicGroupRef(epic.groupId)}/epics/${epic.id}/issues`));
      return members
        .filter((i) => state === 'all' || i.state === gitlabState)
        .map((raw) => normalize(raw));
    }
    return apiListAll(
      `projects/${encodeURIComponent(repo)}/issues`,
      [`labels=${encodeURIComponent(`${epicLabelPrefix}${epic.name}`)}`, `state=${gitlabState}`],
    ).map((raw) => normalize(raw));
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
    issueUrl,
    ensureLabels,
    ensureMilestone,
    listEpics,
    getEpic,
    createEpic,
    setIssueEpic,
    listEpicIssues,
    get identity() { return `gitlab-issues:${repo}`; },
  };
}

function normalizeMilestone(raw) {
  return {
    number: raw.id,
    title: raw.title,
    description: raw.description || '',
    state: raw.state === 'closed' ? 'closed' : 'open', // GitLab says "active"
    dueOn: raw.due_date || null,
    url: raw.web_url,
  };
}

// Like github-issues.mjs's resolveRepo, kept local so the adapter stands
// alone: gitlab.com plus the configured self-managed host, scp-style and
// scheme URLs (an explicit non-default port stays in the host, so `host`
// can carry it — gitlab.example.com:8443), nested groups at any depth,
// optional .git suffix.
const DEFAULT_PORTS = { https: 443, http: 80, ssh: 22, git: 9418 };
const SCHEME_URL_RE = /^(?<scheme>https?|ssh|git):\/\/(?:[^@/]+@)?(?<host>[^:/]+)(?::(?<port>\d+))?\/(?<path>.+)$/;

function resolveRepo(config, spawnFn) {
  if (config?.repo && config.repo !== 'auto') return config.repo;
  const result = spawnFn('git', ['remote', 'get-url', 'origin'], { encoding: 'utf-8' });
  if (result.status !== 0) {
    throw new Error(`git remote get-url failed: ${(result.stderr || '').trim()}`);
  }
  const hosts = [GITLAB_DEFAULT_HOST, ...(config?.host ? [String(config.host).toLowerCase()] : [])];
  const s = result.stdout.trim().replace(/\/+$/, '');
  let host = null;
  let path = null;
  const scp = s.match(/^[^@/]+@([^:/]+):(.+)$/); // scp-style: git@host:path
  if (scp) {
    host = scp[1].toLowerCase();
    path = scp[2];
  } else {
    const m = s.match(SCHEME_URL_RE);
    if (m) {
      const { scheme, host: h, port } = m.groups;
      // A non-default port stays part of the host so it can match a
      // configured host that carries one; a default port drops, so
      // github.com:443-style URLs still resolve.
      host = (port && Number(port) !== DEFAULT_PORTS[scheme] ? `${h}:${port}` : h).toLowerCase();
      path = m.groups.path;
    }
  }
  if (host && path && hosts.includes(host)) {
    const segments = path.replace(/\.git$/, '').split('/').filter(Boolean);
    if (segments.length >= 2) return segments.join('/');
  }
  // An SSH host alias (git@gl-work:group/project) — resolve it the way
  // task-pr does, through ~/.ssh/config (gh:280).
  const parsed = parseForgeRemote(result.stdout.trim(), {
    hosts: config?.host ? [config.host] : [],
    resolveHost: (h) => sshHostname(h, { spawnFn }),
  });
  if (parsed?.forge === 'gitlab') return parsed.slug;
  throw new Error(`Cannot parse GitLab remote: ${result.stdout.trim()}`);
}
