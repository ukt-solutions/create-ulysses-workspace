#!/usr/bin/env node
// The workspace code map, CODEBASE.md, generated only where it helps (gh:235).
//
// CLAUDE.md includes CODEBASE.md on every turn, so a map costs every session
// its bytes. It earns that only on a repo large enough that a session would
// otherwise explore it from scratch: QUALIFYING_FILES tracked files or more.
// The template ships no `@CODEBASE.md` line. This script writes the map and
// the include together, and /workspace-init and /workspace-update offer it
// only when a repo qualifies.
//
// Usage:
//   node codebase-map.mjs --root <workspace> [--repos <dir>] --check
//   node codebase-map.mjs --root <workspace> [--repos <dir>] --write [--repo <name>]...
//   node codebase-map.mjs --root <workspace> --decline
//
// --root is where workspace.json, CLAUDE.md and CODEBASE.md live: the
// launcher, or a workspace-repo worktree. --repos is where the source clones
// are, <root>/repos by default. A worktree has no repos/ (it is gitignored),
// so /workspace-update passes the launcher's.
//
// --check  prints { threshold, exists, included, stale, declined, bytes,
//          repos: [{ repo, trackedFiles, qualifies, inMap }] }. `stale`
//          means the file differs from what --write would write for the
//          repos it covers, and `bytes` is the size --write would write
//          for the qualifying repos (or those the map covers, if any).
// --write  writes CODEBASE.md for the named repos, or for every qualifying
//          one when none is named, and adds `@CODEBASE.md` under
//          `## Team Knowledge` in CLAUDE.md if it is not there. Prints
//          { written, repos, bytes, includeAdded }.
// --decline records the operator's "no" as workspace.codebaseMap: false, so
//          /workspace-update stops offering a map. --write clears it.
//
// The map is generated: the same tree gives the same file, and hand edits
// are overwritten when it is regenerated. A repo's source clone is read at
// <repos>/<name>/ with `git ls-files`, spawned without a shell.

import { existsSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const QUALIFYING_FILES = 300;
const TOP_ENTRIES = 25;
const NESTED_SHARE = 0.25;
const NESTED_ENTRIES = 10;
const MAP_FILE = 'CODEBASE.md';
const INCLUDE = '@CODEBASE.md';
const PRESENCE_MANIFESTS = ['pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'Makefile'];

export function parseArgs(argv) {
  const args = { root: process.cwd(), reposDir: null, mode: null, repos: [] };
  const setMode = (mode) => {
    if (args.mode !== null) throw new Error(`--${args.mode} and --${mode} cannot be combined`);
    args.mode = mode;
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--root') args.root = value();
    else if (a === '--repos') args.reposDir = value();
    else if (a === '--check') setMode('check');
    else if (a === '--write') setMode('write');
    else if (a === '--decline') setMode('decline');
    else if (a === '--repo') args.repos.push(value());
    else throw new Error(`unknown argument: ${a}`);
  }
  if (args.mode === null) throw new Error('pass --check, --write or --decline');
  if (args.repos.length > 0 && args.mode !== 'write') throw new Error('--repo goes with --write');
  return args;
}

/** The files git tracks in a repo, as posix paths, or null when it cannot say. */
export function trackedFiles(repoDir) {
  if (!existsSync(repoDir)) return null;
  const run = spawnSync('git', ['-C', repoDir, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) return null;
  return run.stdout.split('\0').filter(Boolean);
}

// Directories under a prefix with the number of files each holds, and the
// files directly in it, both from one list of tracked paths.
function tally(files, prefix) {
  const dirs = new Map();
  const loose = [];
  for (const file of files) {
    if (!file.startsWith(prefix)) continue;
    const rest = file.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash === -1) loose.push(rest);
    else {
      const name = rest.slice(0, slash);
      dirs.set(name, (dirs.get(name) ?? 0) + 1);
    }
  }
  // Codepoint order, not localeCompare: the map must come out the same on
  // every machine, or it reads as stale on the next one.
  const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const sorted = [...dirs].sort((a, b) => b[1] - a[1] || byName(a[0], b[0]));
  return { dirs: sorted, loose: loose.sort(byName) };
}

function entryPoints(repoDir, files) {
  const lines = [];
  if (files.includes('package.json')) {
    try {
      const pkg = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8'));
      const bin = typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {});
      if (bin.length > 0) lines.push(`- \`package.json\` bin: ${bin.map((b) => `\`${b}\``).join(', ')}`);
      if (typeof pkg.main === 'string') lines.push(`- \`package.json\` main: \`${pkg.main}\``);
      const scripts = Object.keys(pkg.scripts ?? {});
      if (scripts.length > 0) lines.push(`- \`package.json\` scripts: ${scripts.map((s) => `\`${s}\``).join(', ')}`);
      if (lines.length === 0) lines.push('- `package.json`');
    } catch {
      lines.push('- `package.json` (unreadable)');
    }
  }
  for (const manifest of PRESENCE_MANIFESTS) {
    if (files.includes(manifest)) lines.push(`- \`${manifest}\``);
  }
  return lines;
}

/** One repo's section of the map. */
export function renderRepo(name, repoDir, files) {
  const out = [`## ${name}`, '', `${files.length} tracked ${files.length === 1 ? 'file' : 'files'}.`, '', '### Layout', ''];
  const top = tally(files, '');
  for (const [dir, count] of top.dirs.slice(0, TOP_ENTRIES)) {
    out.push(`- \`${dir}/\` — ${count} ${count === 1 ? 'file' : 'files'}`);
    if (count / files.length >= NESTED_SHARE) {
      const inner = tally(files, `${dir}/`);
      for (const [child, n] of inner.dirs.slice(0, NESTED_ENTRIES)) out.push(`  - \`${child}/\` — ${n}`);
      if (inner.dirs.length > NESTED_ENTRIES) out.push(`  - … ${inner.dirs.length - NESTED_ENTRIES} more folders`);
    }
  }
  if (top.dirs.length > TOP_ENTRIES) out.push(`- … ${top.dirs.length - TOP_ENTRIES} more folders`);
  if (top.loose.length > 0) out.push(`- root files: ${top.loose.map((f) => `\`${f}\``).join(', ')}`);
  const entries = entryPoints(repoDir, files);
  if (entries.length > 0) out.push('', '### Entry points', '', ...entries);
  return out.join('\n');
}

/** The whole map for the given repos, each as { name, dir, files }. */
export function renderMap(repos) {
  const head = [
    '# Code map',
    '',
    '<!-- Generated by .claude/skills/ulysses/scripts/codebase-map.mjs from git ls-files. Hand edits are overwritten when it is regenerated. -->',
  ];
  return `${[...head, '', repos.map((r) => renderRepo(r.name, r.dir, r.files)).join('\n\n')].join('\n')}\n`;
}

/** The repos an existing map covers, by its `## ` headings. */
export function reposInMap(text) {
  return [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
}

function readWorkspace(root) {
  const path = join(root, 'workspace.json');
  try {
    const raw = readFileSync(path, 'utf8');
    return { path, raw, ws: JSON.parse(raw) };
  } catch (err) {
    throw new Error(`cannot read ${path} (${err.message}) — is --root the launcher?`);
  }
}

// workspace.json rewritten with its own line endings.
function writeWorkspace(path, raw, ws) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  writeFileSync(path, `${JSON.stringify(ws, null, 2)}\n`.replace(/\n/g, eol));
}

const includes = (text) => text.split(/\r?\n/).some((l) => l.trim() === INCLUDE);

/** CLAUDE.md with `@CODEBASE.md` added under `## Team Knowledge` (or at the end), keeping its line endings. */
export function addInclude(text) {
  if (includes(text)) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim() === '## Team Knowledge');
  if (at === -1) {
    const body = text.endsWith('\n') || text === '' ? text : text + eol;
    return `${body}${body === '' ? '' : eol}${INCLUDE}${eol}`;
  }
  lines.splice(at + 1, 0, INCLUDE);
  return lines.join(eol);
}

function survey(reposDir, ws) {
  return Object.keys(ws.repos ?? {}).map((name) => {
    const dir = join(reposDir, name);
    const files = trackedFiles(dir);
    return { name, dir, files, trackedFiles: files === null ? null : files.length, qualifies: files !== null && files.length >= QUALIFYING_FILES };
  });
}

export function check(root, reposDir = join(root, 'repos')) {
  const { ws } = readWorkspace(root);
  const repos = survey(reposDir, ws);
  const mapPath = join(root, MAP_FILE);
  const exists = existsSync(mapPath);
  const current = exists ? readFileSync(mapPath, 'utf8') : null;
  const covered = current === null ? [] : reposInMap(current);
  const target = covered.length > 0
    ? repos.filter((r) => covered.includes(r.name) && r.files !== null)
    : repos.filter((r) => r.qualifies);
  const rendered = target.length > 0 ? renderMap(target) : null;
  const claudeMd = join(root, 'CLAUDE.md');
  return {
    threshold: QUALIFYING_FILES,
    exists,
    included: existsSync(claudeMd) && includes(readFileSync(claudeMd, 'utf8')),
    stale: current !== null && rendered !== null && current.replace(/\r\n/g, '\n') !== rendered,
    declined: ws.workspace?.codebaseMap === false,
    bytes: rendered === null ? 0 : Buffer.byteLength(rendered, 'utf8'),
    repos: repos.map((r) => ({ repo: r.name, trackedFiles: r.trackedFiles, qualifies: r.qualifies, inMap: covered.includes(r.name) })),
  };
}

export function write(root, names = [], reposDir = join(root, 'repos')) {
  const { path, raw, ws } = readWorkspace(root);
  const repos = survey(reposDir, ws);
  for (const name of names) {
    const repo = repos.find((r) => r.name === name);
    if (!repo) throw new Error(`no repo "${name}" in workspace.json`);
    if (repo.files === null) throw new Error(`cannot list the files of ${repo.dir} — is it cloned?`);
  }
  const target = names.length > 0 ? repos.filter((r) => names.includes(r.name)) : repos.filter((r) => r.qualifies);
  if (target.length === 0) throw new Error(`no repo has ${QUALIFYING_FILES} or more tracked files — name one with --repo to map it anyway`);
  const map = renderMap(target);
  writeFileSync(join(root, MAP_FILE), map);
  const claudeMdPath = join(root, 'CLAUDE.md');
  const before = existsSync(claudeMdPath) ? readFileSync(claudeMdPath, 'utf8') : '';
  const after = addInclude(before);
  if (after !== before) writeFileSync(claudeMdPath, after);
  if (ws.workspace?.codebaseMap === false) {
    delete ws.workspace.codebaseMap;
    writeWorkspace(path, raw, ws);
  }
  return { written: MAP_FILE, repos: target.map((r) => r.name), bytes: Buffer.byteLength(map, 'utf8'), includeAdded: after !== before };
}

export function decline(root) {
  const { path, raw, ws } = readWorkspace(root);
  ws.workspace = { ...(ws.workspace ?? {}), codebaseMap: false };
  writeWorkspace(path, raw, ws);
  return { declined: true };
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  try {
    const args = parseArgs(process.argv);
    const root = resolve(args.root);
    const reposDir = args.reposDir === null ? join(root, 'repos') : resolve(args.reposDir);
    const result = args.mode === 'check' ? check(root, reposDir) : args.mode === 'write' ? write(root, args.repos, reposDir) : decline(root);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`codebase-map: ${err.message}\n`);
    process.exit(1);
  }
}
