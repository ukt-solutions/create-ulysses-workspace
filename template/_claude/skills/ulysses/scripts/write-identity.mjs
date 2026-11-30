// Forge writes under a configured identity (gh:254).
//
// Every forge and tracker write runs `gh` or `glab` as whoever is logged in.
// On a repo whose default branch requires an approving review, that defeats
// the review: nobody may approve a PR they authored, and history credits a
// person with changes an AI wrote. `writeIdentity`, set on workspace.forge
// and/or workspace.tracker, names a command that prints a token for another
// identity — a GitHub App installation token, a bot account's token — and
// the adapter operations to run under it:
//
//   "writeIdentity": {
//     "tokenCommand": ["node", "tools/mint-token.mjs"],
//     "operations": ["prCreate"]
//   }
//
// tokenCommand is an argv array, run without a shell (the same on Windows
// and macOS), from the workspace root. Its stdout, trimmed, is the token. A
// fresh token is minted for every operation, so a short-lived one never
// expires partway through a task, and it is handed to the child only in its
// environment: GH_TOKEN and GH_ENTERPRISE_TOKEN for gh, GITLAB_TOKEN for
// glab. It never reaches argv, a log or a file.
//
// It fails closed. A command that cannot start, exits non-zero or prints
// nothing stops the operation with an IdentityError carrying the command's
// stderr, and never falls back to the logged-in account: a silent fallback
// would switch the review control off without anyone noticing.
//
// operations default to the writes that author content: prCreate for a
// forge, createIssue, comment and closeIssue for a tracker. prMerge stays
// with the person unless it is listed, because merging is their decision.
// claim is never allowed: it assigns the issue to "@me", which under another
// identity would assign that identity instead of the person.

import { spawnSync as nodeSpawnSync } from 'node:child_process';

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
 * null when the block is absent, else { tokenCommand, operations }; throws
 * an IdentityError naming the problem for anything malformed, so a typo in
 * an operation name never silently leaves a write under the person.
 */
export function parseWriteIdentity(block, kind) {
  if (block === undefined || block === null) return null;
  const where = `workspace.${kind}.writeIdentity`;
  if (typeof block !== 'object' || Array.isArray(block)) {
    throw new IdentityError(`${where} must be an object with tokenCommand and operations`);
  }
  const { tokenCommand, operations } = block;
  if (!Array.isArray(tokenCommand) || tokenCommand.length === 0
    || !tokenCommand.every((a) => typeof a === 'string' && a.length > 0)) {
    throw new IdentityError(`${where}.tokenCommand must be a non-empty array of strings, the command and its arguments (no shell)`);
  }
  const known = KNOWN_OPERATIONS[kind];
  let ops = DEFAULT_OPERATIONS[kind];
  if (operations !== undefined) {
    if (!Array.isArray(operations) || operations.length === 0 || !operations.every((o) => typeof o === 'string')) {
      throw new IdentityError(`${where}.operations must be a non-empty array of operation names`);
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
  return { tokenCommand: [...tokenCommand], operations: [...new Set(ops)] };
}

/**
 * Run tokenCommand and return the token. Throws IdentityError when the
 * command cannot start, exits non-zero or prints nothing. The token itself
 * never appears in an error message.
 */
export function mintToken(tokenCommand, { spawnFn = nodeSpawnSync, cwd = process.cwd() } = {}) {
  const [cmd, ...args] = tokenCommand;
  const res = spawnFn(cmd, args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
  const shown = tokenCommand.join(' ');
  if (res.error) {
    throw new IdentityError(`writeIdentity token command could not start (${shown}): ${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderr = String(res.stderr ?? '').trim();
    throw new IdentityError(`writeIdentity token command failed with exit ${res.status} (${shown})${stderr ? `: ${stderr}` : ''}`);
  }
  const token = String(res.stdout ?? '').trim();
  if (!token) {
    throw new IdentityError(`writeIdentity token command printed no token (${shown})`);
  }
  return token;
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

/**
 * Wrap an adapter so each configured operation runs under the identity.
 * makeAdapter(spawnFn) builds a fresh adapter around a given spawnFn; each
 * wrapped call mints a token, builds an adapter whose gh/glab children carry
 * it, and delegates to that adapter's method. Everything else is the
 * original adapter's, unchanged. With no writeIdentity, the adapter comes
 * back as it is.
 */
export function applyWriteIdentity(adapter, makeAdapter, identity, { spawnFn = nodeSpawnSync, cwd } = {}) {
  if (!identity) return adapter;
  const wrapped = Object.create(Object.getPrototypeOf(adapter), Object.getOwnPropertyDescriptors(adapter));
  for (const op of identity.operations) {
    if (typeof adapter[op] !== 'function') continue;
    wrapped[op] = async (...args) => {
      const token = mintToken(identity.tokenCommand, { spawnFn, cwd });
      const scoped = makeAdapter(spawnWithToken(spawnFn, token));
      return scoped[op](...args);
    };
  }
  return wrapped;
}
