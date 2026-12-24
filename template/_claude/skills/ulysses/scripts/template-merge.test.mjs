#!/usr/bin/env node
// Unit tests for template-merge.mjs
// Run: node template/_claude/skills/ulysses/scripts/template-merge.test.mjs
//
// Three-way merge of `differs` files against the staged template base, all
// in fixture directories — a clean merge, a real conflict, the two noBase
// cases (no staged base; a base the baseline disproves), the untouched
// workspace file, and the --files / --out / CLI surface.
import { mergeTemplateFiles, MERGED_DIR, TEMPLATE_BASE_DIR } from './template-merge.mjs';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));

let failed = 0;
let passed = 0;

function assertEq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { passed++; } else {
    failed++;
    console.error(`  FAIL: ${msg}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

function assertTrue(cond, msg) {
  if (cond) passed++;
  else { failed++; console.error(`  FAIL: ${msg}`); }
}

const sha = (s) => createHash('sha256').update(s).digest('hex');

// The payload's files are staged under .template-base/ with the SAME
// relative paths the payload itself installs — baseFor('x') is the payload
// tree's ancestor of 'x'.
const at = (baseDir, rel) => join(baseDir, ...rel.split('/'));

function writeRel(baseDir, rel, content) {
  const p = at(baseDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

// ---- fixture: five differs files covering every outcome ----

const CLEAN = '.claude/skills/demo/clean.md';
const CONFLICT = '.claude/skills/demo/conflict.md';
const MISMATCH = '.claude/skills/demo/mismatch.md';
const NO_BASE = '.claude/skills/demo/no-base.md';
const NO_ENTRY = '.claude/skills/demo/no-entry.md';

const cleanBase = 'line1\nline2\nline3\n';
const cleanLocal = 'local top\nline1\nline2\nline3\n';
const cleanTemplate = 'line1\nline2\nline3\ntemplate bottom\n';

const conflictBase = 'a\nb\nc\n';
const conflictLocal = 'a\nb local\nc\n';
const conflictTemplate = 'a\nb template\nc\n';

function buildFixture() {
  const root = mkdtempSync(join(tmpdir(), 'template-merge-test-'));
  const payload = join(root, '.workspace-update');
  const base = join(payload, TEMPLATE_BASE_DIR);

  writeRel(root, CLEAN, cleanLocal);
  writeRel(payload, CLEAN, cleanTemplate);
  writeRel(base, CLEAN, cleanBase);

  writeRel(root, CONFLICT, conflictLocal);
  writeRel(payload, CONFLICT, conflictTemplate);
  writeRel(base, CONFLICT, conflictBase);

  // Baseline disproves the staged base: its entry is not the base's hash.
  writeRel(root, MISMATCH, 'mismatch local\n');
  writeRel(payload, MISMATCH, 'mismatch template\n');
  writeRel(base, MISMATCH, 'stale base\n');

  // Base never staged at all.
  writeRel(root, NO_BASE, 'mine without a base\n');
  writeRel(payload, NO_BASE, 'template without a base\n');

  // No baseline entry for the path: the staged base is used as-is.
  writeRel(root, NO_ENTRY, 'local x\nx\ny\n');
  writeRel(payload, NO_ENTRY, 'x\ny\ntemplate z\n');
  writeRel(base, NO_ENTRY, 'x\ny\n');

  writeRel(root, '.claude/.template-baseline.json', JSON.stringify({
    templateVersion: '0.22.0',
    files: {
      [CLEAN]: sha(cleanBase),
      [CONFLICT]: sha(conflictBase),
      [MISMATCH]: sha('tampered\n'),
      [NO_BASE]: sha('base content never staged\n'),
    },
  }, null, 2) + '\n');
  return { root, payload, base };
}

console.log('# template-merge');

// 1. The five outcomes in one payload: clean merges land in `merged`, a real
//    conflict in `conflicted` with its count, a base the baseline disproves
//    and a never-staged base both report noBase, and a path without a
//    baseline entry still merges against its staged base.
{
  const { root, payload } = buildFixture();
  try {
    const before = Object.fromEntries(
      [CLEAN, CONFLICT, MISMATCH, NO_BASE, NO_ENTRY].map(
        (rel) => [rel, readFileSync(at(root, rel), 'utf8')],
      ),
    );
    const result = mergeTemplateFiles({ root });

    assertEq(result.merged.map((e) => e.path), [CLEAN, NO_ENTRY], 'clean merges listed, sorted');
    assertTrue(result.merged.every((e) => e.conflicts === 0), 'clean merges carry conflicts: 0');
    assertEq(result.conflicted.map((e) => e.path), [CONFLICT], 'conflicted lists the conflicting file');
    assertEq(result.conflicted[0].conflicts, 1, 'conflict count comes from git merge-file');
    assertEq(result.noBase, [MISMATCH, NO_BASE], 'noBase lists hash-mismatched and never-staged bases');
    assertEq(result.errors, [], 'no errors on a well-formed payload');

    // Default output dir mirrors paths inside the payload, never the workspace.
    assertEq(result.out, join(payload, MERGED_DIR), 'output defaults to <payload>/.merged');
    assertEq(result.templateBase, join(payload, TEMPLATE_BASE_DIR), 'templateBase names the staged base');
    const cleanOut = at(join(payload, MERGED_DIR), CLEAN);
    assertEq(result.merged[0].out, cleanOut, 'merged entries carry the output path');
    assertEq(
      readFileSync(cleanOut, 'utf8'),
      'local top\nline1\nline2\nline3\ntemplate bottom\n',
      'clean merge keeps both sides',
    );
    const conflictOut = at(join(payload, MERGED_DIR), CONFLICT);
    const conflictedText = readFileSync(conflictOut, 'utf8');
    assertTrue(conflictedText.includes('<<<<<<< local'), 'conflict output marks the local side');
    assertTrue(conflictedText.includes('>>>>>>> template'), 'conflict output marks the template side');

    // The workspace files are untouched — merged text never lands there.
    for (const [rel, content] of Object.entries(before)) {
      assertEq(readFileSync(at(root, rel), 'utf8'), content, `workspace file untouched: ${rel}`);
    }
    assertTrue(!existsSync(join(root, MERGED_DIR)), 'no .merged dir inside the workspace tree');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 2. No .template-base/ at all (the CLI could not fetch the installed
//    version): every differs file reports noBase, nothing merges, and
//    templateBase is null.
{
  const root = mkdtempSync(join(tmpdir(), 'template-merge-nobase-'));
  const payload = join(root, '.workspace-update');
  try {
    writeRel(root, CLEAN, cleanLocal);
    writeRel(payload, CLEAN, cleanTemplate);
    // No baseline file: classification is two-way, which still files the
    // pair as differs.
    const result = mergeTemplateFiles({ root });
    assertEq(result.merged, [], 'nothing merged without a base');
    assertEq(result.conflicted, [], 'nothing conflicted without a base');
    assertEq(result.noBase, [CLEAN], 'every differs file reports noBase');
    assertEq(result.templateBase, null, 'templateBase is null when none was staged');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 3. --files selects a subset; a path outside the differs list is an error,
//    not a merge attempt.
{
  const { root } = buildFixture();
  try {
    const result = mergeTemplateFiles({ root, files: `${CONFLICT},.claude/skills/kept/SKILL.md` });
    assertEq(result.conflicted.map((e) => e.path), [CONFLICT], 'only the requested differs file merges');
    assertEq(result.merged, [], 'other files left aside');
    assertEq(result.noBase, [], 'unselected files do not report noBase');
    assertEq(
      result.errors,
      [{ path: '.claude/skills/kept/SKILL.md', message: 'not classified as differs — only differs files can be merged' }],
      'a non-differs path lands in errors with the reason',
    );
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 4. --out redirects the merged text; the payload's .merged/ stays absent.
{
  const { root, payload } = buildFixture();
  try {
    const custom = join(root, 'custom-merged');
    const result = mergeTemplateFiles({ root, out: custom, files: CLEAN });
    assertEq(result.out, custom, 'out reflects --out');
    assertEq(
      readFileSync(at(custom, CLEAN), 'utf8'),
      'local top\nline1\nline2\nline3\ntemplate bottom\n',
      'merged text lands in the custom dir',
    );
    assertTrue(!existsSync(join(payload, MERGED_DIR)), 'default .merged dir not created under --out');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 5. A missing payload is an error naming the path.
{
  const root = mkdtempSync(join(tmpdir(), 'template-merge-nopayload-'));
  try {
    let threw = null;
    try {
      mergeTemplateFiles({ root });
    } catch (e) {
      threw = e;
    }
    assertTrue(threw !== null, 'missing payload throws');
    assertTrue(threw.message.includes('.workspace-update'), 'error names the payload path');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 6. CLI: --root/--payload print the same JSON and write the same files;
//    an unknown argument exits 1 with the script name on stderr.
{
  const { root, payload } = buildFixture();
  try {
    const run = spawnSync(process.execPath, [
      join(here, 'template-merge.mjs'), '--root', root, '--payload', payload,
    ], { encoding: 'utf8' });
    assertEq(run.status, 0, 'CLI exits 0 on a good payload');
    const parsed = JSON.parse(run.stdout);
    assertEq(parsed.merged.map((e) => e.path), [CLEAN, NO_ENTRY], 'CLI reports the same clean merges');
    assertTrue(
      existsSync(at(join(payload, MERGED_DIR), CLEAN)),
      'CLI writes the merged file',
    );

    const bad = spawnSync(process.execPath, [
      join(here, 'template-merge.mjs'), '--root', root, '--nonsense',
    ], { encoding: 'utf8' });
    assertEq(bad.status, 1, 'unknown argument exits 1');
    assertTrue(bad.stderr.includes('template-merge:'), 'error output names the script');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 7. Non-UTF-8 bytes survive a clean merge: the merged output holds the
//    exact latin1 byte (0xe9), not its UTF-8 replacement (U+FFFD).
{
  const root = mkdtempSync(join(tmpdir(), 'template-merge-latin1-'));
  const payload = join(root, '.workspace-update');
  const base = join(payload, TEMPLATE_BASE_DIR);
  const rel = '.claude/skills/demo/latin1.md';
  const baseBytes = Buffer.from('line caf\xe9\nmiddle\nline3\n', 'latin1');
  try {
    writeRel(root, rel, Buffer.from('// local caf\xe9 top\nline caf\xe9\nmiddle\nline3\n', 'latin1'));
    writeRel(payload, rel, Buffer.from('line caf\xe9\nmiddle\nline3\n// template tail\n', 'latin1'));
    writeRel(base, rel, baseBytes);
    writeRel(root, '.claude/.template-baseline.json', JSON.stringify({
      templateVersion: '0.22.0',
      files: { [rel]: sha(baseBytes) },
    }, null, 2) + '\n');

    const result = mergeTemplateFiles({ root });
    assertEq(result.merged.map((e) => e.path), [rel], 'non-UTF-8 file merges cleanly');
    const merged = readFileSync(at(join(payload, MERGED_DIR), rel));
    assertTrue(merged.equals(
      Buffer.from('// local caf\xe9 top\nline caf\xe9\nmiddle\nline3\n// template tail\n', 'latin1'),
    ), 'merged output keeps the exact latin1 bytes');
    assertTrue(merged.includes(0xe9), 'the 0xe9 byte is preserved');
    assertTrue(!merged.includes(Buffer.from([0xef, 0xbf, 0xbd])), 'no U+FFFD replacement bytes');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 8. A CRLF working copy against LF base/template would conflict on every
//    line under byte-exact merge: the merge runs on LF-folded copies and
//    the result comes back in the local CRLF style, both edits applied.
{
  const root = mkdtempSync(join(tmpdir(), 'template-merge-crlf-'));
  const payload = join(root, '.workspace-update');
  const base = join(payload, TEMPLATE_BASE_DIR);
  const rel = '.claude/skills/demo/crlf.md';
  const baseText = 'line1\nline2\nline3\n';
  try {
    writeRel(root, rel, Buffer.from('local edit\r\nline2\r\nline3\r\n'));
    writeRel(payload, rel, 'line1\nline2\nline3 template\n');
    writeRel(base, rel, baseText);
    writeRel(root, '.claude/.template-baseline.json', JSON.stringify({
      templateVersion: '0.22.0',
      files: { [rel]: sha(baseText) },
    }, null, 2) + '\n');

    const result = mergeTemplateFiles({ root });
    assertEq(result.merged.map((e) => e.path), [rel], 'CRLF local merges cleanly against LF inputs');
    assertEq(result.merged[0].conflicts, 0, 'line-ending difference alone raises no conflict');
    const merged = readFileSync(at(join(payload, MERGED_DIR), rel), 'utf8');
    assertEq(merged, 'local edit\r\nline2\r\nline3 template\r\n', 'both edits present, CRLF style restored');
    // The folded copies were temp files: nothing landed inside the payload
    // besides .merged/, and the workspace file keeps its CRLF bytes.
    assertEq(readFileSync(at(root, rel), 'utf8'), 'local edit\r\nline2\r\nline3\r\n', 'workspace file untouched');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 9. Registered modification reasons (gh:194) ride along on the output: a
//    differs path listed in .claude/template-modifications.json gains a
//    `reason` on its merged/conflicted entry, and a noBase path becomes
//    { path, reason }; unregistered entries keep the plain shapes.
{
  const { root, payload } = buildFixture();
  try {
    // register the clean merge, the conflict, and the never-staged base;
    // leave the hash-mismatched base and the no-entry file unregistered
    writeRel(root, '.claude/template-modifications.json', JSON.stringify({
      modifications: {
        'skills/demo/clean.md': 'our intro banner',
        'skills/demo/conflict.md': 'team-specific wording',
        'skills/demo/no-base.md': 'restructured for our flow',
      },
    }, null, 2) + '\n');
    const result = mergeTemplateFiles({ root, files: [CLEAN, CONFLICT, MISMATCH, NO_BASE, NO_ENTRY].join(',') });
    assertEq(result.merged.map((e) => ({ path: e.path, conflicts: e.conflicts, reason: e.reason })), [
      { path: CLEAN, conflicts: 0, reason: 'our intro banner' },
      { path: NO_ENTRY, conflicts: 0, reason: undefined },
    ], 'a registered clean merge carries its reason; an unregistered one does not');
    assertEq(result.conflicted.map((e) => ({ path: e.path, reason: e.reason })), [{
      path: CONFLICT,
      reason: 'team-specific wording',
    }], 'a registered conflict carries its reason');
    assertEq(result.noBase, [
      MISMATCH,
      { path: NO_BASE, reason: 'restructured for our flow' },
    ], 'a registered noBase becomes { path, reason }; unregistered stays a plain path');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}


// 7. mergeMovedDiffers — a file that moved into the plugin and differs on
//    both sides. Its three sides are where the move puts them: the
//    workspace's copy at the old path, the base's copy at the old path, and
//    the template's at the new one. The merged text lands under the new
//    path, and the workspace's file is not touched.
{
  const PLUGIN = '.claude/skills/ulysses';
  const OLD = '.claude/skills/handoff/SKILL.md';
  const NEW = `${PLUGIN}/skills/handoff/SKILL.md`;

  // A 0.29 workspace holding an edited handoff skill, its baseline recording
  // the skill at the old path, and a 0.30 payload shipping the plugin's copy.
  function buildMoved({ base = cleanBase, local = cleanLocal, template = cleanTemplate, baselineHash = sha(base ?? '') }) {
    const root = mkdtempSync(join(tmpdir(), 'template-merge-moved-'));
    const payload = join(root, '.workspace-update');
    writeRel(root, OLD, local);
    writeRel(payload, NEW, template);
    if (base !== null) writeRel(join(payload, TEMPLATE_BASE_DIR), OLD, base);
    writeRel(root, '.claude/.template-baseline.json', JSON.stringify({
      templateVersion: '0.29.0',
      files: { [OLD]: baselineHash },
    }, null, 2) + '\n');
    return { root, payload };
  }

  // A clean merge: the workspace's edit at the top, the template's at the bottom.
  {
    const { root, payload } = buildMoved({});
    const result = mergeTemplateFiles({ root });
    assertEq(result.merged, [{ path: NEW, conflicts: 0, out: at(join(payload, MERGED_DIR), NEW) }],
      'mergeMovedDiffers: a moved file merges cleanly and is reported under the path it moves to');
    assertEq(readFileSync(at(join(payload, MERGED_DIR), NEW), 'utf8'),
      'local top\nline1\nline2\nline3\ntemplate bottom\n',
      'mergeMovedDiffers: both sides are kept');
    assertEq(readFileSync(at(root, OLD), 'utf8'), cleanLocal,
      'mergeMovedDiffers: the workspace file is untouched, where it still sits');
    assertEq([result.conflicted, result.noBase, result.errors], [[], [], []], 'mergeMovedDiffers: nothing else is reported');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // A real conflict is reported under the new path, markers and all.
  {
    const { root, payload } = buildMoved({ base: conflictBase, local: conflictLocal, template: conflictTemplate });
    const result = mergeTemplateFiles({ root });
    assertEq(result.conflicted.map((entry) => [entry.path, entry.conflicts]), [[NEW, 1]],
      'mergeMovedDiffers: a conflicting moved file is reported as conflicted, with its count');
    const text = readFileSync(at(join(payload, MERGED_DIR), NEW), 'utf8');
    assertTrue(text.includes('<<<<<<< local') && text.includes('>>>>>>> template'),
      'mergeMovedDiffers: the conflict output marks both sides');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // No base staged — offline, nothing was fetched: there is nothing at the
  // old path to merge against.
  {
    const { root } = buildMoved({ base: null, baselineHash: sha(cleanBase) });
    const result = mergeTemplateFiles({ root });
    assertEq(result.noBase, [NEW], 'mergeMovedDiffers: with no base the moved file reports noBase under its new path');
    assertEq([result.merged, result.conflicted], [[], []], 'mergeMovedDiffers: and nothing is merged');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // A base is the old path's or it is no base: one staged only at the new
  // path, and one whose hash the baseline disproves for the old path.
  {
    const misplaced = buildMoved({ base: null });
    writeRel(join(misplaced.payload, TEMPLATE_BASE_DIR), NEW, cleanBase);
    assertEq(mergeTemplateFiles({ root: misplaced.root }).noBase, [NEW],
      'mergeMovedDiffers: a base staged at the new path is not the old path\'s base');
    rmSync(misplaced.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

    const disproved = buildMoved({ baselineHash: sha('tampered\n') });
    assertEq(mergeTemplateFiles({ root: disproved.root }).noBase, [NEW],
      'mergeMovedDiffers: a base whose hash the baseline disproves for the old path is no base');
    rmSync(disproved.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // The reason registered for the old path rides along.
  {
    const { root } = buildMoved({});
    writeRel(root, '.claude/template-modifications.json', JSON.stringify({ modifications: { 'skills/handoff/SKILL.md': 'our handoff flow' } }) + '\n');
    const result = mergeTemplateFiles({ root });
    assertEq(result.merged.map((entry) => entry.reason), ['our handoff flow'],
      'mergeMovedDiffers: the reason registered for the old path is shown with the merge');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// The fixture of the activated-rule tests (10–12): an optional rule this
// workspace activated, under its two names — the .skip the payload ships and
// the .md the workspace holds.
const ACTIVE = '.claude/rules/scope-guard.md';
const SKIP = `${ACTIVE}.skip`;

// A workspace holding `local` at the active path, a payload shipping
// `template` under the .skip name and, unless null, the same .skip staged as
// the merge base. Its baseline records `baselineHash` for the .skip, and
// carries the mark of one that tracks activated rules unless `tracked` says
// otherwise.
function buildActivated({
  base = cleanBase, local = cleanLocal, template = cleanTemplate,
  baselineHash = sha(base ?? ''), tracked = true,
}) {
  const root = mkdtempSync(join(tmpdir(), 'template-merge-activated-'));
  const payload = join(root, '.workspace-update');
  writeRel(root, ACTIVE, local);
  writeRel(payload, SKIP, template);
  if (base !== null) writeRel(join(payload, TEMPLATE_BASE_DIR), SKIP, base);
  writeRel(root, '.claude/.template-baseline.json', JSON.stringify({
    templateVersion: '0.22.0',
    ...(tracked ? { activatedRules: 'tracked' } : {}),
    files: { [SKIP]: baselineHash },
  }, null, 2) + '\n');
  return { root, payload };
}
const clean = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

// 10. mergeActivatedDiffers — an optional rule this workspace activated and
//     then edited, which the template changed too (`activated`, kind
//     differs, gh:306). Its three sides sit at two names: the workspace's
//     copy at the active path, and the base's and the template's at the
//     .skip path the payload ships the rule under. The merge is reported and
//     written under the active path, nothing is written under the .skip one,
//     and the workspace's file is not touched.
{
  // A clean merge: the workspace's edit at the top, the template's at the
  // bottom, both landing under the active path.
  {
    const { root, payload } = buildActivated({});
    const result = mergeTemplateFiles({ root });
    assertEq(result.merged, [{ path: ACTIVE, conflicts: 0, out: at(join(payload, MERGED_DIR), ACTIVE) }],
      'mergeActivatedDiffers: an activated rule merges cleanly and is reported under its active path');
    assertEq(readFileSync(at(join(payload, MERGED_DIR), ACTIVE), 'utf8'),
      'local top\nline1\nline2\nline3\ntemplate bottom\n',
      'mergeActivatedDiffers: both sides are kept');
    assertTrue(!existsSync(at(join(payload, MERGED_DIR), SKIP)),
      'mergeActivatedDiffers: nothing is written under the .skip path');
    assertEq(readFileSync(at(root, ACTIVE), 'utf8'), cleanLocal,
      'mergeActivatedDiffers: the workspace file is untouched, where it is still active');
    assertEq([result.conflicted, result.noBase, result.errors], [[], [], []], 'mergeActivatedDiffers: nothing else is reported');
    clean(root);
  }

  // A real conflict is reported under the active path, markers and all.
  {
    const { root, payload } = buildActivated({ base: conflictBase, local: conflictLocal, template: conflictTemplate });
    const result = mergeTemplateFiles({ root });
    assertEq(result.conflicted.map((entry) => [entry.path, entry.conflicts]), [[ACTIVE, 1]],
      'mergeActivatedDiffers: a conflicting activated rule is reported as conflicted, with its count');
    const text = readFileSync(at(join(payload, MERGED_DIR), ACTIVE), 'utf8');
    assertTrue(text.includes('<<<<<<< local') && text.includes('>>>>>>> template'),
      'mergeActivatedDiffers: the conflict output marks both sides');
    clean(root);
  }

  // The base is validated against the baseline's entry for the .skip path:
  // one whose hash that entry disproves is no base — the per-file ask
  // follows, under the active path.
  {
    const disproved = buildActivated({ baselineHash: sha('tampered\n') });
    const result = mergeTemplateFiles({ root: disproved.root });
    assertEq(result.noBase, [ACTIVE],
      'mergeActivatedDiffers: a base whose hash the baseline disproves for the .skip path is no base');
    assertEq([result.merged, result.conflicted], [[], []], 'mergeActivatedDiffers: and nothing is merged against it');
    assertTrue(!existsSync(at(join(disproved.payload, MERGED_DIR), ACTIVE)),
      'mergeActivatedDiffers: no merged file is written for it');
    clean(disproved.root);
  }

  // No base staged — offline, nothing was fetched; one staged only at the
  // active path, which is not where the payload ships the rule.
  {
    const offline = buildActivated({ base: null, baselineHash: sha(cleanBase) });
    assertEq(mergeTemplateFiles({ root: offline.root }).noBase, [ACTIVE],
      'mergeActivatedDiffers: with no base staged the rule reports noBase under its active path');
    clean(offline.root);

    const misplaced = buildActivated({ base: null, baselineHash: sha(cleanBase) });
    writeRel(join(misplaced.payload, TEMPLATE_BASE_DIR), ACTIVE, cleanBase);
    assertEq(mergeTemplateFiles({ root: misplaced.root }).noBase, [ACTIVE],
      'mergeActivatedDiffers: a base staged at the active path is not the .skip path\'s base');
    clean(misplaced.root);
  }

  // A marked baseline without an entry for the .skip says nothing against
  // the staged base, which is used as it is — as for a file in place. (An
  // unmarked baseline says noBase instead: test 11.)
  {
    const unrecorded = buildActivated({});
    writeRel(unrecorded.root, '.claude/.template-baseline.json',
      JSON.stringify({ templateVersion: '0.22.0', activatedRules: 'tracked', files: {} }) + '\n');
    assertEq(mergeTemplateFiles({ root: unrecorded.root }).merged.map((entry) => entry.path), [ACTIVE],
      'mergeActivatedDiffers: a base with no baseline entry to check it against is merged as it is');
    clean(unrecorded.root);
  }

  // --files takes the active path, the one the rule is reported under; the
  // .skip path names nothing mergeable.
  {
    const { root, payload } = buildActivated({});
    const result = mergeTemplateFiles({ root, files: ACTIVE });
    assertEq(result.merged.map((entry) => entry.path), [ACTIVE], 'mergeActivatedDiffers: --files with the active path merges the rule');
    assertEq(result.errors, [], 'mergeActivatedDiffers: and reports no error');
    assertTrue(existsSync(at(join(payload, MERGED_DIR), ACTIVE)), 'mergeActivatedDiffers: the merged file lands under the active path');

    const bySkip = mergeTemplateFiles({ root, files: SKIP });
    assertEq([bySkip.merged, bySkip.conflicted], [[], []], 'mergeActivatedDiffers: the .skip path merges nothing');
    assertEq(bySkip.errors.map((entry) => entry.path), [SKIP], 'mergeActivatedDiffers: and is reported as a path that cannot be merged');
    clean(root);
  }

  // The reason registered for the active path rides along, on a clean merge
  // and on a conflict alike.
  {
    const { root } = buildActivated({});
    writeRel(root, '.claude/template-modifications.json', JSON.stringify({ modifications: { 'rules/scope-guard.md': 'our scope discipline' } }) + '\n');
    assertEq(mergeTemplateFiles({ root }).merged.map((entry) => [entry.path, entry.reason]),
      [[ACTIVE, 'our scope discipline']],
      'mergeActivatedDiffers: the reason registered for the active path is shown with the merge');
    clean(root);

    const clash = buildActivated({ base: conflictBase, local: conflictLocal, template: conflictTemplate, baselineHash: sha(conflictBase) });
    writeRel(clash.root, '.claude/template-modifications.json', JSON.stringify({ modifications: { 'rules/scope-guard.md': 'our scope discipline' } }) + '\n');
    assertEq(mergeTemplateFiles({ root: clash.root }).conflicted.map((entry) => [entry.path, entry.reason]),
      [[ACTIVE, 'our scope discipline']],
      'mergeActivatedDiffers: and with a conflict');
    clean(clash.root);
  }

  // Only kind differs merges. An activated rule that is `updated` — the
  // workspace never edited it — belongs to the batch, and one that is
  // `localOnly` to nobody: neither reaches the merge.
  for (const [kind, sides] of [
    ['updated', { local: cleanBase, base: cleanBase, template: cleanTemplate }],
    ['localOnly', { local: cleanLocal, base: cleanBase, template: cleanBase }],
    ['identical', { local: cleanTemplate, base: cleanBase, template: cleanTemplate }],
  ]) {
    const { root } = buildActivated(sides);
    const result = mergeTemplateFiles({ root });
    assertEq([result.merged, result.conflicted, result.noBase], [[], [], []],
      `mergeActivatedDiffers: an activated rule of kind ${kind} is not merged`);
    clean(root);
  }

  // The three shapes merge side by side, each from its own sides and each
  // reported once, under its own path: a file in place, one that moved into
  // the plugin, and an activated rule.
  {
    const PLUGIN = '.claude/skills/ulysses';
    const OLD = '.claude/skills/handoff/SKILL.md';
    const NEW = `${PLUGIN}/skills/handoff/SKILL.md`;
    const { root, payload } = buildActivated({});
    writeRel(root, CLEAN, cleanLocal);
    writeRel(payload, CLEAN, cleanTemplate);
    writeRel(join(payload, TEMPLATE_BASE_DIR), CLEAN, cleanBase);
    writeRel(root, OLD, cleanLocal);
    writeRel(payload, NEW, cleanTemplate);
    writeRel(join(payload, TEMPLATE_BASE_DIR), OLD, cleanBase);
    const baseline = JSON.parse(readFileSync(at(root, '.claude/.template-baseline.json'), 'utf8'));
    baseline.files = { ...baseline.files, [CLEAN]: sha(cleanBase), [OLD]: sha(cleanBase) };
    writeRel(root, '.claude/.template-baseline.json', JSON.stringify(baseline) + '\n');

    const result = mergeTemplateFiles({ root });
    assertEq(result.merged.map((entry) => entry.path), [CLEAN, NEW, ACTIVE],
      'mergeActivatedDiffers: a file in place, a moved file and an activated rule each merge once, in that order');
    for (const path of [CLEAN, NEW, ACTIVE]) {
      assertEq(readFileSync(at(join(payload, MERGED_DIR), path), 'utf8'),
        'local top\nline1\nline2\nline3\ntemplate bottom\n',
        `mergeActivatedDiffers: ${path} keeps both sides`);
    }
    assertEq([result.conflicted, result.noBase, result.errors], [[], [], []], 'mergeActivatedDiffers: nothing else is reported');
    clean(root);
  }
}

// 11. mergeActivatedDiffers against an older baseline — one written before
//     activated rules were tracked. Its .skip entry is the hash of the last
//     payload, not of the active file, so it vouches for nothing; a staged
//     base that hashes to it is still no ancestor. The rule reports noBase
//     and nothing is merged: the skill asks two ways, and the operator sees
//     the template's version instead of a merge that would keep a fix the
//     workspace missed out of it.
{
  const { root, payload } = buildActivated({ tracked: false });
  const result = mergeTemplateFiles({ root });
  assertEq(result.noBase, [ACTIVE], 'mergeActivatedUntracked: a rule under an older baseline reports noBase');
  assertEq([result.merged, result.conflicted, result.errors], [[], [], []],
    'mergeActivatedUntracked: nothing is merged, and nothing else is reported');
  assertEq(result.templateBase, join(payload, TEMPLATE_BASE_DIR),
    'mergeActivatedUntracked: though a base is staged, and hashes to the entry that is not believed');
  assertTrue(!existsSync(join(payload, MERGED_DIR)), 'mergeActivatedUntracked: no merged text is written');
  assertEq(readFileSync(at(root, ACTIVE), 'utf8'), cleanLocal, 'mergeActivatedUntracked: the workspace file is untouched');
  clean(root);

  // --files does not force it.
  const forced = buildActivated({ tracked: false });
  assertEq(mergeTemplateFiles({ root: forced.root, files: ACTIVE }).noBase, [ACTIVE],
    'mergeActivatedUntracked: naming the rule in --files changes nothing');
  clean(forced.root);
}

// 12. mergeActivatedDiffers for a rule the template demoted from mandatory
//     to optional. While it was mandatory the rule shipped as a .md, so the
//     installed version staged that .md as the base and the workspace's
//     baseline — marked or not — records it at the active path; there is no
//     .skip entry. An in-place entry is trustworthy in any baseline, so the
//     merge reads the base at the active path and checks it against that
//     entry, and reports under the active path as for any activated rule.
{
  // A workspace holding `local` at the active path, a payload shipping
  // `template` as the .skip, the base staged at the ACTIVE path unless null,
  // and a baseline recording `baselineHash` for the active path — with the
  // mark when `tracked`.
  function buildDemoted({
    base = cleanBase, local = cleanLocal, template = cleanTemplate,
    baselineHash = sha(base ?? ''), tracked = false,
  }) {
    const root = mkdtempSync(join(tmpdir(), 'template-merge-demoted-'));
    const payload = join(root, '.workspace-update');
    writeRel(root, ACTIVE, local);
    writeRel(payload, SKIP, template);
    if (base !== null) writeRel(join(payload, TEMPLATE_BASE_DIR), ACTIVE, base);
    writeRel(root, '.claude/.template-baseline.json', JSON.stringify({
      templateVersion: '0.22.0',
      ...(tracked ? { activatedRules: 'tracked' } : {}),
      files: { [ACTIVE]: baselineHash },
    }, null, 2) + '\n');
    return { root, payload };
  }

  // An edited rule merges cleanly against the base at the active path, from
  // an older baseline and from a marked one alike.
  for (const tracked of [false, true]) {
    const { root, payload } = buildDemoted({ tracked });
    const result = mergeTemplateFiles({ root });
    assertEq(result.merged, [{ path: ACTIVE, conflicts: 0, out: at(join(payload, MERGED_DIR), ACTIVE) }],
      `mergeActivatedDemoted: an edited demoted rule merges (baseline ${tracked ? 'marked' : 'unmarked'})`);
    assertEq(readFileSync(at(join(payload, MERGED_DIR), ACTIVE), 'utf8'),
      'local top\nline1\nline2\nline3\ntemplate bottom\n',
      'mergeActivatedDemoted: both sides are kept');
    assertTrue(!existsSync(at(join(payload, MERGED_DIR), SKIP)),
      'mergeActivatedDemoted: nothing is written under the .skip path');
    assertEq(readFileSync(at(root, ACTIVE), 'utf8'), cleanLocal, 'mergeActivatedDemoted: the workspace file is untouched');
    assertEq([result.conflicted, result.noBase, result.errors], [[], [], []], 'mergeActivatedDemoted: nothing else is reported');
    clean(root);
  }

  // A real conflict is reported the same way.
  {
    const { root, payload } = buildDemoted({
      base: conflictBase, local: conflictLocal, template: conflictTemplate, baselineHash: sha(conflictBase),
    });
    const result = mergeTemplateFiles({ root });
    assertEq(result.conflicted.map((entry) => [entry.path, entry.conflicts]), [[ACTIVE, 1]],
      'mergeActivatedDemoted: a conflicting demoted rule is reported as conflicted, with its count');
    assertTrue(readFileSync(at(join(payload, MERGED_DIR), ACTIVE), 'utf8').includes('<<<<<<< local'),
      'mergeActivatedDemoted: the conflict output marks the sides');
    clean(root);
  }

  // The base at the active path is checked against the active path's entry:
  // one whose hash that entry disproves is no base.
  {
    const disproved = buildDemoted({ baselineHash: sha('tampered\n') });
    const result = mergeTemplateFiles({ root: disproved.root });
    assertEq(result.noBase, [ACTIVE], 'mergeActivatedDemoted: a base the in-place entry disproves is no base');
    assertEq([result.merged, result.conflicted], [[], []], 'mergeActivatedDemoted: and nothing is merged against it');
    clean(disproved.root);
  }

  // A base staged only at the .skip path is not the rule's base — the entry
  // is the active path's — and with both staged it is the active path's that
  // is read, whatever the .skip's holds.
  {
    const misplaced = buildDemoted({ base: null });
    writeRel(join(misplaced.payload, TEMPLATE_BASE_DIR), SKIP, cleanBase);
    assertEq(mergeTemplateFiles({ root: misplaced.root }).noBase, [ACTIVE],
      'mergeActivatedDemoted: a base staged at the .skip path alone is no base for a demoted rule');
    clean(misplaced.root);

    const both = buildDemoted({});
    writeRel(join(both.payload, TEMPLATE_BASE_DIR), SKIP, 'a base that is not the rule\'s\n');
    const result = mergeTemplateFiles({ root: both.root });
    assertEq(result.merged.map((entry) => entry.path), [ACTIVE],
      'mergeActivatedDemoted: with a base staged at both paths, the active path\'s is the one merged against');
    assertEq(readFileSync(at(join(both.payload, MERGED_DIR), ACTIVE), 'utf8'),
      'local top\nline1\nline2\nline3\ntemplate bottom\n',
      'mergeActivatedDemoted: merged cleanly, so against the base that hashes to the entry');
    clean(both.root);
  }
}

// 13. mergeActivatedDiffers for a pair — an active rule with its .skip still
//     installed beside it (gh:309). The rule is classified by its active
//     file, and so is its ancestor: the .skip entry of a marked baseline
//     vouches for the pair only while the active file is exactly what it
//     records. Otherwise the rule has none, and a staged base that hashes to
//     that entry is still no ancestor — the rule reports noBase, though the
//     .skip beside it holds the very bytes staged. A demoted rule's in-place
//     entry counts as it always did, with a .skip beside the rule or without.
{
  // The baseline records the staged base's hash for the .skip, and the .skip
  // beside the rule holds the same bytes: for an active file that is not
  // what the entry records, still no ancestor, and nothing merges.
  {
    const { root, payload } = buildActivated({});
    writeRel(root, SKIP, cleanBase);
    const result = mergeTemplateFiles({ root });
    assertEq([result.noBase, result.merged, result.conflicted, result.errors], [[ACTIVE], [], [], []],
      'mergeActivatedPair: a pair of kind differs is noBase, though the staged base hashes to the entry');
    assertEq(result.templateBase, join(payload, TEMPLATE_BASE_DIR), 'mergeActivatedPair: though a base is staged');
    assertTrue(!existsSync(join(payload, MERGED_DIR)), 'mergeActivatedPair: no merged text is written');
    assertEq(readFileSync(at(root, ACTIVE), 'utf8'), cleanLocal, 'mergeActivatedPair: the workspace file is untouched');
    clean(root);
  }

  // --files does not force it.
  {
    const forced = buildActivated({});
    writeRel(forced.root, SKIP, cleanBase);
    assertEq(mergeTemplateFiles({ root: forced.root, files: ACTIVE }).noBase, [ACTIVE],
      'mergeActivatedPair: naming the rule in --files changes nothing');
    clean(forced.root);
  }

  // A demoted rule: the base is staged at the active path and checked
  // against the in-place entry there (12). A .skip beside the rule changes
  // none of that — from an older baseline and from a marked one alike.
  for (const tracked of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), 'template-merge-pair-demoted-'));
    const payload = join(root, '.workspace-update');
    writeRel(root, ACTIVE, cleanLocal);
    writeRel(root, SKIP, cleanBase);
    writeRel(payload, SKIP, cleanTemplate);
    writeRel(join(payload, TEMPLATE_BASE_DIR), ACTIVE, cleanBase);
    writeRel(root, '.claude/.template-baseline.json', JSON.stringify({
      templateVersion: '0.22.0',
      ...(tracked ? { activatedRules: 'tracked' } : {}),
      files: { [ACTIVE]: sha(cleanBase) },
    }, null, 2) + '\n');
    const result = mergeTemplateFiles({ root });
    assertEq(result.merged, [{ path: ACTIVE, conflicts: 0, out: at(join(payload, MERGED_DIR), ACTIVE) }],
      `mergeActivatedPair: a demoted rule's in-place entry still merges with a .skip beside the rule (baseline ${tracked ? 'marked' : 'unmarked'})`);
    assertEq([result.conflicted, result.noBase, result.errors], [[], [], []], 'mergeActivatedPair: nothing else is reported');
    assertTrue(!existsSync(at(join(payload, MERGED_DIR), SKIP)), 'mergeActivatedPair: nothing is written under the .skip path');
    clean(root);
  }
}

if (failed > 0) {
  console.error(`${failed} check(s) failed, ${passed} passed`);
  process.exit(1);
}
console.log(`${passed} checks passed`);
