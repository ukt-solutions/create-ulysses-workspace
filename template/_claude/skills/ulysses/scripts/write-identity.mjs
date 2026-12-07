// Forge and tracker calls under a configured identity (gh:254, gh:281, gh:278).
//
// Every forge and tracker call runs `gh` or `glab` as whoever is logged in.
// On a repo whose default branch requires an approving review, that defeats
// the review: nobody may approve a PR they authored, and history credits a
// person with changes an AI wrote. Two settings on workspace.forge and
// workspace.tracker name another identity to run as, and how much of the
// adapter runs under it.
//
// `writeIdentity` names a command that prints a token for the identity — a
// GitHub App installation token, a bot account's token — and the adapter
// operations to run under it, either a list:
//
//   "writeIdentity": {
//     "tokenCommand": ["node", "tools/mint-token.mjs"],
//     "operations": ["prCreate"]
//   }
//
// or "all", every operation of the adapter that reaches the CLI, reads
// included. "all" is for a workspace whose repos only the other account can
// read: there the reads that come before a write — finding a PR, reading its
// checks, getting an issue — would fail as the person, and the identity is
// simply who the workspace runs as.
//
// `account` is the shorthand for the common case, several GitHub accounts
// logged in to one gh. gh keeps one of them active and any session may
// switch it, so a workspace whose repos belong to another of them fails
// with a 403 or a 404 whenever that one is active. An `account` names the
// one the workspace runs as, a GitHub login, and stands for:
//
//   "writeIdentity": {
//     "tokenCommand": ["gh", "auth", "token", "--user", "<account>"],
//     "operations": "all"
//   }
//
// gh prints that account's stored token and leaves the active account alone.
// The two settings answer one question, so a block gives one of them, and
// `account` is GitHub-only: `gh auth token` has no account to speak for on
// GitLab. identityFor reads whichever a block gives.
//
// tokenCommand is an argv array, run without a shell (the same on Windows
// and macOS), from the workspace root. Its stdout, trimmed, is the token,
// and it reaches the child only through its environment: GH_TOKEN and
// GH_ENTERPRISE_TOKEN for gh, GITLAB_TOKEN for glab. It never reaches argv,
// a log or a file.
//
// A list mints a fresh token for every call it covers, so a short-lived one
// never expires partway through a task. "all" mints one token per adapter,
// on its first call, and the adapter built around it serves every later
// call on it.
//
// It fails closed. A command that cannot start, exits non-zero or prints
// nothing stops the call with an IdentityError carrying the command's
// stderr, and never falls back to the logged-in account: a silent fallback
// would switch the review control off without anyone noticing. An account gh
// is not logged in as fails the same way, with gh's own message. Every such
// error begins with the setting the identity was read from — an identity
// carries its label — so it says which of them is at fault. For the command
// an account stands for, which needs nothing of the machine but gh, it goes
// on to say what gh has to be instead of how a token command is run.
//
// A list defaults to the writes that author content: prCreate for a forge,
// createIssue, comment and closeIssue for a tracker. prMerge stays with the
// person unless it is listed, because merging is their decision. A list may
// never hold claim: it assigns the issue to whoever the CLI is logged in
// as, which under a listed identity would be that identity, not the person.
// Under "all" claim runs as the identity like everything else, and "@me"
// correctly means it.
//
// tokenCommand is an execution surface, at the trust level of a settings.json
// hook: whoever can change workspace.json can make it run. Secrets the
// command needs belong in its environment or a file, not in its arguments —
// errors name the command, never its arguments.

import { spawnSync as nodeSpawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isGitHubLogin } from '../lib/team-roster.mjs';

// How long a token command may run before it counts as failed: long enough
// for a network round trip to mint a token, short enough that a hung helper
// doesn't stall /complete-work.
export const TOKEN_TIMEOUT_MS = 30_000;

export const FORGE_WRITE_OPERATIONS = ['prCreate', 'prMerge', 'releaseCreate'];
export const TRACKER_WRITE_OPERATIONS = [
  'createIssue', 'comment', 'closeIssue', 'ensureLabels', 'ensureMilestone', 'createEpic', 'setIssueEpic',
];
const DEFAULT_OPERATIONS = {
  forge: ['prCreate'],
  tracker: ['createIssue', 'comment', 'closeIssue'],
};
const KNOWN_OPERATIONS = { forge: FORGE_WRITE_OPERATIONS, tracker: TRACKER_WRITE_OPERATIONS };

// The environment variables each CLI reads its token from. gh reads
// GH_ENTERPRISE_TOKEN instead of GH_TOKEN for a GitHub Enterprise host, so
// both carry it.
export const TOKEN_VARS = {
  gh: ['GH_TOKEN', 'GH_ENTERPRISE_TOKEN'],
  glab: ['GITLAB_TOKEN'],
};

export class IdentityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IdentityError';
    this.code = 'IDENTITY_FAILED';
  }
}

/**
 * Validate a writeIdentity block. kind is 'forge' or 'tracker'. Returns
 * null when the block is absent, else { tokenCommand, operations, label },
 * where operations is a list of operation names or the string 'all' and
 * label names the setting the identity was read from, which every error
 * about minting its token begins with; throws an IdentityError naming the
 * problem for anything malformed, so a typo in an operation name never
 * silently leaves a write under the person.
 */
export function parseWriteIdentity(block, kind) {
  if (block === undefined || block === null) return null;
  const where = `workspace.${kind}.writeIdentity`;
  const label = where;
  if (typeof block !== 'object' || Array.isArray(block)) {
    throw new IdentityError(`${where} must be an object with tokenCommand and operations`);
  }
  const { tokenCommand, operations } = block;
  if (!Array.isArray(tokenCommand) || tokenCommand.length === 0
    || !tokenCommand.every((a) => typeof a === 'string' && a.length > 0)) {
    throw new IdentityError(`${where}.tokenCommand must be a non-empty array of strings, the command and its arguments (no shell)`);
  }
  if (operations === 'all') return { tokenCommand: [...tokenCommand], operations: 'all', label };
  const known = KNOWN_OPERATIONS[kind];
  let ops = DEFAULT_OPERATIONS[kind];
  if (operations !== undefined) {
    if (!Array.isArray(operations) || operations.length === 0 || !operations.every((o) => typeof o === 'string')) {
      throw new IdentityError(`${where}.operations must be a non-empty array of operation names, or "all"`);
    }
    if (operations.includes('claim')) {
      throw new IdentityError(`${where}.operations cannot include claim: it assigns the issue to "@me", which must stay the person`);
    }
    const unknown = operations.filter((o) => !known.includes(o));
    if (unknown.length > 0) {
      throw new IdentityError(`${where}.operations has unknown operation(s) ${unknown.join(', ')}; known: ${known.join(', ')}`);
    }
    ops = operations;
  }
  return { tokenCommand: [...tokenCommand], operations: [...new Set(ops)], label };
}

// The token command an `account` stands for: gh prints that account's
// stored token, and the active account stays what it was.
const accountTokenCommand = (account) => ['gh', 'auth', 'token', '--user', account];

// The account a token command asks gh for, when the command is the one an
// `account` stands for, and null for every other command. Such a command
// needs nothing of the machine but gh itself, so when gh will not run its
// errors say what gh has to be rather than how a token command is run.
function accountAskedBy(tokenCommand) {
  const [cmd, group, verb, flag, account] = tokenCommand;
  return cmd === 'gh' && group === 'auth' && verb === 'token' && flag === '--user'
    && tokenCommand.length === 5 && isGitHubLogin(account) ? account : null;
}

// The `type` that makes a block GitLab's, by kind: there `account` cannot
// apply, since gh has no account to speak for on GitLab.
const GITLAB_TYPE = { forge: 'gitlab', tracker: 'gitlab-issues' };

/**
 * The identity a forge or tracker block runs under: null when it gives
 * neither setting, else what parseWriteIdentity returns — { tokenCommand,
 * operations, label } — for the setting that applies. kind is 'forge' or
 * 'tracker', and config is workspace.forge or workspace.tracker, carrying
 * the adapter's `type` where one is in effect.
 *
 * `account` stands for a writeIdentity of "all" whose token command is
 * `gh auth token --user <account>`. It is checked before anything runs, and
 * every refusal is an IdentityError naming the field, so a typo never leaves
 * a call under the logged-in account:
 *   - it must be a GitHub login;
 *   - it is GitHub-only: on a GitLab block it is refused, and writeIdentity
 *     with a tokenCommand is the way there;
 *   - it cannot be given beside a writeIdentity — two answers to one
 *     question. Which one was meant is not guessed.
 * A null account, like a null writeIdentity, is no setting at all.
 */
export function identityFor(config, kind) {
  const account = config?.account;
  if (account === undefined || account === null) return parseWriteIdentity(config?.writeIdentity, kind);
  const where = `workspace.${kind}.account`;
  if (!isGitHubLogin(account)) {
    throw new IdentityError(`${where} must be a GitHub login: it starts with a letter or a digit and goes on with letters, digits, underscores and single hyphens, and does not end in a hyphen, as in "octo-cat" or "alice_acme"`);
  }
  if (config?.type === GITLAB_TYPE[kind]) {
    throw new IdentityError(`${where} is GitHub-only, and this block is GitLab's — remove it here; writeIdentity with a tokenCommand is the way to run as another identity on GitLab`);
  }
  if (config?.writeIdentity !== undefined && config?.writeIdentity !== null) {
    throw new IdentityError(`${where} and workspace.${kind}.writeIdentity are two answers to one question, which identity to run as — give one of them`);
  }
  return { tokenCommand: accountTokenCommand(account), operations: 'all', label: where };
}

// The directory a token command runs from when the caller names none: the
// nearest folder at or above the current directory that holds
// workspace.json — the workspace root, where workspace.json's relative
// paths are written from — or the current directory when there is none.
export function workspaceRootFrom(start = process.cwd()) {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, 'workspace.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(start);
    dir = parent;
  }
}

/**
 * Run tokenCommand and return the token. Throws IdentityError when the
 * command cannot start, times out, exits non-zero, prints nothing, or prints
 * more than one line (a helper's warning above the token would otherwise
 * reach gh as part of it). Errors name the command but never its arguments,
 * its stdout or the token; stderr is included, trimmed, because that is
 * where a helper says what is wrong.
 *
 * label, when given, is the setting the command was read from — an
 * identity's — and every error begins with it, so that it says which
 * setting is at fault. For the command an `account` stands for, the errors
 * about gh not running — it fails to start, or exits non-zero — go on to say
 * what gh has to be: installed, 2.40 or later, logged in to the account.
 * The account command's "could not start" leaves out the note on Windows
 * shims that every other command's carries: a tool installed by npm may be
 * a shim, and gh is not.
 */
export function mintToken(tokenCommand, { spawnFn = nodeSpawnSync, cwd = workspaceRootFrom(), label = null } = {}) {
  const [cmd, ...args] = tokenCommand;
  const res = spawnFn(cmd, args, {
    cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: TOKEN_TIMEOUT_MS, windowsHide: true,
  });
  const at = label ? `${label}: ` : '';
  const shown = `'${cmd}'`;
  const account = accountAskedBy(tokenCommand);
  const needsGh = account ? ` — the gh CLI must be installed, be version 2.40 or later, and be logged in to ${account}` : '';
  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') {
      throw new IdentityError(`${at}token command ${shown} did not finish within ${TOKEN_TIMEOUT_MS / 1000}s`);
    }
    const howRun = account ? needsGh
      : ' (it runs without a shell, so a .cmd or .bat shim on Windows needs its interpreter, e.g. ["node", "script.mjs"])';
    throw new IdentityError(`${at}token command ${shown} could not start: ${res.error.message}${howRun}`);
  }
  if (res.status !== 0) {
    const stderr = String(res.stderr ?? '').trim().slice(-500);
    throw new IdentityError(`${at}token command ${shown} failed with exit ${res.status}${stderr ? `: ${stderr}` : ''}${needsGh}`);
  }
  const token = String(res.stdout ?? '').trim();
  if (!token) {
    throw new IdentityError(`${at}token command ${shown} printed no token`);
  }
  if (/[\r\n]/.test(token)) {
    throw new IdentityError(`${at}token command ${shown} printed more than one line; it must print only the token`);
  }
  return token;
}

/**
 * Mint one token now and discard it when the identity covers any of ops, so
 * a broken token command stops a run before its first irreversible step
 * (a push, a merge). A null identity, or one covering none of ops, is a
 * no-op. 'all' covers every operation, so it mints whatever ops holds.
 */
export function preflightWriteIdentity(identity, ops, options = {}) {
  if (identity && (identity.operations === 'all' || ops.some((op) => identity.operations.includes(op)))) {
    mintToken(identity.tokenCommand, { ...options, label: identity.label });
  }
}

// A spawnFn that runs every gh/glab child with the token in its
// environment, on top of whatever environment the adapter already passes
// (the GitLab adapter sets GITLAB_HOST). git and anything else pass through
// untouched.
function spawnWithToken(spawnFn, token) {
  return (cmd, args, opts = {}) => {
    const vars = TOKEN_VARS[cmd];
    if (!vars) return spawnFn(cmd, args, opts);
    const env = { ...(opts.env ?? process.env) };
    for (const v of vars) env[v] = token;
    return spawnFn(cmd, args, { ...opts, env });
  };
}

// The adapter methods that are synchronous formatters: each builds a string
// from an id and never reaches gh or glab, so there is nothing for an
// identity to cover. Under 'all' they are the one exception to the wrap. A
// wrapper would answer with a Promise where callers such as task-pr.mjs use
// the string on the spot, and would mint a token for nothing. Everything else
// is wrapped however it is written, a plain function returning a Promise
// included, so none of it can run as the logged-in account.
export const SYNC_FORMATTERS = ['issueRef', 'issueUrl'];

/**
 * Wrap an adapter so the operations the identity covers run under it.
 * makeAdapter(spawnFn) builds a fresh adapter around a given spawnFn; a
 * wrapped call mints a token, builds an adapter whose gh/glab children carry
 * it, and delegates to that adapter's method. Everything else is the
 * original adapter's, unchanged. With no writeIdentity, the adapter comes
 * back as it is.
 *
 * A list covers the operations it names, each call with a token of its own.
 * 'all' covers every method of the adapter but SYNC_FORMATTERS, and one token
 * serves them all: it is minted on the first call, and the adapter built
 * around it is kept for every later one. A mint that fails keeps nothing, so
 * the next call mints again instead of reusing a token that never existed.
 */
export function applyWriteIdentity(adapter, makeAdapter, identity, { spawnFn = nodeSpawnSync, cwd } = {}) {
  if (!identity) return adapter;
  const runFrom = cwd ?? workspaceRootFrom();
  const wrapped = Object.create(Object.getPrototypeOf(adapter), Object.getOwnPropertyDescriptors(adapter));
  if (identity.operations === 'all') {
    let scoped = null;
    for (const op of Object.getOwnPropertyNames(adapter)) {
      if (typeof adapter[op] !== 'function' || SYNC_FORMATTERS.includes(op)) continue;
      wrapped[op] = async (...args) => {
        // mintToken is synchronous, so two calls arriving together cannot
        // both find the adapter missing and each mint a token.
        if (!scoped) scoped = makeAdapter(spawnWithToken(spawnFn, mintToken(identity.tokenCommand, { spawnFn, cwd: runFrom, label: identity.label })));
        return scoped[op](...args);
      };
    }
    return wrapped;
  }
  for (const op of identity.operations) {
    if (typeof adapter[op] !== 'function') continue;
    wrapped[op] = async (...args) => {
      const token = mintToken(identity.tokenCommand, { spawnFn, cwd: runFrom, label: identity.label });
      const scoped = makeAdapter(spawnWithToken(spawnFn, token));
      return scoped[op](...args);
    };
  }
  return wrapped;
}
