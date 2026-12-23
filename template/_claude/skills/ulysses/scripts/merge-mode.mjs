// Merge-mode resolution for the task lifecycle (gh:173), shared by
// task-worktree.mjs (which branch a new task worktree starts from) and
// task-pr.mjs (push-and-PR versus merge-in-the-source-clone). It lives in
// its own module because those two import each other's helpers: housing
// the rule here keeps its definition singular without a circular import.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

// The workspace repo (the launcher) is addressed as "." — the one repo
// name that is not a directory under repos/.
const WORKSPACE_REPO = '.';

// "." is the workspace repo itself — the git repo at the root. Every other
// name is a directory under repos/.
function repoDirFor(rootDir, repo) {
  return repo === WORKSPACE_REPO ? rootDir : join(rootDir, 'repos', repo);
}

function readWorkspace(rootDir) {
  try {
    return JSON.parse(readFileSync(join(rootDir, 'workspace.json'), 'utf-8'));
  } catch {
    throw new Error(`cannot read ${join(rootDir, 'workspace.json')} — is --root the launcher?`);
  }
}

// Same remote shapes the forge adapters resolve a repo from: scp-style SSH
// (`git@github.com:owner/name.git`, `git@gitlab.com:group/sub/name.git`),
// scheme URLs (`ssh://git@host/...`, `https://host/...`, optional port), with
// or without a trailing `.git`. A URL that does not match is not
// forge-hosted, and the forge path supports forge-hosted repos only — a
// local/bare remote has no PR concept to aim at.
//
// GitLab repos may sit in nested groups (`group/sub/project` at any depth),
// so the parser returns the full `slug` plus `host` and `forge` type; GitHub
// remains exactly two segments (owner/name). `hosts` names additional
// self-managed GitLab hosts (workspace.forge.host) — gitlab.com is always
// recognised, and a URL on any other host parses as nothing.
//
// An SSH remote may name a host alias from ~/.ssh/config rather than the
// forge itself — `git@github-work:owner/repo.git`, the usual way to keep
// several accounts on one machine (gh:280). When an SSH remote's host is not
// a known forge host, `resolveHost` (by default `ssh -G`) supplies the real
// HostName, and that decides the forge; git keeps pushing to the alias, so
// the alias's key is still the one used. https remotes have no aliases and
// are never resolved, and a host ssh cannot resolve stays unrecognised.
function parseForgeRemote(url, { hosts = [], resolveHost = sshHostname } = {}) {
  const parsed = parseRemoteUrl(url);
  if (!parsed) return null;
  const { path: segments, ssh } = parsed;
  if (segments.length < 2) return null;
  const known = (h) => h === 'github.com' || gitlabHostSet(hosts).has(h);
  let { host } = parsed;
  if (ssh && !known(host) && SSH_ALIAS_RE.test(host)) {
    const real = resolveHost(host);
    if (real) host = String(real).toLowerCase();
  }
  return forgeFor(host, segments, hosts);
}

function gitlabHostSet(hosts) {
  return new Set(['gitlab.com', ...hosts.map((h) => String(h).toLowerCase())]);
}

function forgeFor(host, segments, hosts) {
  if (host === 'github.com') {
    if (segments.length !== 2) return null;
    return { owner: segments[0], name: segments[1], slug: segments.join('/'), host, forge: 'github' };
  }
  if (gitlabHostSet(hosts).has(host)) {
    return {
      owner: segments.slice(0, -1).join('/'),
      name: segments[segments.length - 1],
      slug: segments.join('/'),
      host,
      forge: 'gitlab',
    };
  }
  return null;
}

// Split any remote URL into host + path segments, or null when it is not a
// forge-shaped remote at all (local path, file:// URL, …).
const DEFAULT_PORTS = { https: 443, http: 80, ssh: 22, git: 9418 };
const SCHEME_URL_RE = /^(?<scheme>https?|ssh|git):\/\/(?:[^@/]+@)?(?<host>[^:/]+)(?::(?<port>\d+))?\/(?<path>.+)$/;

function parseRemoteUrl(url) {
  const s = String(url).trim().replace(/\/+$/, '');
  // scp-style: user@host:path — the colon separator, no scheme.
  const scp = s.match(/^[^@/]+@([^:/]+):(.+)$/);
  if (scp) return { host: scp[1].toLowerCase(), path: splitRemotePath(scp[2]), ssh: true };
  // scheme://[user@]host[:port]/path — an explicit non-default port stays
  // part of the host so a configured self-managed host can carry it
  // (gitlab.example.com:8443); a default port drops, so github.com:443
  // still reads as github.com.
  const m = s.match(SCHEME_URL_RE);
  if (m) {
    const { scheme, host, port, path } = m.groups;
    const hostWithPort = port && Number(port) !== DEFAULT_PORTS[scheme] ? `${host}:${port}` : host;
    return { host: hostWithPort.toLowerCase(), path: splitRemotePath(path), ssh: scheme === 'ssh' };
  }
  return null;
}

function splitRemotePath(p) {
  return p.replace(/\.git$/, '').split('/').filter(Boolean);
}

// What may be handed to ssh as a host to resolve: a plain host name, so a
// remote whose host starts with `-` can never reach ssh as an option.
const SSH_ALIAS_RE = /^[a-z0-9][a-z0-9._-]*$/i;

// The HostName ~/.ssh/config gives an SSH host alias, from `ssh -G <host>`,
// which prints the resolved configuration without connecting. ssh echoes an
// unconfigured host back unchanged. Null when ssh is missing, fails or times
// out: the remote then stays unrecognised, as it always was. OpenSSH ships
// `ssh -G` on macOS, Linux and Windows 10 and later. Results from the real
// ssh are cached for the life of the process — a task run parses the same
// origin several times — while an injected spawnFn (tests) is never cached.
const sshHostCache = new Map();

function sshHostname(host, { spawnFn = spawnSync } = {}) {
  if (!SSH_ALIAS_RE.test(host)) return null;
  const cacheable = spawnFn === spawnSync;
  if (cacheable && sshHostCache.has(host)) return sshHostCache.get(host);
  const res = spawnFn('ssh', ['-G', host], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  let real = null;
  if (!res.error && res.status === 0) {
    const line = String(res.stdout || '').split(/\r?\n/).find((l) => /^hostname\s/i.test(l));
    real = line ? line.replace(/^hostname\s+/i, '').trim().toLowerCase() || null : null;
  }
  if (cacheable) sshHostCache.set(host, real);
  return real;
}

// Self-managed GitLab hosts configured for this workspace — the value of
// workspace.forge.host, when set, is a GitLab host however the forge `type`
// reads (a mixed workspace may leave type unset entirely).
function forgeHosts(ws) {
  return [ws?.workspace?.forge?.host].filter(Boolean);
}

// The per-repo forge config: the workspace block (host, any shared
// settings) with the repo's own identity layered on. The origin's host and
// slug win over any workspace-level `type` — a workspace may mix GitHub
// and GitLab repos, and each repo's origin names where its PRs live, so
// one global type cannot speak for both. `parsed` is parseForgeRemote's
// result; a null (unparseable origin) yields the workspace block as-is.
function perRepoForge(ws, parsed) {
  if (!parsed) return { ...(ws?.workspace?.forge ?? {}) };
  return { ...(ws?.workspace?.forge ?? {}), type: parsed.forge, host: parsed.host, repo: parsed.slug };
}

// Everything a caller outside task-pr needs to build one repo's forge:
// read the repo's origin, parse it, and hand back a config createForge can
// take. The adapter type comes from the repo's own host, so a GitLab repo
// gets the gitlab adapter even when workspace.forge names no type (or a
// different one) — this is the helper the /release skill uses, so its
// forge always matches the repo being released.
function forgeConfigForRepo(rootDir, repo, ws, deps = {}) {
  const gitFn = deps.gitFn ?? spawnSync;
  const res = gitFn('git', ['-C', repoDirFor(rootDir, repo), 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  const origin = res.error || res.status !== 0 ? null : String(res.stdout || '').trim();
  const parsed = origin ? parseForgeRemote(origin, { hosts: forgeHosts(ws) }) : null;
  return perRepoForge(ws, parsed);
}

/**
 * Resolve how a task repo merges: "local" — nothing pushed, merged in the
 * repo's own source clone — when workspace.json asks for it
 * (repos.{repo}.merge, or workspace.merge for the workspace repo; the
 * right call for a clone whose origin is a third-party upstream nobody
 * here may push to) or when the repo has no origin remote at all;
 * "forge" — pushed and PR'd — when its origin parses as a forge-hosted
 * repo (github.com, gitlab.com, or the configured self-managed host). An
 * origin that is neither (say a local bare mirror with no override)
 * resolves to null: the caller stops with the override spelled out rather
 * than pushing somewhere that cannot host a PR.
 */
function mergeModeFor(root, repo, deps = {}) {
  const gitFn = deps.gitFn ?? spawnSync;
  const rootDir = resolve(root);
  const ws = readWorkspace(rootDir);
  const override = repo === WORKSPACE_REPO ? ws?.workspace?.merge : ws?.repos?.[repo]?.merge;
  if (override === 'local') return 'local';
  const res = gitFn('git', ['-C', repoDirFor(rootDir, repo), 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  if (res.error || res.status !== 0) return 'local'; // no origin — nowhere to push
  return parseForgeRemote(String(res.stdout || '').trim(), { hosts: forgeHosts(ws) }) ? 'forge' : null;
}

// The branch a base names. A task's base is written as a branch, but the
// same branch is often at hand as its remote-tracking ref
// (origin/integration/wave-3, what a worktree starts from), and a PR's base
// or a local merge target can only be the branch.
function baseBranchName(ref) {
  return String(ref).replace(/^refs\/heads\//, '').replace(/^(?:refs\/remotes\/)?origin\//, '');
}

// Does {base} match a pattern key of a per-base setting? `*` stands for any
// run of characters, slashes included; everything else is literal.
function matchesBase(pattern, base) {
  const source = pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`).test(base);
}

// A per-repo setting that may depend on the branch the task merges into
// (gh:313): repos.{repo}.{key}, or workspace.{key} for the workspace repo,
// addressed exactly the way `merge` is (mergeModeFor above). It is either
// one value for every base or a map from base pattern to value, where the
// first matching key in written order wins and no match means the default.
// An unrecognized value throws, wherever in the map it sits: a typo silently
// read as the default would change who merges, or how, without anyone
// noticing.
function settingForBase(root, repo, key, base, { values, fallback }) {
  const ws = readWorkspace(resolve(root));
  const setting = repo === WORKSPACE_REPO ? `workspace.${key}` : `repos.${repo}.${key}`;
  const value = repo === WORKSPACE_REPO ? ws?.workspace?.[key] : ws?.repos?.[repo]?.[key];
  if (value === undefined || value === null) return fallback;
  const expected = values.map((v) => `"${v}"`).join(', ');
  const check = (v, name) => {
    if (!values.includes(v)) throw new Error(`unknown ${name} ${JSON.stringify(v)} — expected one of ${expected}`);
    return v;
  };
  if (typeof value !== 'object' || Array.isArray(value)) return check(value, setting);
  const entries = Object.entries(value);
  for (const [pattern, v] of entries) check(v, `${setting}["${pattern}"]`);
  const hit = entries.find(([pattern]) => matchesBase(pattern, base ?? ''));
  return hit ? hit[1] : fallback;
}

/**
 * Resolve who approves a task repo's merge into {base} (gh:202, gh:313):
 * "ask" — the default — /complete-work presents the summary and asks once
 * before merging; "operator" — the skill stops after the PRs are created and
 * their checks read, merging only when the operator says so in a later turn
 * (or never: a merge done in the forge UI is detected by --merge's re-run);
 * "auto" — the operator approved these merges in advance, so nothing is
 * asked once the checks allow it. "auto" is meant for an integration branch,
 * as { "integration/*": "auto" }, whose own PR into the default branch keeps
 * whatever policy that base has.
 */
function mergeApprovalFor(root, repo, base = null) {
  return settingForBase(root, repo, 'mergeApproval', base, { values: ['ask', 'operator', 'auto'], fallback: 'ask' });
}

/**
 * Resolve how a task repo's PR merges into {base} (gh:313): "squash" — the
 * default — "merge" for a merge commit, or "rebase". Local-mode repos do not
 * read it: they fast-forward.
 */
function mergeMethodFor(root, repo, base = null) {
  return settingForBase(root, repo, 'mergeMethod', base, { values: ['squash', 'merge', 'rebase'], fallback: 'squash' });
}

export { WORKSPACE_REPO, repoDirFor, readWorkspace, parseForgeRemote, sshHostname, forgeHosts, perRepoForge, forgeConfigForRepo, mergeModeFor, mergeApprovalFor, mergeMethodFor, baseBranchName };
