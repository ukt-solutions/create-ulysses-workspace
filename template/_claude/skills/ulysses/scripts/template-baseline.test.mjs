#!/usr/bin/env node
// Unit tests for template-baseline.mjs
// Run: node template/_claude/skills/ulysses/scripts/template-baseline.test.mjs
import {
  buildBaseline, writeBaseline, readBaseline, readBaselineFile, hashBytes,
  activatedRuleBase,
  LIVE_PAIRS, INERT_PAIRS, BASELINE_PATH, RECONSTRUCTED_BASELINE_NAME,
} from './template-baseline.mjs';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

function setupPayload(root) {
  const payload = join(root, '.workspace-update');
  mkdirSync(join(payload, '.claude', 'skills', 'demo'), { recursive: true });
  mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(payload, '.claude', 'skills', 'demo', 'SKILL.md'), '# Demo\n');
  writeFileSync(join(payload, '.claude', 'rules', 'core.md'), 'Core.\n');
  writeFileSync(join(payload, '.claude', 'settings.json'), '{}\n');
  writeFileSync(join(payload, '.mcp.json'), '{"mcpServers":{}}\n');
  writeFileSync(join(payload, '.claudeignore'), 'scratch/\n');
  return payload;
}

console.log('# template-baseline');

// 1. buildBaseline hashes every verbatim root, sorted, version from manifest
{
  const root = mkdtempSync(join(tmpdir(), 'baseline-test-'));
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.manifest.json'), JSON.stringify({ templateVersion: '9.9.9' }) + '\n');

  const baseline = buildBaseline(payload);
  assertEq(baseline.templateVersion, '9.9.9', 'version read from the payload manifest');
  assertEq(Object.keys(baseline.files), [
    '.claude/rules/core.md',
    '.claude/settings.json',
    '.claude/skills/demo/SKILL.md',
    '.claudeignore',
    '.mcp.json',
  ], 'covers .claude/** plus .mcp.json and .claudeignore, keys sorted');
  assertEq(baseline.files['.claude/rules/core.md'], sha('Core.\n'), 'hash is sha256 of the payload content');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 2. tests and machine-local files are never baselined; worktrees/ never walked
{
  const root = mkdtempSync(join(tmpdir(), 'baseline-test-'));
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'demo.test.mjs'), '// test\n');
  writeFileSync(join(payload, '.claude', 'settings.local.json'), '{"workspace":{}}\n');
  writeFileSync(join(payload, '.claude', '.active-session.json'), '{}\n');
  mkdirSync(join(payload, '.claude', 'worktrees', 'fix-x'), { recursive: true });
  writeFileSync(join(payload, '.claude', 'worktrees', 'fix-x', 'CLAUDE.md'), 'nested\n');

  const baseline = buildBaseline(payload, { version: '1.0.0' });
  assertTrue(!('demo.test.mjs' in baseline.files) && !('.claude/demo.test.mjs' in baseline.files),
    '*.test.mjs is excluded');
  assertTrue(!('.claude/settings.local.json' in baseline.files), 'settings.local.json is excluded');
  assertTrue(!('.claude/.active-session.json' in baseline.files), '.active-session.json is excluded');
  assertTrue(Object.keys(baseline.files).every((k) => !k.includes('worktrees')), '.claude/worktrees/ is never walked');
  assertEq(baseline.templateVersion, '1.0.0', 'explicit version overrides the manifest');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 3. inert pairs: the template tree's _claude//_mcp.json map to installed keys
{
  const root = mkdtempSync(join(tmpdir(), 'baseline-test-'));
  const tmpl = join(root, 'template');
  mkdirSync(join(tmpl, '_claude', 'scripts'), { recursive: true });
  writeFileSync(join(tmpl, '_claude', 'scripts', 'helper.mjs'), '// x\n');
  writeFileSync(join(tmpl, '_mcp.json'), '{"mcpServers":{}}\n');
  writeFileSync(join(tmpl, '.claudeignore'), 'scratch/\n');

  const baseline = buildBaseline(tmpl, { pairs: INERT_PAIRS, version: '2.0.0' });
  assertEq(Object.keys(baseline.files), [
    '.claude/scripts/helper.mjs',
    '.claudeignore',
    '.mcp.json',
  ], 'inert source names map to installed keys');
  assertEq(baseline.templateVersion, '2.0.0', 'version passed explicitly without a manifest');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 4. write/read round-trip; absent or corrupt baseline reads as null
{
  const root = mkdtempSync(join(tmpdir(), 'baseline-test-'));
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.manifest.json'), JSON.stringify({ templateVersion: '3.0.0' }) + '\n');

  assertTrue(readBaseline(root) === null, 'no baseline yet reads as null');
  const written = writeBaseline(root, payload);
  assertEq(written.templateVersion, '3.0.0', 'writeBaseline returns the written object');
  const raw = JSON.parse(readFileSync(join(root, BASELINE_PATH), 'utf8'));
  assertEq(raw, written, 'on-disk JSON matches the returned baseline');
  const reread = readBaseline(root);
  assertEq(reread.files['.mcp.json'], sha('{"mcpServers":{}}\n'), 'readBaseline round-trips hashes');

  writeFileSync(join(root, BASELINE_PATH), '{ not json\n');
  assertTrue(readBaseline(root) === null, 'corrupt baseline reads as null, not a crash');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 4b. readBaselineFile reads any baseline path — the payload's reconstructed
//     copy included — surfacing the `reconstructed` flag and treating absent
//     or unparseable files exactly like readBaseline does (gh:186).
{
  assertEq(RECONSTRUCTED_BASELINE_NAME, '.template-baseline.reconstructed.json',
    'the reconstructed baseline rides inside the payload');
  const dir = mkdtempSync(join(tmpdir(), 'baseline-file-'));
  try {
    const file = join(dir, RECONSTRUCTED_BASELINE_NAME);
    assertTrue(readBaselineFile(file) === null, 'an absent file reads as null');
    writeFileSync(file, JSON.stringify({
      templateVersion: '0.15.0',
      reconstructed: true,
      files: { '.claudeignore': sha('x/\n') },
    }) + '\n');
    const parsed = readBaselineFile(file);
    assertEq(parsed.templateVersion, '0.15.0', 'an explicit path parses');
    assertEq(parsed.reconstructed, true, 'the reconstructed flag survives parsing');
    writeFileSync(file, '[]\n');
    assertTrue(readBaselineFile(file) === null, 'a baseline without a files object reads as null');
    writeFileSync(file, '{ broken\n');
    assertTrue(readBaselineFile(file) === null, 'an unparseable file reads as null, not a crash');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 5. the baseline's own path and LIVE_PAIRS default
{
  assertEq(BASELINE_PATH, '.claude/.template-baseline.json', 'baseline lives under .claude/');
  assertEq(LIVE_PAIRS.map((p) => p[0]), ['.claude', '.mcp.json', '.claudeignore'], 'live pairs cover the verbatim roots');
}

// 6. hashBytes: text hashes with CRLF normalized (an autocrlf checkout reads
//    identical to the LF payload), binary files hash byte-exact
{
  const lf = Buffer.from('line\nline\n', 'utf8');
  const crlf = Buffer.from('line\r\nline\r\n', 'utf8');
  const binary = Buffer.from([0x00, 0x0d, 0x0a, 0x01, 0x0d, 0x0a, 0x00]);

  assertEq(hashBytes(lf), hashBytes(crlf), 'text content hashes equal across line endings');
  assertEq(hashBytes(lf), sha('line\nline\n'), 'LF text hashes as plain sha256');
  assertEq(hashBytes(binary), createHash('sha256').update(binary).digest('hex'),
    'a NUL-containing buffer hashes byte-exact — its CRLFs are NOT normalized');
}

// 7. writeBaseline refuses empty sources: a missing payload dir or one that
//    yields zero verbatim files throws instead of writing {files:{}}
{
  const root = mkdtempSync(join(tmpdir(), 'baseline-test-'));
  const missing = join(root, 'no-such-payload');
  let threw = null;
  try { writeBaseline(root, missing); } catch (e) { threw = e; }
  assertTrue(threw !== null, 'missing payload dir throws');
  assertTrue(threw.message.includes('refusing to write an empty baseline'), 'error explains the refusal');

  const empty = mkdtempSync(join(tmpdir(), 'baseline-test-'));
  mkdirSync(join(empty, 'unrelated'), { recursive: true });
  writeFileSync(join(empty, 'unrelated', 'notes.md'), 'not a verbatim root\n');
  threw = null;
  try { writeBaseline(root, empty); } catch (e) { threw = e; }
  assertTrue(threw !== null, 'a payload with zero verbatim files throws');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8. the refusal also protects an existing baseline: a good baseline survives
//    a failed rewrite untouched
{
  const root = mkdtempSync(join(tmpdir(), 'baseline-test-'));
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.manifest.json'), JSON.stringify({ templateVersion: '3.0.0' }) + '\n');
  writeBaseline(root, payload);
  const good = readFileSync(join(root, BASELINE_PATH), 'utf8');

  const empty = mkdtempSync(join(tmpdir(), 'baseline-test-'));
  let threw = null;
  try { writeBaseline(root, empty); } catch (e) { threw = e; }
  assertTrue(threw !== null, 'empty rewrite throws');
  assertEq(readFileSync(join(root, BASELINE_PATH), 'utf8'), good, 'the existing baseline is not clobbered');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 9. unapplied updates keep the old entry: a file the workspace still holds at
//    the old baseline content while the payload ships new bytes stays marked
//    as `updated` for the next run; an actually-kept local edit records the
//    payload hash as before
{
  const root = mkdtempSync(join(tmpdir(), 'baseline-test-'));
  const payload = join(root, '.workspace-update');
  mkdirSync(join(payload, '.claude', 'hooks'), { recursive: true });
  mkdirSync(join(root, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(payload, '.claude', 'hooks', 'a.mjs'), '// v2\n'); // declined: ws keeps v1
  writeFileSync(join(payload, '.claude', 'hooks', 'b.mjs'), '// v2\n'); // kept local edit: ws is neither
  writeFileSync(join(payload, '.claude', 'hooks', 'c.mjs'), '// v2\n'); // applied: ws == payload
  writeFileSync(join(root, '.claude', 'hooks', 'a.mjs'), '// v1\n');
  writeFileSync(join(root, '.claude', 'hooks', 'b.mjs'), '// mine\n');
  writeFileSync(join(root, '.claude', 'hooks', 'c.mjs'), '// v2\n');
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.20.0',
    files: {
      '.claude/hooks/a.mjs': sha('// v1\n'),
      '.claude/hooks/b.mjs': sha('// v1\n'),
      '.claude/hooks/c.mjs': sha('// v1\n'),
    },
  }) + '\n');

  const written = writeBaseline(root, payload, { version: '0.21.0' });
  assertEq(written.files['.claude/hooks/a.mjs'], sha('// v1\n'),
    'an unapplied update keeps the OLD hash so it re-presents as updated');
  assertEq(written.files['.claude/hooks/b.mjs'], sha('// v2\n'),
    'a kept local edit records the payload hash');
  assertEq(written.files['.claude/hooks/c.mjs'], sha('// v2\n'),
    'an applied file records the payload hash');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}


// 10. baselineCarriesDeclinedMovedEntry — a file that moved into the plugin
//     kept its old entry under the path it had before, so that is where a
//     declined update is recognised: the workspace's copy, now at the plugin
//     path, still holds the old baseline's content, and the entry stays the
//     old hash for the file to present as `updated` again. An applied file
//     and a kept local edit record the payload hash as before.
{
  const OLD = '.claude/scripts/x.mjs';
  const NEW = '.claude/skills/ulysses/scripts/x.mjs';
  function build(installed) {
    const root = mkdtempSync(join(tmpdir(), 'baseline-moved-'));
    const payload = join(root, '.workspace-update');
    mkdirSync(join(payload, '.claude', 'skills', 'ulysses', 'scripts'), { recursive: true });
    writeFileSync(join(payload, NEW), '// v2\n');
    writeFileSync(join(payload, '.manifest.json'), JSON.stringify({ templateVersion: '0.30.0' }) + '\n');
    mkdirSync(join(root, '.claude', 'skills', 'ulysses', 'scripts'), { recursive: true });
    writeFileSync(join(root, NEW), installed);
    // The previous baseline is a 0.29 one: it knows the file at the old path.
    writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
      templateVersion: '0.29.0',
      files: { [OLD]: sha('// v1\n') },
    }) + '\n');
    return root;
  }

  const declined = build('// v1\n');
  const kept = writeBaseline(declined, join(declined, '.workspace-update'), { version: '0.30.0' });
  assertEq(kept.files[NEW], sha('// v1\n'),
    'a declined update of a moved file keeps the OLD hash under the plugin path, read from the old path\'s entry');
  assertEq(kept.files[OLD], undefined, 'and nothing is recorded at the old path');
  rmSync(declined, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  const edited = build('// mine\n');
  assertEq(writeBaseline(edited, join(edited, '.workspace-update'), { version: '0.30.0' }).files[NEW], sha('// v2\n'),
    'a kept local edit of a moved file records the payload hash');
  rmSync(edited, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  const applied = build('// v2\n');
  assertEq(writeBaseline(applied, join(applied, '.workspace-update'), { version: '0.30.0' }).files[NEW], sha('// v2\n'),
    'an applied file records the payload hash');
  rmSync(applied, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 11. baselineCarriesDeclinedActivatedEntry — an optional rule a workspace
//     activated is installed under its active name, while the baseline
//     records it under the .skip the payload ships. A declined update is
//     recognised where the rule is: the active file still holds the old
//     entry's content, so the .skip entry stays the old hash, for the rule
//     to present as `updated` again. An applied update and a kept local
//     edit record the payload hash, as they do for any other file. The
//     previous baseline here carries the mark of one that tracks activated
//     rules (test 12); without it the old entry is not trusted (test 13).
{
  const ACTIVE = '.claude/rules/optional.md';
  const SKIP = `${ACTIVE}.skip`;
  const V1 = '# optional v1\n';
  const V2 = '# optional v2\n';
  // A workspace whose previous baseline recorded the v1 .skip, a payload
  // shipping the v2 one, and `active` installed under the active name.
  function build(active) {
    const root = mkdtempSync(join(tmpdir(), 'baseline-activated-'));
    const payload = join(root, '.workspace-update');
    mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(payload, SKIP), V2);
    writeFileSync(join(payload, '.manifest.json'), JSON.stringify({ templateVersion: '0.23.0' }) + '\n');
    if (active !== null) writeFileSync(join(root, ACTIVE), active);
    writeFileSync(join(root, '.claude/.template-baseline.json'), JSON.stringify({
      templateVersion: '0.22.0',
      activatedRules: 'tracked',
      files: { [SKIP]: sha(V1) },
    }) + '\n');
    return { root, payload };
  }
  const clean = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // Declined: the active file still holds the previous entry's content.
  {
    const { root, payload } = build(V1);
    const written = writeBaseline(root, payload);
    assertEq(written.files[SKIP], sha(V1), 'a declined update of an activated rule keeps the OLD .skip entry');
    assertEq(written.files[ACTIVE], undefined,
      'and nothing is recorded under the active path — the baseline names what the payload ships');
    assertEq(Object.keys(written.files), [SKIP], 'the .skip entry is the only one the rule has');
    clean(root);
  }

  // Applied: the payload's .skip was written to the active path.
  {
    const { root, payload } = build(V2);
    assertEq(writeBaseline(root, payload).files[SKIP], sha(V2), 'an applied update of an activated rule records the new hash');
    clean(root);
  }

  // Kept local edit: the active file is neither the old entry nor the payload.
  {
    const { root, payload } = build(`${V1}# ours\n`);
    assertEq(writeBaseline(root, payload).files[SKIP], sha(V2), 'a kept local edit of an activated rule records the payload hash');
    clean(root);
  }

  // A CRLF checkout of the declined rule is still the old entry's content.
  {
    const { root, payload } = build(V1.replace(/\n/g, '\r\n'));
    assertEq(writeBaseline(root, payload).files[SKIP], sha(V1), 'a CRLF active file holding the old content keeps the OLD entry');
    clean(root);
  }

  // A rule installed nowhere — neither the .skip nor the active file, as
  // after declining it at install time — records the payload hash, as any
  // missing file does.
  {
    const { root, payload } = build(null);
    assertEq(writeBaseline(root, payload).files[SKIP], sha(V2), 'a rule installed nowhere records the payload hash');
    clean(root);
  }

  // The .skip installed beside an active copy is the workspace's to delete,
  // and has no say in the entry: the rule is activated all the same
  // (gh:309, test 15), and the active file is what is held against it. A
  // kept local edit records the payload hash, the .skip beside it at the old
  // content or at the payload's; an untouched rule that declined the update
  // keeps the old entry, though the .skip beside it already holds the new
  // content.
  {
    for (const [stray, label] of [[V1, 'the old content'], [V2, 'the payload\'s content']]) {
      const { root, payload } = build(`${V1}# ours\n`);
      writeFileSync(join(root, SKIP), stray);
      assertEq(writeBaseline(root, payload).files[SKIP], sha(V2),
        `a .skip still installed beside an edited rule keeps nothing: the payload hash is recorded, the .skip at ${label}`);
      clean(root);
    }

    const declined = build(V1);
    writeFileSync(join(declined.root, SKIP), V2);
    assertEq(writeBaseline(declined.root, declined.payload).files[SKIP], sha(V1),
      'a declined update of the active rule keeps the OLD entry, the .skip beside it at the payload\'s content');
    clean(declined.root);
  }

  // A .md.skip outside the rules folder is an ordinary file: only the path
  // the payload ships is looked at.
  {
    const root = mkdtempSync(join(tmpdir(), 'baseline-skip-'));
    const payload = join(root, '.workspace-update');
    const DOC = '.claude/skills/demo/notes.md.skip';
    mkdirSync(join(payload, '.claude', 'skills', 'demo'), { recursive: true });
    mkdirSync(join(root, '.claude', 'skills', 'demo'), { recursive: true });
    writeFileSync(join(payload, DOC), 'v2\n');
    writeFileSync(join(root, '.claude', 'skills', 'demo', 'notes.md'), 'v1\n');
    writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
      templateVersion: '0.22.0',
      files: { [DOC]: sha('v1\n') },
    }) + '\n');
    assertEq(writeBaseline(root, payload).files[DOC], sha('v2\n'),
      'a .md.skip outside the rules folder has no active twin to consult — the payload hash is recorded');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 12. activatedRulesTracked — the mark of a baseline that tracks activated
//     rules. Before it, the writer looked for a rule at the path the payload
//     ships it under, the .skip, found nothing in a workspace that had
//     activated it, and recorded the payload's hash: an older baseline's
//     .skip entry is the hash of the last payload, whatever the active file
//     holds. A baseline built from now on says with activatedRules:
//     "tracked" that its .skip entries were kept with the active file in
//     mind. Every way of building one says it — the payload's live names and
//     the template tree's inert ones alike, which is what the writer and the
//     reconstruction and the scaffold all go through — and the file written
//     carries it, and reading the file back carries it through. Only that
//     value is the mark: a baseline without the field, or with another
//     value, is an older one.
{
  const root = mkdtempSync(join(tmpdir(), 'baseline-mark-'));
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'rules', 'optional.md.skip'), '# Optional\n');

  const built = buildBaseline(payload);
  assertEq(built.activatedRules, 'tracked', 'buildBaseline marks the baseline as tracking activated rules');
  assertEq(Object.keys(built).sort(), ['activatedRules', 'files', 'templateVersion'],
    'the mark is a field of the baseline itself, beside the version and the files');
  assertEq(built.files['.claude/rules/optional.md.skip'], sha('# Optional\n'),
    'and the .skip the template ships is recorded like any other file');

  const tmpl = join(root, 'template');
  mkdirSync(join(tmpl, '_claude', 'rules'), { recursive: true });
  writeFileSync(join(tmpl, '_claude', 'rules', 'optional.md.skip'), '# Optional\n');
  assertEq(buildBaseline(tmpl, { pairs: INERT_PAIRS, version: '1.0.0' }).activatedRules, 'tracked',
    'the template tree\'s inert-pair form — what scaffolding writes — is marked too');

  const written = writeBaseline(root, payload, { version: '1.0.0' });
  assertEq(written.activatedRules, 'tracked', 'writeBaseline returns a marked baseline');
  assertEq(JSON.parse(readFileSync(join(root, BASELINE_PATH), 'utf8')).activatedRules, 'tracked',
    'and the file it writes carries the mark');
  assertEq(readBaseline(root).activatedRules, 'tracked', 'readBaseline carries the mark through');

  const file = join(root, 'older-baseline.json');
  writeFileSync(file, JSON.stringify({ templateVersion: '0.22.0', files: { '.claudeignore': sha('x/\n') } }) + '\n');
  assertEq(readBaselineFile(file).activatedRules, null,
    'a baseline without the field — one written before the mark — reads as not marked');
  writeFileSync(file, JSON.stringify({ templateVersion: '0.22.0', activatedRules: 'yes', files: {} }) + '\n');
  assertEq(readBaselineFile(file).activatedRules, null, 'and so does one whose value is not the mark');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 13. baselineDistrustsUntrackedSkipEntry — the previous baseline is an
//     older one, without the mark. Its .skip entry was recorded without a
//     look at the active file, so it is no evidence of what the workspace
//     holds, and a hash match with it is not taken for a declined update:
//     the payload hash is recorded. That reads as a local edit next time
//     only because the operator was asked about the rule in this update and
//     kept their version. The baseline written carries the mark, so the rule
//     is tracked from then on.
{
  const ACTIVE = '.claude/rules/optional.md';
  const SKIP = `${ACTIVE}.skip`;
  const V1 = '# optional v1\n';
  const V2 = '# optional v2\n';
  // An older workspace: the baseline on disk predates the mark and says v1
  // for the .skip; the payload ships v2.
  function build(active) {
    const root = mkdtempSync(join(tmpdir(), 'baseline-untracked-'));
    const payload = join(root, '.workspace-update');
    mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(payload, SKIP), V2);
    if (active !== null) writeFileSync(join(root, ACTIVE), active);
    writeFileSync(join(root, '.claude/.template-baseline.json'), JSON.stringify({
      templateVersion: '0.22.0',
      files: { [SKIP]: sha(V1) },
    }) + '\n');
    return { root, payload };
  }
  const clean = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // The active file holds exactly the old entry's content — under a marked
  // baseline the sign of a declined update (test 11). From an unmarked one
  // it is no sign: the operator may have taken that version by hand.
  {
    const { root, payload } = build(V1);
    const written = writeBaseline(root, payload);
    assertEq(written.files[SKIP], sha(V2),
      'an unmarked baseline\'s .skip entry is not kept on a hash match — the payload hash is recorded');
    assertEq(written.activatedRules, 'tracked', 'and the baseline written carries the mark');
    clean(root);
  }

  // The workspace that missed an update: the active file holds content
  // older than the old entry claims. The entry describes nothing the
  // workspace has, and is left behind all the same.
  {
    const { root, payload } = build('# optional v0\n');
    const written = writeBaseline(root, payload);
    assertEq(written.files[SKIP], sha(V2), 'a rule behind what the older baseline claims records the payload hash');
    assertEq(written.activatedRules, 'tracked', 'in a baseline that carries the mark');
    clean(root);
  }

  // The template did not change the rule: the old entry already is the
  // payload hash, marked or not, and stays.
  {
    const { root, payload } = build('# optional v0\n');
    writeFileSync(join(payload, SKIP), V1);
    const written = writeBaseline(root, payload);
    assertEq(written.files[SKIP], sha(V1), 'an entry that already equals the payload hash is neither kept nor replaced');
    assertEq(written.activatedRules, 'tracked', 'and the baseline written still carries the mark');
    clean(root);
  }

  // An ordinary file is beyond none of this: its entry was always kept
  // against the file itself, mark or no mark.
  {
    const { root, payload } = build(null);
    mkdirSync(join(payload, '.claude', 'hooks'), { recursive: true });
    mkdirSync(join(root, '.claude', 'hooks'), { recursive: true });
    writeFileSync(join(payload, '.claude', 'hooks', 'a.mjs'), '// v2\n');
    writeFileSync(join(root, '.claude', 'hooks', 'a.mjs'), '// v1\n');
    writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
      templateVersion: '0.22.0',
      files: { [SKIP]: sha(V1), '.claude/hooks/a.mjs': sha('// v1\n') },
    }) + '\n');
    const written = writeBaseline(root, payload);
    assertEq(written.files['.claude/hooks/a.mjs'], sha('// v1\n'),
      'an in-place file declined in an unmarked baseline keeps its OLD entry, as it always did');
    assertEq(written.files[SKIP], sha(V2),
      'and a rule installed nowhere takes the payload hash, mark or no mark');
    clean(root);
  }
}

// 14. baselineCarriesDemotedRule — a rule the template demoted from
//     mandatory to optional. The payload now ships it as a .skip; the older
//     baseline records it at the active path, where the version that
//     shipped it as a mandatory file kept it in place. An in-place entry is
//     trustworthy in any baseline, marked or not, so it is what the active
//     file is held against: an update declined keeps the rule's OLD content
//     — recorded now under the .skip path, where the payload ships it — for
//     the rule to present as `updated` again. An applied update and a kept
//     edit record the payload hash.
{
  const ACTIVE = '.claude/rules/optional.md';
  const SKIP = `${ACTIVE}.skip`;
  const V1 = '# optional v1\n';
  const V2 = '# optional v2\n';
  // A workspace whose baseline records the rule at the active path — the
  // mark alongside it or not — with a payload shipping the v2 .skip and
  // `active` still under the active name.
  function build(active, tracked) {
    const root = mkdtempSync(join(tmpdir(), 'baseline-demoted-'));
    const payload = join(root, '.workspace-update');
    mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(payload, SKIP), V2);
    writeFileSync(join(payload, '.manifest.json'), JSON.stringify({ templateVersion: '0.23.0' }) + '\n');
    if (active !== null) writeFileSync(join(root, ACTIVE), active);
    writeFileSync(join(root, '.claude/.template-baseline.json'), JSON.stringify({
      templateVersion: '0.22.0',
      ...(tracked ? { activatedRules: 'tracked' } : {}),
      files: { [ACTIVE]: sha(V1) },
    }) + '\n');
    return { root, payload };
  }
  const clean = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  for (const tracked of [false, true]) {
    const label = tracked ? 'a marked' : 'an unmarked';

    // Declined: the active file still holds what shipped while the rule was mandatory.
    {
      const { root, payload } = build(V1, tracked);
      const written = writeBaseline(root, payload);
      assertEq(written.files[SKIP], sha(V1),
        `a declined update of a demoted rule keeps the OLD content from ${label} baseline's in-place entry`);
      assertEq(written.files[ACTIVE], undefined,
        'and the rule is recorded where the payload ships it now, nowhere else');
      clean(root);
    }

    // Applied: the payload's .skip was written to the active path.
    {
      const { root, payload } = build(V2, tracked);
      assertEq(writeBaseline(root, payload).files[SKIP], sha(V2),
        `an applied update of a demoted rule records the new hash, from ${label} baseline`);
      clean(root);
    }

    // Kept local edit.
    {
      const { root, payload } = build(`${V1}# ours\n`, tracked);
      assertEq(writeBaseline(root, payload).files[SKIP], sha(V2),
        `a kept local edit of a demoted rule records the payload hash, from ${label} baseline`);
      clean(root);
    }

    // The rule deleted locally: nothing to compare, and nothing carried.
    {
      const { root, payload } = build(null, tracked);
      assertEq(writeBaseline(root, payload).files[SKIP], sha(V2),
        `a demoted rule deleted locally records the payload hash, from ${label} baseline`);
      clean(root);
    }
  }
}

// 15. baselineHoldsPairAgainstActiveRule — an active rule with its .skip
//     still installed beside it (gh:309). The rule is the active file's, and
//     so is its entry: the active file is what is held against the previous
//     entry, and the .skip beside it has no say. The .skip entry of a marked
//     baseline is believed only while the active file is exactly what it
//     records, because the writers of 1.0.0-rc.10 and rc.11 kept a pair's
//     entry against the .skip, not the rule: an update that took the .skip
//     from v1 to v2 recorded v2 with the active file still at v1. A demoted
//     rule's in-place entry was always kept against the active file, and
//     counts as it does without a .skip beside the rule (14). The declined
//     pair, the .skip beside it left behind or already rewritten, is test
//     11's.
{
  const ACTIVE = '.claude/rules/optional.md';
  const SKIP = `${ACTIVE}.skip`;
  const V0 = '# optional v0\n';
  const V1 = '# optional v1\n';
  const V2 = '# optional v2\n';
  const OURS = `${V1}# ours\n`;

  // A baseline recording v1 — for whichever of the rule's entries `entry`
  // names — and carrying the mark unless `tracked` says otherwise.
  const baselineOf = (tracked = true, entry = SKIP) => ({
    templateVersion: '0.22.0',
    ...(tracked ? { activatedRules: 'tracked' } : {}),
    files: { [entry]: sha(V1) },
  });
  const clean = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // activatedRuleBase: the fourth argument is the pair — passed only when
  // the .skip is installed beside the active file — and names the active
  // file by its hash. Without it the entry is believed as it always was.
  {
    const tracked = baselineOf();
    assertEq(activatedRuleBase(tracked, SKIP, ACTIVE), { path: SKIP, hash: sha(V1) },
      'activatedRuleBase: with no pair passed, a marked baseline\'s .skip entry is the rule\'s');
    assertEq(activatedRuleBase(baselineOf(false), SKIP, ACTIVE), null,
      'activatedRuleBase: with no pair passed, an unmarked baseline still vouches for nothing');
    assertEq(activatedRuleBase(tracked, SKIP, ACTIVE, { activeHash: sha(V1) }), { path: SKIP, hash: sha(V1) },
      'activatedRuleBase: for a pair the .skip entry counts while the active file is exactly what it records');
    assertEq(activatedRuleBase(tracked, SKIP, ACTIVE, { activeHash: sha(V0) }), null,
      'activatedRuleBase: a pair whose active file is behind the entry has nothing vouching for it, as under an unmarked baseline');
    assertEq(activatedRuleBase(tracked, SKIP, ACTIVE, { activeHash: sha(OURS) }), null,
      'activatedRuleBase: nor does a pair whose active file was edited');
    assertEq(activatedRuleBase(tracked, SKIP, ACTIVE, { activeHash: sha(V2) }), null,
      'activatedRuleBase: nor one whose active file is ahead of the entry');
    assertEq(activatedRuleBase(baselineOf(false), SKIP, ACTIVE, { activeHash: sha(V1) }), null,
      'activatedRuleBase: an unmarked baseline is no more believed about a pair than about any activated rule');
    for (const marked of [true, false]) {
      assertEq(activatedRuleBase(baselineOf(marked, ACTIVE), SKIP, ACTIVE, { activeHash: sha(OURS) }),
        { path: ACTIVE, hash: sha(V1) },
        `activatedRuleBase: a demoted rule's in-place entry counts for a pair in ${marked ? 'a marked' : 'an unmarked'} baseline, edited or not`);
    }
  }

  // A workspace holding the rule under both names — `active` and `stray` —
  // with a payload shipping the v2 .skip and the baseline `previous`.
  function build({ active, stray, previous }) {
    const root = mkdtempSync(join(tmpdir(), 'baseline-pair-'));
    const payload = join(root, '.workspace-update');
    mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(payload, SKIP), V2);
    writeFileSync(join(root, ACTIVE), active);
    writeFileSync(join(root, SKIP), stray);
    writeFileSync(join(root, '.claude/.template-baseline.json'), JSON.stringify(previous) + '\n');
    return { root, payload };
  }
  const entryAfter = ({ root, payload }) => writeBaseline(root, payload).files[SKIP];

  // Applied: the payload's .skip was written to the active path while the
  // .skip beside it stayed at v1. The entry follows the rule — held against
  // the .skip it would say v1 of a file that holds v2, and the next change
  // would read as an edit made here.
  {
    const pair = build({ active: V2, stray: V1, previous: baselineOf() });
    assertEq(entryAfter(pair), sha(V2), 'a pair whose active rule took the update records the payload hash');
    clean(pair.root);
  }

  // The active file is neither the old entry's nor the payload's: a kept
  // edit, or a rule behind an entry the old writer recorded against the
  // .skip. Nothing is carried in either case.
  for (const [active, label] of [[OURS, 'a kept local edit'], [V0, 'a rule behind the entry']]) {
    const pair = build({ active, stray: V2, previous: baselineOf() });
    assertEq(entryAfter(pair), sha(V2), `${label} of a pair records the payload hash`);
    clean(pair.root);
  }

  // A CRLF checkout of the applied rule is the payload's content.
  {
    const pair = build({ active: V2.replace(/\n/g, '\r\n'), stray: V1, previous: baselineOf() });
    assertEq(entryAfter(pair), sha(V2), 'a CRLF active file holding the payload\'s content records the payload hash');
    clean(pair.root);
  }

  // An older baseline, without the mark: nothing vouches for the rule, pair
  // or no pair, and the baseline written carries the mark.
  {
    const pair = build({ active: V1, stray: V1, previous: baselineOf(false) });
    const written = writeBaseline(pair.root, pair.payload);
    assertEq(written.files[SKIP], sha(V2),
      'from an unmarked baseline nothing is carried for a pair: the payload hash is recorded');
    assertEq(written.activatedRules, 'tracked', 'and the baseline written carries the mark');
    clean(pair.root);
  }

  // A demoted rule with a .skip beside it: the in-place entry is held against
  // the active file, marked or not. Declined, the rule's old content is kept
  // under the .skip path; applied, the payload hash is recorded.
  for (const tracked of [false, true]) {
    const declined = build({ active: V1, stray: V2, previous: baselineOf(tracked, ACTIVE) });
    const written = writeBaseline(declined.root, declined.payload);
    assertEq(written.files[SKIP], sha(V1),
      `a declined demoted rule keeps its OLD content from ${tracked ? 'a marked' : 'an unmarked'} baseline, .skip beside it or not`);
    assertEq(written.files[ACTIVE], undefined, 'and the rule is recorded where the payload ships it, nowhere else');
    clean(declined.root);

    const applied = build({ active: V2, stray: V1, previous: baselineOf(tracked, ACTIVE) });
    assertEq(entryAfter(applied), sha(V2),
      `an applied demoted rule records the payload hash from ${tracked ? 'a marked' : 'an unmarked'} baseline, .skip beside it or not`);
    clean(applied.root);
  }
}

console.log('');
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
