#!/usr/bin/env node
// Tests for codebase-map.mjs (gh:235). Run: node codebase-map.test.mjs
//
// Each case builds a workspace in a temp directory with real git repos under
// repos/: `big` past the threshold, `small` under it. Files are only staged
// (git add), which is all `git ls-files` reads, so no commit identity is
// needed.

import { parseArgs, check, write, decline, remove, renderMap, renderRepo, sectionsOf, addInclude, dropInclude, QUALIFYING_FILES } from './codebase-map.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

let passed = 0;
let failed = 0;
function assertEq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) passed++;
  else {
    failed++;
    console.error(`  FAIL: ${label}\n    expected: ${e}\n    actual:   ${a}`);
  }
}
function assertThrows(fn, pattern, label) {
  try {
    fn();
    failed++;
    console.error(`  FAIL: ${label} (did not throw)`);
  } catch (err) {
    if (pattern.test(err.message)) passed++;
    else {
      failed++;
      console.error(`  FAIL: ${label}\n    message: ${err.message}`);
    }
  }
}
const argv = (...rest) => ['node', 'codebase-map.mjs', ...rest];

function repo(root, name, files) {
  const dir = join(root, 'repos', name);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  spawnSync('git', ['init', '-q', dir]);
  spawnSync('git', ['-C', dir, 'add', '-A']);
}

// CLAUDE.md with the one include the template ships under `## Team Knowledge`
// (gh:315): canonical loads as a rule, so it is not imported.
const CLAUDE_MD = '## Workspace Config\nConfig lives in `workspace.json`.\n\n## Team Knowledge\n@workspace-context/index.md\n';

function workspace({ eol = '\n', extra = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'codebase-map-'));
  const ws = { workspace: { name: 'demo', ...extra }, repos: { big: { branch: 'main' }, small: { branch: 'main' }, absent: { branch: 'main' } } };
  writeFileSync(join(root, 'workspace.json'), `${JSON.stringify(ws, null, 2)}\n`.replace(/\n/g, eol));
  writeFileSync(join(root, 'CLAUDE.md'), CLAUDE_MD.replace(/\n/g, eol));
  const big = { 'package.json': JSON.stringify({ name: 'big', bin: { big: 'bin/big.mjs' }, main: 'lib/index.mjs', scripts: { test: 'x', build: 'y' } }), 'README.md': '#\n' };
  // 240 files under src/ (most of them in src/core/), 60 under test/, 10 under docs/
  for (let i = 0; i < 200; i++) big[`src/core/f${i}.mjs`] = `${i}\n`;
  for (let i = 0; i < 40; i++) big[`src/util/u${i}.mjs`] = `${i}\n`;
  for (let i = 0; i < 60; i++) big[`test/t${i}.mjs`] = `${i}\n`;
  for (let i = 0; i < 10; i++) big[`docs/d${i}.md`] = `${i}\n`;
  repo(root, 'big', big);
  repo(root, 'small', { 'index.js': '1\n', 'Makefile': 'all:\n', 'lib/only.js': '1\n' });
  return root;
}

// parseArgs
assertEq(parseArgs(argv('--root', '/w', '--repos', '/l/repos', '--write', '--repo', 'a', '--repo', 'b')), { root: '/w', reposDir: '/l/repos', mode: 'write', repos: ['a', 'b'] }, 'parseArgs reads a write with repos');
assertThrows(() => parseArgs(argv('--check', '--write')), /cannot be combined/, 'two modes are refused');
assertThrows(() => parseArgs(argv('--root', '/w')), /pass --check/, 'no mode is refused');
assertEq(parseArgs(argv('--remove')).mode, 'remove', '--remove is a mode');
assertThrows(() => parseArgs(argv('--check', '--repo', 'a')), /goes with --write/, '--repo outside --write is refused');

// addInclude: under ## Team Knowledge, once, keeping CRLF
assertEq(addInclude(CLAUDE_MD), CLAUDE_MD.replace('## Team Knowledge\n', '## Team Knowledge\n@CODEBASE.md\n'), 'the include goes first under ## Team Knowledge');
assertEq(addInclude(addInclude(CLAUDE_MD)), addInclude(CLAUDE_MD), 'a second add changes nothing');
assertEq(addInclude(CLAUDE_MD.replace(/\n/g, '\r\n')).includes('## Team Knowledge\r\n@CODEBASE.md\r\n'), true, 'CRLF is kept');
assertEq(addInclude('# Notes\n'), '# Notes\n\n@CODEBASE.md\n', 'with no Team Knowledge heading it goes at the end');
assertEq(dropInclude(addInclude(CLAUDE_MD)), CLAUDE_MD, 'dropInclude undoes addInclude');
assertEq(dropInclude(addInclude(CLAUDE_MD.replace(/\n/g, '\r\n'))), CLAUDE_MD.replace(/\n/g, '\r\n'), 'and keeps CRLF');

// check on a fresh workspace: big qualifies, small does not, absent is unreadable
{
  const root = workspace();
  const result = check(root);
  assertEq(result.repos, [
    { repo: 'big', trackedFiles: 312, qualifies: true, inMap: false },
    { repo: 'small', trackedFiles: 3, qualifies: false, inMap: false },
    { repo: 'absent', trackedFiles: null, qualifies: false, inMap: false },
  ], 'check reports each repo against the threshold');
  assertEq([result.threshold, result.exists, result.generated, result.included, result.stale, result.declined, result.uncovered, result.uncloned], [QUALIFYING_FILES, false, false, false, false, false, [], []], 'a workspace with no map');
  assertEq(result.bytes > 0, true, 'check sizes the map --write would write');

  // write: only big, with layout, nesting and entry points; the include is added once
  const written = write(root);
  assertEq([written.repos, written.includeAdded], [['big'], true], 'write maps the qualifying repo and adds the include');
  const map = readFileSync(join(root, 'CODEBASE.md'), 'utf8');
  assertEq(written.bytes, Buffer.byteLength(map), 'write reports the bytes it wrote');
  assertEq(written.bytes, result.bytes, 'and check predicted them');
  for (const line of ['## big', '312 tracked files.', '- `src/` — 240 files', '  - `core/` — 200', '  - `util/` — 40', '- `test/` — 60 files', '- `docs/` — 10 files',
    '- root files: `README.md`, `package.json`', '- `package.json` bin: `bin/big.mjs`', '- `package.json` main: `lib/index.mjs`', '- `package.json` scripts: `test`, `build`']) {
    assertEq(map.split('\n').includes(line), true, `the map carries "${line}"`);
  }
  assertEq(map.includes('## small'), false, 'a repo under the threshold is left out');
  assertEq(map.indexOf('`src/`') < map.indexOf('`test/`') && map.indexOf('`test/`') < map.indexOf('`docs/`'), true, 'folders sort by file count');
  assertEq(map.includes('  - `t'), false, 'a folder under a quarter of the files is not expanded');
  assertEq(readFileSync(join(root, 'CLAUDE.md'), 'utf8').split('\n').filter((l) => l === '@CODEBASE.md').length, 1, 'CLAUDE.md includes the map once');

  const after = check(root);
  assertEq([after.exists, after.generated, after.included, after.stale, after.repos[0].inMap], [true, true, true, false, true], 'a fresh map is generated and not stale');
  assertEq(write(root).includeAdded, false, 'writing again does not add a second include');

  // a change to the tree makes the map stale
  writeFileSync(join(root, 'repos', 'big', 'test', 'new.mjs'), '1\n');
  spawnSync('git', ['-C', join(root, 'repos', 'big'), 'add', '-A']);
  assertEq(check(root).stale, true, 'a tracked-file change makes the map stale');
  // so does a hand edit
  write(root);
  writeFileSync(join(root, 'CODEBASE.md'), `${readFileSync(join(root, 'CODEBASE.md'), 'utf8')}\nMy note.\n`);
  assertEq(check(root).stale, true, 'a hand edit reads as stale, because regenerating overwrites it');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// write names a small repo explicitly; an unknown or uncloned one is refused
{
  const root = workspace();
  assertEq(write(root, ['small']).repos, ['small'], 'a repo under the threshold can be mapped by name');
  assertEq(check(root).repos.find((r) => r.repo === 'small').inMap, true, 'and the map then covers it');
  assertEq(readFileSync(join(root, 'CODEBASE.md'), 'utf8').split('\n').includes('- `lib/` — 1 file'), true, 'a one-file folder reads "1 file"');
  assertEq(readFileSync(join(root, 'CODEBASE.md'), 'utf8').includes('- `Makefile`'), true, 'a presence-only manifest is listed as an entry point');
  assertThrows(() => write(root, ['nope']), /no repo "nope"/, 'an unknown repo is refused');
  assertThrows(() => write(root, ['absent']), /cannot list/, 'an uncloned repo is refused');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// nothing qualifies: write refuses rather than writing an empty map
{
  const root = workspace();
  rmSync(join(root, 'repos', 'big'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  assertEq(check(root).bytes, 0, 'with no qualifying repo there is nothing to size');
  assertThrows(() => write(root), /no repo has 300/, 'write with no qualifying repo is refused');
  assertEq(existsSync(join(root, 'CODEBASE.md')), false, 'and writes nothing');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// decline records the no, keeping CRLF; write clears it
{
  const root = workspace({ eol: '\r\n' });
  decline(root);
  const raw = readFileSync(join(root, 'workspace.json'), 'utf8');
  assertEq(JSON.parse(raw).workspace.codebaseMap, false, 'decline writes workspace.codebaseMap: false');
  assertEq(raw.includes('\r\n') && !/[^\r]\n/.test(raw), true, 'and keeps CRLF line endings');
  assertEq(check(root).declined, true, 'check reports the refusal');
  write(root);
  assertEq('codebaseMap' in JSON.parse(readFileSync(join(root, 'workspace.json'), 'utf8')).workspace, false, 'a later write clears the refusal');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// --repos: a worktree root with no repos/ of its own reads the launcher's clones
{
  const launcher = workspace();
  const worktree = mkdtempSync(join(tmpdir(), 'codebase-map-wt-'));
  writeFileSync(join(worktree, 'workspace.json'), readFileSync(join(launcher, 'workspace.json')));
  writeFileSync(join(worktree, 'CLAUDE.md'), CLAUDE_MD);
  assertEq(check(worktree).repos[0].trackedFiles, null, 'without --repos a worktree finds no clones');
  const reposDir = join(launcher, 'repos');
  assertEq(check(worktree, reposDir).repos[0].qualifies, true, 'with --repos it reads the launcher\'s');
  assertEq(write(worktree, [], reposDir).repos, ['big'], 'and writes the map into the worktree');
  assertEq(existsSync(join(worktree, 'CODEBASE.md')) && !existsSync(join(launcher, 'CODEBASE.md')), true, 'into the worktree only');
  rmSync(launcher, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// the map is deterministic, and sectionsOf reads its sections back exactly
{
  const a = renderRepo('a', '/none', ['x/1', 'x/2', 'y/1', 'z']);
  const b = renderRepo('b', '/none', ['q']);
  assertEq(renderMap([a, b]), renderMap([a, b]), 'the same tree renders the same map');
  const sections = sectionsOf(renderMap([a, b]).replace(/\n/g, '\r\n'));
  assertEq([[...sections.keys()], sections.get('a'), sections.get('b')], [['a', 'b'], a, b], 'sectionsOf returns each section as rendered, CRLF or not');
}

// caps: a flat repo's root files and a long scripts list end in "… N more"
{
  const files = Array.from({ length: 40 }, (_, i) => `f${String(i).padStart(2, '0')}.go`);
  const section = renderRepo('flat', '/none', files);
  assertEq(section.includes('`f24.go`, … 15 more files'), true, 'root files stop at 25 with a count of the rest');
  assertEq(section.includes('`f25.go`'), false, 'and do not list past the cap');
}

// an old stub CODEBASE.md (no header): never owned, never stale, but visible
{
  const root = workspace();
  const stub = '# demo Codebase Map\n\n## Top-level layout\n<!-- fill in -->\n\n## Key entry points\n<!-- fill in -->\n';
  writeFileSync(join(root, 'CODEBASE.md'), stub);
  writeFileSync(join(root, 'CLAUDE.md'), addInclude(CLAUDE_MD));
  const r = check(root);
  assertEq([r.exists, r.generated, r.included, r.stale, r.uncovered, r.repos[0].inMap], [true, false, true, false, [], false], 'a stub is reported as not generated, covering nothing');
  assertEq(r.bytes > 0, true, 'and check sizes the generated map that would replace it');
  assertEq(write(root).repos, ['big'], 'write replaces the stub with a generated map');
  assertEq(readFileSync(join(root, 'CODEBASE.md'), 'utf8').includes('<!-- fill in -->'), false, 'leaving none of the stub');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// remove: the map and its include go together; a second remove is a no-op
{
  const root = workspace();
  write(root);
  assertEq(remove(root), { removed: true, includeRemoved: true }, 'remove deletes the map and its include');
  assertEq([existsSync(join(root, 'CODEBASE.md')), readFileSync(join(root, 'CLAUDE.md'), 'utf8')], [false, CLAUDE_MD], 'CLAUDE.md is back as it was');
  assertEq(remove(root), { removed: false, includeRemoved: false }, 'a second remove changes nothing');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// a repo that crosses the threshold after the map exists is reported uncovered
{
  const root = workspace();
  write(root, ['small']);
  const r = check(root);
  assertEq([r.stale, r.uncovered], [false, ['big']], 'a qualifying repo the map leaves out is uncovered, and the map is not stale for it');
  assertEq(write(root, ['big', 'small']).repos, ['big', 'small'], 'naming both adds it, in workspace.json order');
  assertEq(check(root).uncovered, [], 'and then nothing is uncovered');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// a covered repo that is not cloned here keeps its section and is not stale
{
  const root = workspace();
  write(root, ['big', 'small']);
  const smallSection = sectionsOf(readFileSync(join(root, 'CODEBASE.md'), 'utf8')).get('small');
  rmSync(join(root, 'repos', 'small'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const r = check(root);
  assertEq([r.stale, r.uncloned], [false, ['small']], 'an uncloned covered repo is reported, and does not make the map stale');
  writeFileSync(join(root, 'repos', 'big', 'extra.txt'), '1\n');
  spawnSync('git', ['-C', join(root, 'repos', 'big'), 'add', '-A']);
  assertEq(check(root).stale, true, 'a change to a cloned repo still does');
  assertEq(write(root, ['big', 'small']).repos, ['big', 'small'], 'regenerating with the uncloned repo named succeeds');
  assertEq(sectionsOf(readFileSync(join(root, 'CODEBASE.md'), 'utf8')).get('small'), smallSection, 'and keeps its section word for word');
  assertEq(check(root).stale, false, 'after which the map is current');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
