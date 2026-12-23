// The pure half of the GitLab link previews the hooks module draws
// (register.tsx): whether the workspace uses GitLab, which merge request and
// ticket links a reply holds, the one query that asks about them, what the
// answer says, and the reply's text with the previews in it. Nothing here
// runs glab or draws.

const GITLAB_DEFAULT_HOST = 'gitlab.com';

/** The most links one query asks about: GitLab refuses a query scoring over 250, and five of each kind score 228. */
export const LINKS_PER_QUERY = 5;
/** The most links of one reply that get a preview; the rest stay as written. */
const LINKS_PER_REPLY = 20;
const TITLE_LENGTH = 50;

const nonEmpty = (value) => typeof value === 'string' && value !== '';

/** The host a git remote names, in its https://, ssh:// or git@host:path spelling; '' when it names none. */
function remoteHost(remote) {
  const m = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^:/]+)|^[^@/\s]+@([^:/]+):/.exec(String(remote ?? ''));
  return (m?.[1] ?? m?.[2] ?? '').toLowerCase();
}

/**
 * Whether a parsed workspace.json uses GitLab: as its tracker, as its forge,
 * or, when the forge names no type and each repo's own remote decides, for one
 * of its repos.
 */
export function usesGitlab(config) {
  const { tracker, forge } = config?.workspace ?? {};
  if (tracker?.type === 'gitlab-issues' || forge?.type === 'gitlab') return true;
  if (forge === false || nonEmpty(forge?.type)) return false;
  const hosts = [GITLAB_DEFAULT_HOST, ...(nonEmpty(forge?.host) ? [forge.host.toLowerCase()] : [])];
  return Object.values(config?.repos ?? {}).some((repo) => hosts.includes(remoteHost(repo?.remote)));
}

// `/-/` is GitLab's own path marker, so the address alone says it is GitLab,
// on gitlab.com or a self-managed host. New tickets say work_items for issues.
const LINK = /https:\/\/([A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?)\/([A-Za-z0-9._/-]+?)\/-\/(merge_requests|issues|work_items)\/(\d{1,9})(?!\w)/g;
// Fenced blocks and inline code, which are left exactly as written.
const CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/;

function linksIn(text) {
  return [...text.matchAll(LINK)].map(([url, host, project, what, number]) => {
    const kind = what === 'merge_requests' ? 'mr' : 'ticket';
    const label = `${project}${kind === 'mr' ? '!' : '#'}${number}`;
    return { key: `${host.toLowerCase()}/${label}`, url, host: host.toLowerCase(), project, kind, number, label };
  });
}

/** The merge requests and tickets a reply links to outside code, each once, in order. */
export function findLinks(text) {
  const byKey = new Map();
  text.split(CODE).forEach((part, i) => {
    if (i % 2 === 0) for (const link of linksIn(part)) if (!byKey.has(link.key)) byKey.set(link.key, link);
  });
  return [...byKey.values()].slice(0, LINKS_PER_REPLY);
}

const MR_FIELDS =
  'title state draft createdAt author{username} diffStatsSummary{additions deletions fileCount} headPipeline{status} approved resolvableDiscussionsCount resolvedDiscussionsCount';
const APPROVAL_FIELDS = 'approvalsRequired approvalsLeft';
const TICKET_FIELDS = 'title state createdAt author{username} assignees(first:3){nodes{username}} labels(first:4){nodes{title}}';

/**
 * One read-only GraphQL query for all of `links`, which share a host. GitLab
 * Community Edition has no approval counts and refuses a query that names
 * them, so `approvals: false` leaves them out.
 */
export function previewQuery(links, { approvals = true } = {}) {
  const mr = approvals ? `${MR_FIELDS} ${APPROVAL_FIELDS}` : MR_FIELDS;
  const parts = links.map(({ project, kind, number }, i) => {
    const item = kind === 'mr' ? `mergeRequest(iid:"${number}"){${mr}}` : `issue(iid:"${number}"){${TICKET_FIELDS}}`;
    return `r${i}:project(fullPath:${JSON.stringify(project)}){${item}}`;
  });
  return `query{${parts.join(' ')}}`;
}

/** Whether a failed query failed because the host has no approval counts. */
export function lacksApprovals(output) {
  return /'approvals(?:Required|Left)' doesn't exist/.test(output);
}

// Titles, names and labels are other people's text, drawn on a terminal too:
// control characters and the ones that reorder text become spaces.
const clean = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
const names = (list, field) => (list?.nodes ?? []).map((node) => clean(node?.[field])).filter(Boolean);

function mrDetails(node) {
  const { additions, deletions, fileCount } = node.diffStatsSummary ?? {};
  const required = node.approvalsRequired ?? 0;
  const unresolved = (node.resolvableDiscussionsCount ?? 0) - (node.resolvedDiscussionsCount ?? 0);
  return {
    changes: fileCount === undefined ? null : `+${additions} −${deletions} · ${fileCount} ${fileCount === 1 ? 'file' : 'files'}`,
    status: [
      node.headPipeline?.status ? `pipeline ${clean(node.headPipeline.status).toLowerCase().replace(/_/g, ' ')}` : '',
      required > 0 ? `${required - (node.approvalsLeft ?? 0)}/${required} approvals` : node.approved ? 'approved' : '',
      unresolved > 0 ? `${unresolved} unresolved` : '',
    ].filter(Boolean),
    people: null,
  };
}

function ticketDetails(node) {
  const assignees = names(node.assignees, 'username').map((name) => `@${name}`).join(' ');
  return { changes: null, status: [], people: [assignees, names(node.labels, 'title').join(', ')].filter(Boolean).join(' · ') || null };
}

/**
 * What glab printed for previewQuery(links): a preview for each link, or null
 * for one GitLab does not know, or does not show this person.
 */
export function readPreviews(links, stdout) {
  let data = null;
  try {
    data = JSON.parse(stdout)?.data;
  } catch {
    // not an answer: no link has a preview
  }
  return links.map(({ kind }, i) => {
    const node = data?.[`r${i}`]?.[kind === 'mr' ? 'mergeRequest' : 'issue'];
    if (!node?.title) return null;
    const state = node.state === 'merged' || node.state === 'closed' ? node.state : node.draft ? 'draft' : 'open';
    return {
      title: clean(node.title),
      state,
      author: clean(node.author?.username),
      createdAt: Date.parse(node.createdAt),
      ...(kind === 'mr' ? mrDetails(node) : ticketDetails(node)),
    };
  });
}

/** How long ago `then` was, as the card shows it; '' when it is not known. */
export function age(then, now) {
  if (!Number.isFinite(then)) return '';
  const minutes = Math.max(0, Math.round((now - then) / 60000));
  if (minutes < 60) return `${minutes}m ago`;
  return minutes < 48 * 60 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
}

// The surface colors a message's text itself, and a rewrite cannot, so the
// mark carries the state's color.
const MARK = { open: '🟢', draft: '⚪', merged: '🔵', closed: '🔴' };

const escapeMarkdown = (text) => text.replace(/[\\[\]`*_~<>|]/g, (c) => `\\${c}`);
const shorten = (text) => {
  const chars = [...text];
  return chars.length > TITLE_LENGTH ? `${chars.slice(0, TITLE_LENGTH - 1).join('').trimEnd()}…` : text;
};

// A markdown link, with or without a quoted title, or a bare address. An
// address that belongs to something else is passed over: an image, a link
// whose words the first form cannot read, a reference definition, an HTML
// attribute.
const MARKDOWN_LINK = /(?<!!)\[([^\]\n]+)\]\(<?(https:\/\/[^\s)>]+)>?(?:\s+"[^"\n]*")?\)|(?<!\]\(<?|\]:\s*|["'=])<?(https:\/\/[^\s)>\]]+)>?/g;
// Words that only name the item: `!12`, `api#7`, `group/api!12`, `MR !12`.
const ONLY_A_REFERENCE = /^(?:(?:mr|merge request|issue|ticket)\s+)?[\w./-]*[!#]\d+$/i;

/**
 * The reply as it is drawn: a mark for the state before each link `previewOf`
 * knows, and the title after one that is a bare address or only names the
 * item. A link with words of its own keeps them. Code, and every other link,
 * stays as written.
 */
export function previewText(text, previewOf) {
  return text
    .split(CODE)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(MARKDOWN_LINK, (written, words, href, bare) => {
      // A bare address in a sentence brings the punctuation after it along.
      const tail = bare ? (/[.,;:!?'"*_]+$/.exec(bare)?.[0] ?? '') : '';
      const url = href ?? bare.slice(0, bare.length - tail.length);
      const link = linksIn(url)[0];
      const preview = link && previewOf(link.key);
      if (!preview) return written;
      const isBare = words === undefined || words === url;
      if (!isBare && !ONLY_A_REFERENCE.test(words)) return `${MARK[preview.state]} ${written}`;
      return `${MARK[preview.state]} [${isBare ? escapeMarkdown(link.label) : words} · ${escapeMarkdown(shorten(preview.title))}](${url})${tail}`;
    })))
    .join('');
}
