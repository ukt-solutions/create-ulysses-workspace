#!/usr/bin/env node
// Unit tests for classify-update.mjs
// Run: node template/_claude/skills/ulysses/scripts/classify-update.test.mjs
import { classifyUpdate, mergeClaudeMd } from './classify-update.mjs';
// The three-way merge the update applies to a file that differs on both sides.
import { mergeTemplateFiles } from './template-merge.mjs';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  readdirSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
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

function git(root, args) {
  return spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
}

function setupWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'classify-test-'));
  mkdirSync(join(root, '.claude', 'skills', 'kept'), { recursive: true });
  mkdirSync(join(root, '.claude', 'hooks'), { recursive: true });
  return root;
}

function setupPayload(root) {
  const payload = join(root, '.workspace-update');
  mkdirSync(join(payload, '.claude', 'skills', 'new-skill'), { recursive: true });
  mkdirSync(join(payload, '.claude', 'skills', 'kept'), { recursive: true });
  mkdirSync(join(payload, '.claude', 'hooks'), { recursive: true });
  return payload;
}

console.log('# classify-update');

// 1. new / identical / differs across .claude, .mcp.json, .claudeignore
{
  const root = setupWorkspace();
  const payload = setupPayload(root);

  // new: no installed counterpart
  writeFileSync(join(payload, '.claude', 'skills', 'new-skill', 'SKILL.md'), '# New\n');
  // identical: installed file matches the payload byte-for-byte
  writeFileSync(join(payload, '.claude', 'skills', 'kept', 'SKILL.md'), '# Same\n');
  writeFileSync(join(root, '.claude', 'skills', 'kept', 'SKILL.md'), '# Same\n');
  // differs: installed file was locally modified
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template\n');
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// locally modified\n');
  // .claudeignore identical; .mcp.json routes to `config` (test 12), not `new`
  writeFileSync(join(payload, '.mcp.json'), '{"mcpServers":{}}\n');
  writeFileSync(join(payload, '.claudeignore'), 'scratch/\n');
  writeFileSync(join(root, '.claudeignore'), 'scratch/\n');

  const result = classifyUpdate({ root });
  assertEq(result.new, ['.claude/skills/new-skill/SKILL.md'], 'new lists uninstalled files, sorted');
  assertEq(result.identical, ['.claude/skills/kept/SKILL.md', '.claudeignore'], 'identical lists byte-equal files, sorted');
  assertEq(result.differs, ['.claude/hooks/session-start.mjs'], 'differs lists locally modified files');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 2. templates, _gitignore, and the manifest are excluded — they install
//    with substitution or merge, so byte comparison would misclassify them.
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.manifest.json'), '{"action":"upgrade"}\n');
  writeFileSync(join(payload, '_gitignore'), 'repos\n');
  writeFileSync(join(payload, 'CLAUDE.md.tmpl'), '## Workspace: {{project-name}}\n');
  writeFileSync(join(payload, 'workspace.json.tmpl'), '{"workspace":{}}\n');
  // Even when a .tmpl counterpart exists installed-side, it must not be classified.
  writeFileSync(join(root, 'CLAUDE.md'), '## Workspace: my-workspace\n');

  const result = classifyUpdate({ root });
  assertEq(result.new, [], 'no template or metadata file classified as new');
  assertEq(result.identical, [], 'nothing identical');
  assertEq(result.differs, [], 'nothing differs');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 3. missing payload → throws with the payload path named
{
  const root = setupWorkspace();
  let threw = null;
  try {
    classifyUpdate({ root });
  } catch (e) {
    threw = e;
  }
  assertTrue(threw !== null, 'missing payload throws');
  assertTrue(threw.message.includes('.workspace-update'), 'error names the payload path');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 4. CLI from a payload-like nested location honors --root and defaults the
//    payload to <root>/.workspace-update. The script must never derive the
//    workspace root from its own location. The payload carries the sibling
//    script the classifier imports, so copy that alongside it.
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'skills', 'new-skill', 'SKILL.md'), '# New\n');
  // The classifier itself sits inside the payload, as the upgrade ships it.
  const nestedScripts = join(payload, '.claude', 'scripts');
  mkdirSync(nestedScripts, { recursive: true });
  writeFileSync(
    join(nestedScripts, 'classify-update.mjs'),
    readFileSync(join(here, 'classify-update.mjs'), 'utf8'),
  );
  writeFileSync(
    join(nestedScripts, 'plugin-move.mjs'),
    readFileSync(join(here, 'plugin-move.mjs'), 'utf8'),
  );
  writeFileSync(
    join(nestedScripts, 'build-workspace-context.mjs'),
    readFileSync(join(here, 'build-workspace-context.mjs'), 'utf8'),
  );
  writeFileSync(
    join(nestedScripts, 'template-baseline.mjs'),
    readFileSync(join(here, 'template-baseline.mjs'), 'utf8'),
  );
  writeFileSync(
    join(nestedScripts, 'template-modifications.mjs'),
    readFileSync(join(here, 'template-modifications.mjs'), 'utf8'),
  );
  mkdirSync(join(payload, '.claude', 'lib'), { recursive: true });
  for (const f of ['canonical-rule.mjs', 'session-frontmatter.mjs', 'registry-check.mjs', 'require-node.mjs', 'usage.mjs']) {
    writeFileSync(
      join(payload, '.claude', 'lib', f),
      readFileSync(join(here, '..', 'lib', f), 'utf8'),
    );
  }
  const nestedScript = join(nestedScripts, 'classify-update.mjs');

  const r = spawnSync(
    process.execPath,
    [nestedScript, '--root', root],
    { cwd: tmpdir(), encoding: 'utf-8' },
  );
  assertEq(r.status, 0, `CLI exits 0 from nested location (stderr: ${r.stderr.trim().slice(0, 200)})`);
  const parsed = JSON.parse(r.stdout);
  // The nested copies themselves (classifier plus the siblings it imports) are
  // genuinely new to this workspace.
  assertEq(
    parsed.new,
    [
      '.claude/lib/canonical-rule.mjs',
      '.claude/lib/registry-check.mjs',
      '.claude/lib/require-node.mjs',
      '.claude/lib/session-frontmatter.mjs',
      '.claude/lib/usage.mjs',
      '.claude/scripts/build-workspace-context.mjs',
      '.claude/scripts/classify-update.mjs',
      '.claude/scripts/plugin-move.mjs',
      '.claude/scripts/template-baseline.mjs',
      '.claude/scripts/template-modifications.mjs',
      '.claude/skills/new-skill/SKILL.md',
    ],
    'CLI classifies the --root workspace',
  );
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 5. CLI with --payload pointing elsewhere classifies that payload
{
  const root = setupWorkspace();
  const elsewhere = mkdtempSync(join(tmpdir(), 'classify-payload-'));
  mkdirSync(join(elsewhere, '.claude', 'scripts'), { recursive: true });
  writeFileSync(join(elsewhere, '.claude', 'scripts', 'helper.mjs'), '// x\n');

  const r = spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', root, '--payload', elsewhere],
    { cwd: tmpdir(), encoding: 'utf-8' },
  );
  assertEq(r.status, 0, 'CLI exits 0 with explicit --payload');
  const parsed = JSON.parse(r.stdout);
  assertEq(parsed.new, ['.claude/scripts/helper.mjs'], 'explicit payload classified');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(elsewhere, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 6. activated: a .skip rule whose active twin is installed was deliberately
//    activated — reported as activated, never as new, and the active rule is
//    not removed. With no baseline to compare, the entry is of kind differs.
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(payload, '.claude', 'rules', 'optional.md.skip'), '# Optional\n');
  writeFileSync(join(root, '.claude', 'rules', 'optional.md'), '# Optional, activated\n');
  // A still-skipped rule stays an ordinary new file, not activated.
  writeFileSync(join(payload, '.claude', 'rules', 'dormant.md.skip'), '# Dormant\n');

  const result = classifyUpdate({ root });
  assertEq(
    result.activated,
    [{ skip: '.claude/rules/optional.md.skip', active: '.claude/rules/optional.md', kind: 'differs' }],
    'activated pairs the payload .skip with the installed active rule, and names its kind',
  );
  assertTrue(!result.new.includes('.claude/rules/optional.md.skip'), 'activated .skip is not new');
  assertTrue(!result.removed.includes('.claude/rules/optional.md'), 'the active rule is not removed');
  assertEq(result.new, ['.claude/rules/dormant.md.skip'], 'a rule the workspace never had stays new');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 6b. An activated rule is still the template's file, only under another
//     name, so it is classified by its content exactly as it would be in
//     place (gh:306): by the workspace's bytes at the active path, the
//     baseline entry for the .skip path, and the payload's .skip. The kinds
//     are the four an installed file gets, and the entry stays in `activated`
//     alone — in no other list, so nothing ever installs the .skip file and
//     nothing offers the active rule as a removal.
{
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const SKIP = '.claude/rules/optional.md.skip';
  const ACTIVE = '.claude/rules/optional.md';
  const SHIPPED = '# optional v1\n';
  const TEMPLATE_V2 = '# optional v1\n# a line the template added\n';
  const OURS = '# optional v1\n# a line of ours\n';

  // A workspace that activated the rule and holds `active`, with a payload
  // shipping `shipped` under the .skip name. `baseline` is the files object
  // of its baseline, or null for a workspace that has none; `tracked` says
  // whether the baseline carries the mark of one that tracks activated
  // rules (test 6d), as every baseline written from now on does.
  const setupActivated = ({ active, shipped = TEMPLATE_V2, baseline = { [SKIP]: sha(SHIPPED) }, tracked = true }) => {
    const root = setupWorkspace();
    const payload = setupPayload(root);
    mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(payload, '.claude', 'rules', 'optional.md.skip'), shipped);
    writeFileSync(join(root, '.claude', 'rules', 'optional.md'), active);
    if (baseline !== null) {
      writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
        templateVersion: '0.22.0',
        ...(tracked ? { activatedRules: 'tracked' } : {}),
        files: baseline,
      }) + '\n');
    }
    return root;
  };
  const clean = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  // The rule is reported once, as one activated entry of the given kind, and
  // in none of the plain lists — under either of its names.
  const assertActivatedOnly = (result, kind, msg) => {
    assertEq(result.activated, [{ skip: SKIP, active: ACTIVE, kind }], msg);
    const pathOf = (entry) => (typeof entry === 'string' ? entry : entry.file);
    for (const list of ['new', 'identical', 'updated', 'differs', 'localOnly', 'deletedLocally', 'removed']) {
      assertEq(result[list].filter((entry) => [SKIP, ACTIVE].includes(pathOf(entry))), [],
        `${msg} — the rule is in no "${list}" list`);
    }
  };

  // identical: the active file already equals the payload's .skip — applied
  // by hand, or by an update whose baseline was never rewritten — whatever
  // the baseline says.
  {
    const root = setupActivated({ active: TEMPLATE_V2 });
    assertActivatedOnly(classifyUpdate({ root }), 'identical',
      'activatedIdentical: an active file equal to the payload .skip is identical');
    clean(root);
  }

  // updated: untouched since the template shipped it, and the template
  // changed it — the batch kind, as it is for a file in place.
  {
    const root = setupActivated({ active: SHIPPED });
    assertActivatedOnly(classifyUpdate({ root }), 'updated',
      'activatedUpdated: an active file still holding the baseline content is updated');
    clean(root);
  }

  // localOnly: edited here, and the template did not touch it.
  {
    const root = setupActivated({ active: OURS, shipped: SHIPPED });
    assertActivatedOnly(classifyUpdate({ root }), 'localOnly',
      'activatedLocalOnly: an edit to a rule the template did not change is localOnly');
    clean(root);
  }

  // differs: edited here, and changed in the template too.
  {
    const root = setupActivated({ active: OURS });
    assertActivatedOnly(classifyUpdate({ root }), 'differs',
      'activatedDiffers: an edit meeting a template change is differs');
    clean(root);
  }

  // differs with no baseline: a workspace that has no baseline at all, and
  // one whose baseline does not record the .skip. Nothing can be told from
  // anything else, and the rule needs a decision — as every file does on a
  // workspace that predates baselines. Equal content still reads identical.
  {
    const noBaseline = setupActivated({ active: OURS, baseline: null });
    assertActivatedOnly(classifyUpdate({ root: noBaseline }), 'differs',
      'activatedNoBaseline: with no baseline the rule is differs');
    clean(noBaseline);

    const noEntry = setupActivated({ active: OURS, baseline: { '.claudeignore': sha('scratch/\n') } });
    assertActivatedOnly(classifyUpdate({ root: noEntry }), 'differs',
      'activatedNoEntry: with no baseline entry for the .skip the rule is differs');
    clean(noEntry);

    const equal = setupActivated({ active: SHIPPED, shipped: SHIPPED, baseline: null });
    assertActivatedOnly(classifyUpdate({ root: equal }), 'identical',
      'activatedNoBaseline: an active file equal to the payload .skip is identical without a baseline too');
    clean(equal);
  }

  // A CRLF checkout of the active rule is the template's own file, not an
  // edit, as it is for a file in place.
  {
    const root = setupActivated({ active: '# optional v1\r\n# a line the template added\r\n' });
    assertActivatedOnly(classifyUpdate({ root }), 'identical',
      'activatedCrlf: a CRLF active file equal to the payload .skip is identical');
    clean(root);
  }

  // The reason registered for the active path rides along, on any kind; one
  // registered only under the .skip name stands in for it, and where both
  // are registered the active path's is the one shown.
  {
    const root = setupActivated({ active: OURS, shipped: SHIPPED });
    const registry = (modifications) => writeFileSync(
      join(root, '.claude', 'template-modifications.json'),
      JSON.stringify({ modifications }) + '\n',
    );
    registry({ 'rules/optional.md': 'our take on the rule' });
    assertEq(classifyUpdate({ root }).activated,
      [{ skip: SKIP, active: ACTIVE, kind: 'localOnly', reason: 'our take on the rule' }],
      'activatedReason: the reason registered for the active path rides along');
    registry({ 'rules/optional.md.skip': 'registered under the .skip name' });
    assertEq(classifyUpdate({ root }).activated,
      [{ skip: SKIP, active: ACTIVE, kind: 'localOnly', reason: 'registered under the .skip name' }],
      'activatedReason: a reason registered only for the .skip path rides along as the fallback');
    registry({ 'rules/optional.md': 'ours', 'rules/optional.md.skip': 'theirs' });
    assertEq(classifyUpdate({ root }).activated,
      [{ skip: SKIP, active: ACTIVE, kind: 'localOnly', reason: 'ours' }],
      'activatedReason: the active path\'s reason wins over the .skip path\'s');
    assertEq(classifyUpdate({ root }).staleModifications, [],
      'activatedReason: a registration for a rule that still differs from the template is live, not stale');
    clean(root);
  }
}

// 6c. A declined update of an activated rule stays `updated`: the baseline
//     the update writes at its end keeps the OLD .skip entry while the active
//     file still holds that content, so the change is offered again next
//     time. Once the update is applied — the payload's .skip written to the
//     active path — the next baseline records the new hash and the rule reads
//     identical. The baseline the update starts from carries the mark of one
//     that tracks activated rules (6d): against an older one there is
//     nothing to keep (6e).
{
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const SKIP = '.claude/rules/optional.md.skip';
  const ACTIVE = '.claude/rules/optional.md';
  const SHIPPED = '# optional v1\n';
  const TEMPLATE_V2 = '# optional v1\n# a line the template added\n';
  const root = setupWorkspace();
  const payload = setupPayload(root);
  mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(payload, '.claude', 'rules', 'optional.md.skip'), TEMPLATE_V2);
  writeFileSync(join(root, '.claude', 'rules', 'optional.md'), SHIPPED);
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.22.0',
    activatedRules: 'tracked',
    files: { [SKIP]: sha(SHIPPED) },
  }) + '\n');
  const writeBaseline = () => spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--write-baseline'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  const entry = () => classifyUpdate({ root }).activated[0];
  const recorded = () => JSON.parse(readFileSync(join(root, '.claude', '.template-baseline.json'), 'utf8')).files[SKIP];

  assertEq(entry()?.kind, 'updated', 'activatedDeclined: the change presents as updated before the baseline rewrite');

  const declined = writeBaseline();
  assertEq(declined.status, 0, `activatedDeclined: --write-baseline exits 0 (stderr: ${declined.stderr.trim().slice(0, 200)})`);
  assertEq(recorded(), sha(SHIPPED), 'activatedDeclined: a declined update keeps the OLD .skip entry');
  assertEq(entry()?.kind, 'updated', 'activatedDeclined: an unapplied update still presents as updated after the baseline rewrite');
  assertTrue(!existsSync(join(root, '.claude', 'rules', 'optional.md.skip')), 'activatedDeclined: the .skip file is never installed');
  assertEq(readFileSync(join(root, '.claude', 'rules', 'optional.md'), 'utf8'), SHIPPED, 'activatedDeclined: the active rule is as it was');

  writeFileSync(join(root, '.claude', 'rules', 'optional.md'), TEMPLATE_V2);
  const applied = writeBaseline();
  assertEq(applied.status, 0, `activatedDeclined: a second --write-baseline exits 0 (stderr: ${applied.stderr.trim().slice(0, 200)})`);
  assertEq(recorded(), sha(TEMPLATE_V2), 'activatedDeclined: an applied update records the new hash');
  assertEq(entry()?.kind, 'identical', 'activatedDeclined: the applied rule reads identical');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 6d. A baseline written before activated rules were tracked is not believed
//     about them. The writer of those never looked at the active file: it
//     looked for the rule at the .skip path, found nothing in a workspace
//     that had activated it, and recorded the payload's hash. So an older
//     baseline's .skip entry is the hash of the last payload, while the
//     active file may still hold content from several updates back. The
//     entry is consulted only when the baseline carries the mark
//     activatedRules: "tracked". Without it an activated rule that differs
//     from the payload is `differs`, to be asked about — never `localOnly`,
//     which would file a fix the workspace missed away as its own edit, and
//     never `updated`, which would be a guess (gh:306).
{
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const SKIP = '.claude/rules/optional.md.skip';
  const ACTIVE = '.claude/rules/optional.md';
  const V0 = '# optional v0\n';
  const V1 = '# optional v0\n# a line the template added for v1\n';
  const V2 = '# optional v0\n# a line the template added for v1\n# another, for v2\n';

  // A workspace whose rule is activated and holds `active`, with a payload
  // shipping `shipped`. Its baseline records v1 for the .skip — an older
  // one, without the mark, unless `tracked`.
  const setupRule = ({ active, shipped, tracked = false }) => {
    const root = setupWorkspace();
    const payload = setupPayload(root);
    mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(payload, '.claude', 'rules', 'optional.md.skip'), shipped);
    writeFileSync(join(root, '.claude', 'rules', 'optional.md'), active);
    writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
      templateVersion: '0.22.0',
      ...(tracked ? { activatedRules: 'tracked' } : {}),
      files: { [SKIP]: sha(V1) },
    }) + '\n');
    return root;
  };
  const clean = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  // The rule is one activated entry of the given kind, and in no plain list.
  const assertActivatedKind = (root, kind, msg) => {
    const result = classifyUpdate({ root });
    assertEq(result.activated, [{ skip: SKIP, active: ACTIVE, kind }], msg);
    const pathOf = (entry) => (typeof entry === 'string' ? entry : entry.file);
    for (const list of ['new', 'identical', 'updated', 'differs', 'localOnly', 'deletedLocally', 'removed']) {
      assertEq(result[list].filter((entry) => [SKIP, ACTIVE].includes(pathOf(entry))), [],
        `${msg} — the rule is in no "${list}" list`);
    }
  };

  // The workspace that missed v1: the rule still holds v0, and the older
  // baseline says v1 — the hash of the last payload, not of the file. Read
  // as true, that entry would make the difference a local edit the update
  // never asks about, and the fix would never arrive.
  {
    const older = setupRule({ active: V0, shipped: V1 });
    assertActivatedKind(older, 'differs',
      'activatedUntracked: a rule behind what an older baseline claims reads differs, not localOnly');
    clean(older);

    // The same files under a marked baseline: there the entry is true — the
    // template has not touched the rule since the workspace's version
    // diverged — and the difference is the workspace's own.
    const tracked = setupRule({ active: V0, shipped: V1, tracked: true });
    assertActivatedKind(tracked, 'localOnly',
      'activatedUntracked: under a marked baseline the same files are localOnly');
    clean(tracked);
  }

  // The template moved on again: still differs, now with no ancestor to
  // merge against. Merging on the older entry's word would treat the fix the
  // workspace missed as an edit of its own to keep.
  {
    const behind = setupRule({ active: V0, shipped: V2 });
    assertActivatedKind(behind, 'differs', 'activatedUntracked: a rule two versions behind reads differs');
    clean(behind);
  }

  // The active file equal to the older entry is no proof of a declined
  // update: the operator may have taken that version by hand. Not `updated`.
  {
    const byHand = setupRule({ active: V1, shipped: V2 });
    assertActivatedKind(byHand, 'differs',
      'activatedUntracked: a hash match with an unmarked entry is not read as updated');
    clean(byHand);
  }

  // Content decides what it always did: equal to the payload is identical
  // whatever the baseline says.
  {
    const current = setupRule({ active: V2, shipped: V2 });
    assertActivatedKind(current, 'identical',
      'activatedUntracked: a rule equal to the payload is identical under an older baseline too');
    clean(current);
  }
}

// 6e. The first update after activated rules were tracked, in a workspace
//     whose baseline predates it, through the commands the skill runs. The
//     rule is behind the template and the older baseline misreports it: the
//     update asks — differs, with nothing to merge against — and the
//     baseline it writes carries the mark. From then on the rule is read
//     for what it is: the template's version once applied, the workspace's
//     own once the operator has kept it, and an update declined against a
//     tracked baseline is offered again.
{
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const SKIP = '.claude/rules/optional.md.skip';
  const ACTIVE = '.claude/rules/optional.md';
  const V0 = '# optional v0\n';
  const V1 = '# optional v0\n# a line the template added for v1\n';
  const V2 = '# optional v0\n# a line the template added for v1\n# another, for v2\n';
  const root = setupWorkspace();
  const payload = setupPayload(root);
  mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(payload, '.claude', 'rules', 'optional.md.skip'), V1);
  // What --upgrade stages as the merge base: the installed version's .skip,
  // which hashes to the older entry.
  mkdirSync(join(payload, '.template-base', '.claude', 'rules'), { recursive: true });
  writeFileSync(join(payload, '.template-base', '.claude', 'rules', 'optional.md.skip'), V1);
  writeFileSync(join(root, '.claude', 'rules', 'optional.md'), V0);
  // The older workspace: it activated the rule, took an update or two
  // without it, and has the baseline to show for it.
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.22.0',
    files: { [SKIP]: sha(V1) },
  }) + '\n');

  const entry = () => classifyUpdate({ root }).activated[0];
  const baselineFile = () => JSON.parse(readFileSync(join(root, '.claude', '.template-baseline.json'), 'utf8'));
  const writeBaseline = () => spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--write-baseline'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );

  assertEq(entry()?.kind, 'differs',
    'activatedFirstTrackedUpdate: the rule the workspace missed is asked about, not filed away');
  const merge = mergeTemplateFiles({ root });
  assertEq([merge.noBase, merge.merged, merge.conflicted], [[ACTIVE], [], []],
    'activatedFirstTrackedUpdate: and there is nothing to merge it against, though a base is staged');
  assertEq(merge.errors, [], 'activatedFirstTrackedUpdate: noBase is a decision for the operator, not an error');

  // The operator keeps their version — nothing is applied — and the update ends.
  const kept = writeBaseline();
  assertEq(kept.status, 0, `activatedFirstTrackedUpdate: --write-baseline exits 0 (stderr: ${kept.stderr.trim().slice(0, 200)})`);
  assertEq([baselineFile().activatedRules, baselineFile().files[SKIP]], ['tracked', sha(V1)],
    'activatedFirstTrackedUpdate: the baseline written carries the mark, and the payload hash for the rule');
  assertEq(entry()?.kind, 'localOnly',
    'activatedFirstTrackedUpdate: a version the operator has now kept reads as the local edit it is');
  assertEq(mergeTemplateFiles({ root }).merged, [], 'activatedFirstTrackedUpdate: and nothing merges a localOnly rule');

  // Had the operator taken the template's version, the rule would be current.
  writeFileSync(join(root, '.claude', 'rules', 'optional.md'), V1);
  assertEq(entry()?.kind, 'identical',
    'activatedFirstTrackedUpdate: the template\'s version reads identical against the baseline just written');

  // From here the rule is tracked like any other file: an update declined
  // against the marked baseline is offered again.
  writeFileSync(join(payload, '.claude', 'rules', 'optional.md.skip'), V2);
  assertEq(entry()?.kind, 'updated',
    'activatedFirstTrackedUpdate: with the baseline tracked, the next change is a plain update');
  const declined = writeBaseline();
  assertEq(declined.status, 0, `activatedFirstTrackedUpdate: a second --write-baseline exits 0 (stderr: ${declined.stderr.trim().slice(0, 200)})`);
  assertEq(baselineFile().files[SKIP], sha(V1),
    'activatedFirstTrackedUpdate: declined, it keeps the OLD entry');
  assertEq(entry()?.kind, 'updated', 'activatedFirstTrackedUpdate: and the change is offered again');
  assertTrue(!existsSync(join(root, '.claude', 'rules', 'optional.md.skip')),
    'activatedFirstTrackedUpdate: the .skip file is never installed');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 6f. --upgrade stages a reconstructed baseline inside the payload for a
//     workspace without one of its own, and builds it the way every baseline
//     is built: it carries the mark. In the worktree flow only that file is
//     in reach, so it is what an activated rule is classified against there.
{
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const SKIP = '.claude/rules/optional.md.skip';
  const ACTIVE = '.claude/rules/optional.md';
  const SHIPPED = '# optional v1\n';
  const TEMPLATE_V2 = '# optional v1\n# a line the template added\n';
  const root = setupWorkspace();
  const payload = setupPayload(root);
  mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(payload, '.claude', 'rules', 'optional.md.skip'), TEMPLATE_V2);
  writeFileSync(join(root, '.claude', 'rules', 'optional.md'), SHIPPED);
  const reconstructed = (tracked) => JSON.stringify({
    templateVersion: '0.22.0',
    reconstructed: true,
    ...(tracked ? { activatedRules: 'tracked' } : {}),
    files: { [SKIP]: sha(SHIPPED) },
  }) + '\n';

  writeFileSync(join(payload, '.template-baseline.reconstructed.json'), reconstructed(true));
  const result = classifyUpdate({ root });
  assertEq(result.baselineSource, '.workspace-update/.template-baseline.reconstructed.json',
    'activatedReconstructed: the payload\'s baseline is the one in reach');
  assertEq(result.activated, [{ skip: SKIP, active: ACTIVE, kind: 'differs' }],
    'activatedReconstructed: a reconstructed baseline is never believed about an activated rule, marked or not');

  writeFileSync(join(payload, '.template-baseline.reconstructed.json'), reconstructed(false));
  assertEq(classifyUpdate({ root }).activated, [{ skip: SKIP, active: ACTIVE, kind: 'differs' }],
    'activatedReconstructed: without the mark it is no more believed about the rule than any older baseline');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 6g. A rule the template demoted from mandatory to optional. The payload
//     now ships it as {name}.md.skip, and the workspace's {name}.md — which
//     nobody renamed — reads as an activated rule. The baseline has no .skip
//     entry for it. It has the rule's in-place entry, from the version that
//     shipped the .md, and an in-place entry is trustworthy in any baseline,
//     marked or not: it was always kept against the file. So that entry is
//     the rule's ancestor, and the kinds are what they would be in place —
//     an untouched rule is `updated`, not a rule with no base to ask about.
{
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const SKIP = '.claude/rules/demoted.md.skip';
  const ACTIVE = '.claude/rules/demoted.md';
  const AS_MANDATORY = '# demoted v1\n';
  const TEMPLATE_V2 = '# demoted v1\n# a line the template added\n';
  const OURS = '# demoted v1\n# a line of ours\n';

  // A workspace still holding the rule under its active name — `active`, as
  // it shipped while mandatory unless edited — with a payload shipping
  // `shipped` as the .skip, and a baseline recording the rule at the active
  // path. `tracked` says whether that baseline also carries the mark.
  const setupDemoted = ({ active, shipped = TEMPLATE_V2, tracked = false }) => {
    const root = setupWorkspace();
    const payload = setupPayload(root);
    mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(payload, '.claude', 'rules', 'demoted.md.skip'), shipped);
    writeFileSync(join(root, '.claude', 'rules', 'demoted.md'), active);
    writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
      templateVersion: '0.22.0',
      ...(tracked ? { activatedRules: 'tracked' } : {}),
      files: { [ACTIVE]: sha(AS_MANDATORY) },
    }) + '\n');
    return root;
  };
  const clean = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  // The rule is one activated entry of the given kind, and in no plain list.
  const assertActivatedKind = (root, kind, msg) => {
    const result = classifyUpdate({ root });
    assertEq(result.activated, [{ skip: SKIP, active: ACTIVE, kind }], msg);
    const pathOf = (entry) => (typeof entry === 'string' ? entry : entry.file);
    for (const list of ['new', 'identical', 'updated', 'differs', 'localOnly', 'deletedLocally', 'removed']) {
      assertEq(result[list].filter((entry) => [SKIP, ACTIVE].includes(pathOf(entry))), [],
        `${msg} — the rule is in no "${list}" list`);
    }
  };

  // In an older baseline, without the mark, and in a marked one: the
  // in-place entry counts the same in both.
  for (const tracked of [false, true]) {
    const untouched = setupDemoted({ active: AS_MANDATORY, tracked });
    assertActivatedKind(untouched, 'updated',
      `activatedDemoted: an untouched rule is updated from its in-place entry (baseline ${tracked ? 'marked' : 'unmarked'})`);
    clean(untouched);
  }

  // Edited here, and the template changed it too: the kind that is merged.
  {
    const edited = setupDemoted({ active: OURS });
    assertActivatedKind(edited, 'differs', 'activatedDemoted: an edited rule the template changed too is differs');
    clean(edited);
  }

  // Edited here, and the template only renamed it: the workspace's own edit.
  {
    const renamedOnly = setupDemoted({ active: OURS, shipped: AS_MANDATORY });
    assertActivatedKind(renamedOnly, 'localOnly',
      'activatedDemoted: an edit to a rule the template only renamed is localOnly');
    clean(renamedOnly);
  }

  // Already equal to the payload: identical, whatever the baseline says.
  {
    const current = setupDemoted({ active: TEMPLATE_V2 });
    assertActivatedKind(current, 'identical', 'activatedDemoted: a rule equal to the payload is identical');
    clean(current);
  }

  // No entry at all — the baseline never recorded the rule, in either name:
  // there is nothing to go by, and as for any such file the rule is differs.
  {
    const unrecorded = setupDemoted({ active: AS_MANDATORY });
    writeFileSync(join(unrecorded, '.claude', '.template-baseline.json'),
      JSON.stringify({ templateVersion: '0.22.0', activatedRules: 'tracked', files: {} }) + '\n');
    assertActivatedKind(unrecorded, 'differs',
      'activatedDemoted: a rule the baseline never recorded, under either name, is differs');
    clean(unrecorded);
  }

  // Through the commands the skill runs: the untouched rule is offered in
  // the batch; declined, it is offered again after the baseline is rewritten
  // — the in-place entry's content is kept, under the .skip path now — and
  // applied, it reads identical.
  {
    const root = setupDemoted({ active: AS_MANDATORY });
    const payload = join(root, '.workspace-update');
    const entry = () => classifyUpdate({ root }).activated[0];
    const recorded = () => JSON.parse(readFileSync(join(root, '.claude', '.template-baseline.json'), 'utf8'));
    const writeBaseline = () => spawnSync(
      process.execPath,
      [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--write-baseline'],
      { cwd: tmpdir(), encoding: 'utf8' },
    );

    assertEq(entry()?.kind, 'updated', 'activatedDemotedDeclined: the change presents as updated before the baseline rewrite');
    const declined = writeBaseline();
    assertEq(declined.status, 0, `activatedDemotedDeclined: --write-baseline exits 0 (stderr: ${declined.stderr.trim().slice(0, 200)})`);
    assertEq([recorded().activatedRules, recorded().files[SKIP]], ['tracked', sha(AS_MANDATORY)],
      'activatedDemotedDeclined: declined, the baseline keeps the rule\'s old content under the .skip path, in a marked baseline');
    assertTrue(!Object.hasOwn(recorded().files, ACTIVE),
      'activatedDemotedDeclined: and records nothing at the active path, where the payload no longer ships the rule');
    assertEq(entry()?.kind, 'updated', 'activatedDemotedDeclined: and the change is offered again');

    writeFileSync(join(root, '.claude', 'rules', 'demoted.md'), TEMPLATE_V2);
    const applied = writeBaseline();
    assertEq(applied.status, 0, `activatedDemotedDeclined: a second --write-baseline exits 0 (stderr: ${applied.stderr.trim().slice(0, 200)})`);
    assertEq([recorded().files[SKIP], entry()?.kind], [sha(TEMPLATE_V2), 'identical'],
      'activatedDemotedDeclined: applied, the new hash is recorded and the rule reads identical');
    assertTrue(!existsSync(join(root, '.claude', 'rules', 'demoted.md.skip')),
      'activatedDemotedDeclined: the .skip file is never installed');
    clean(root);
  }
}

// 6h. An active rule with its .skip still installed beside it (gh:309) — a
//     copy where a rename was meant, or a .skip an earlier update put back.
//     The active file is the one the workspace runs, so the rule is an
//     activated entry and its kind is the active file's, whatever the .skip
//     holds. Judged in place instead, the .skip took the update, the active
//     rule was left out of every list, and nobody was told. The .skip is in
//     no other list; the entry carries `skipAlsoInstalled: true` and
//     `skipEdited` — whether deleting the .skip would lose bytes that exist
//     nowhere else: in the payload's .skip, in the baseline's entry for the
//     .skip path, or in the active file.
//
//     Which baseline entry may be believed is activatedRuleBase's to say,
//     and for a pair it says less. The baselines 1.0.0-rc.10 and rc.11 wrote
//     carry the mark, but their writer kept a pair's .skip entry against the
//     .skip beside the rule, never the rule: an update that took the .skip
//     from v1 to v2 recorded v2 while the active file stayed at v1. So the
//     .skip entry counts only while the active file is exactly what it
//     records — the match itself proves the file an untouched template copy.
//     Under any other active file the rule is `differs` once it differs from
//     the payload, never `localOnly`, which would file a missed update away,
//     and there is nothing to merge it against.
{
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const SKIP = '.claude/rules/optional.md.skip';
  const ACTIVE = '.claude/rules/optional.md';
  const V1 = '# optional v1\n';
  const V2 = '# optional v1\n# a line the template added for v2\n';
  const V3 = '# optional v1\n# a line the template added for v2\n# another, for v3\n';
  const OURS = '# optional v1\n# a line of ours\n';
  const OURS_IN_SKIP = '# optional v1\n# a line of ours, in the .skip\n';

  // A workspace holding the rule under both names — `active` and `stray` —
  // with a payload shipping `shipped` as the .skip. Its baseline records v1
  // for the .skip unless `baseline` says otherwise (null for none), and
  // carries the mark of one that tracks activated rules (6d) unless `tracked`
  // says otherwise.
  const setupPair = ({ active, stray, shipped = V2, baseline = { [SKIP]: sha(V1) }, tracked = true }) => {
    const root = setupWorkspace();
    const payload = setupPayload(root);
    mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(payload, SKIP), shipped);
    writeFileSync(join(root, ACTIVE), active);
    writeFileSync(join(root, SKIP), stray);
    if (baseline !== null) {
      writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
        templateVersion: '0.22.0',
        ...(tracked ? { activatedRules: 'tracked' } : {}),
        files: baseline,
      }) + '\n');
    }
    return root;
  };
  const clean = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const pathOf = (entry) => (typeof entry === 'string' ? entry : entry.file);
  const inPlainLists = (result) => ['new', 'identical', 'updated', 'differs', 'localOnly', 'deletedLocally', 'removed']
    .filter((list) => result[list].some((entry) => [SKIP, ACTIVE].includes(pathOf(entry))));
  // The rule is one activated entry of the given kind with the two fields a
  // pair carries, and neither of its names is in a plain list.
  const assertPair = (result, kind, skipEdited, msg) => {
    assertEq(result.activated,
      [{ skip: SKIP, active: ACTIVE, kind, skipAlsoInstalled: true, skipEdited }], msg);
    assertEq(inPlainLists(result), [], `${msg} — neither of the rule's names is in a plain list`);
  };

  // Untouched since the baseline, and the template moved on: the batch kind,
  // as it is for a file in place. The .skip beside it holds the old content
  // — or the payload's, as an update that rewrote only the inactive copy left
  // it — and is in no other list: neither updated nor identical.
  {
    const stale = setupPair({ active: V1, stray: V1 });
    assertPair(classifyUpdate({ root: stale }), 'updated', false,
      'activatedPair: an untouched active rule is updated, with the old .skip beside it');
    clean(stale);

    const rewritten = setupPair({ active: V1, stray: V2 });
    assertPair(classifyUpdate({ root: rewritten }), 'updated', false,
      'activatedPair: and with a .skip an earlier update already rewrote');
    clean(rewritten);
  }

  // Edited here, and changed in the template too: differs, the kind that is
  // asked about.
  {
    const root = setupPair({ active: OURS, stray: V1 });
    assertPair(classifyUpdate({ root }), 'differs', false,
      'activatedPair: an edit meeting a template change is differs');
    clean(root);
  }

  // Behind what the marked baseline records. The .skip beside the rule was
  // taken to v2 and the entry with it, while the active file stayed at v1.
  // Believed, that entry would make the missed update a local edit never
  // asked about — the payload is v2 — and with the payload on v3 it would
  // pass for the merge's ancestor, and the missed update for a deliberate
  // revert. It is not believed: the rule is differs either way, and nothing
  // merges it.
  {
    const behind = setupPair({ active: V1, stray: V2, baseline: { [SKIP]: sha(V2) } });
    assertPair(classifyUpdate({ root: behind }), 'differs', false,
      'activatedPair: a rule behind what the marked baseline records reads differs, not localOnly');
    clean(behind);

    const further = setupPair({ active: V1, stray: V2, shipped: V3, baseline: { [SKIP]: sha(V2) } });
    assertPair(classifyUpdate({ root: further }), 'differs', false,
      'activatedPair: and so it reads with the payload on v3');
    mkdirSync(join(further, '.workspace-update', '.template-base', '.claude', 'rules'), { recursive: true });
    writeFileSync(join(further, '.workspace-update', '.template-base', SKIP), V2);
    const merge = mergeTemplateFiles({ root: further });
    assertEq([merge.noBase, merge.merged, merge.conflicted], [[ACTIVE], [], []],
      'activatedPair: though a base is staged and hashes to the entry, it is no ancestor');
    clean(further);
  }

  // A .skip edited here: `skipEdited` says so, and the kind stays the active
  // file's. Only the template's own copies vouch for a .skip's bytes — the
  // payload's .skip and the baseline's entry — and the active file is no
  // witness that they are kept: it may hold the same edit today and the
  // template's version once the update is applied, which leaves the .skip
  // the only copy of the edit.
  {
    const untouched = setupPair({ active: V1, stray: OURS_IN_SKIP });
    assertPair(classifyUpdate({ root: untouched }), 'updated', true,
      'activatedPair: an edited .skip is reported, and the kind is still the active file\'s');
    clean(untouched);

    const edited = setupPair({ active: OURS, stray: OURS_IN_SKIP });
    assertPair(classifyUpdate({ root: edited }), 'differs', true,
      'activatedPair: with an edited .skip beside an edited rule');
    clean(edited);

    // Active and stray holding the same edit, the baseline v1, the payload
    // v2 — and the active rule then taking the template's version.
    const shared = setupPair({ active: OURS, stray: OURS });
    assertPair(classifyUpdate({ root: shared }), 'differs', true,
      'activatedPair: a .skip holding the same edit as the active rule is edited — the active file is no copy that keeps it');
    writeFileSync(join(shared, ACTIVE), V2);
    assertEq(classifyUpdate({ root: shared }).activated[0],
      { skip: SKIP, active: ACTIVE, kind: 'identical', skipAlsoInstalled: true, skipEdited: true },
      'activatedPair: once the active rule takes the template\'s version, the .skip is the only copy of the edit and still reads edited');
    clean(shared);
  }

  // Equal to the payload: identical, whatever the baseline says. The .skip
  // beside it still holds the older content the baseline records.
  {
    const root = setupPair({ active: V2, stray: V1 });
    assertPair(classifyUpdate({ root }), 'identical', false,
      'activatedPair: an active rule equal to the payload .skip is identical, with the old .skip beside it');
    clean(root);
  }

  // Without a baseline — or without an entry for the rule — there is nothing
  // to go by, as for any file: differs unless the content is equal.
  // `skipEdited` then compares the .skip with the payload's and the active
  // file alone, and a .skip at content nothing records is an edit to lose,
  // for all the entry can tell.
  {
    const noBaseline = setupPair({ active: OURS, stray: V1, baseline: null });
    assertPair(classifyUpdate({ root: noBaseline }), 'differs', true,
      'activatedPair: with no baseline the rule is differs, and a .skip nothing vouches for reads edited');
    clean(noBaseline);

    const noEntry = setupPair({ active: OURS, stray: V1, baseline: { '.claudeignore': sha('scratch/\n') } });
    assertPair(classifyUpdate({ root: noEntry }), 'differs', true,
      'activatedPair: and with no entry for the rule');
    clean(noEntry);

    const equal = setupPair({ active: V2, stray: OURS_IN_SKIP, baseline: null });
    assertPair(classifyUpdate({ root: equal }), 'identical', true,
      'activatedPair: an equal rule is identical without a baseline, and names an edited .skip');
    clean(equal);
  }

  // A baseline that is not believed about an activated rule — one written
  // before the mark, or a reconstructed one (6f) — is not believed about a
  // pair either: its .skip entry does not make an untouched rule `updated`.
  {
    const older = setupPair({ active: V1, stray: V1, tracked: false });
    assertPair(classifyUpdate({ root: older }), 'differs', false,
      'activatedPair: an unmarked baseline\'s .skip entry does not make an untouched rule updated');
    clean(older);

    const reconstructed = setupPair({ active: V1, stray: V1, baseline: null });
    writeFileSync(join(reconstructed, '.workspace-update', '.template-baseline.reconstructed.json'),
      JSON.stringify({ templateVersion: '0.22.0', reconstructed: true, activatedRules: 'tracked', files: { [SKIP]: sha(V1) } }) + '\n');
    assertPair(classifyUpdate({ root: reconstructed }), 'differs', false,
      'activatedPair: nor does a reconstructed baseline\'s');
    clean(reconstructed);
  }

  // One name alone is what it was: a rule with no .skip beside it is an
  // activated entry of the old shape, and a .skip with no active rule is an
  // ordinary file.
  {
    const onlyActive = setupPair({ active: V1, stray: V1 });
    rmSync(join(onlyActive, SKIP), { force: true });
    assertEq(classifyUpdate({ root: onlyActive }).activated, [{ skip: SKIP, active: ACTIVE, kind: 'updated' }],
      'activatedPair: without a .skip beside it the rule is an activated entry with no pair fields');
    clean(onlyActive);

    const onlySkip = setupPair({ active: V1, stray: V1 });
    rmSync(join(onlySkip, ACTIVE), { force: true });
    const inPlace = classifyUpdate({ root: onlySkip });
    assertEq(inPlace.activated, [], 'activatedPair: a .skip with no active rule is no activated entry');
    assertEq(inPlace.updated, [SKIP], 'activatedPair: and is an ordinary updated file');
    clean(onlySkip);
  }

  // The registry speaks for each file by its own key. With no .skip beside
  // the rule, a reason registered under the .skip name stands in for the
  // active rule's (6b). With one there is no fallback: `reason` is the active
  // path's, a reason registered for the .skip path is `skipReason`, and
  // neither borrows the other's — a reason written about the .skip would
  // otherwise be shown on the active rule, or shown there as live in the
  // same run that offered to drop it as stale. `staleModifications` compares
  // each key with its own file: the active path with the payload's .skip,
  // the .skip path with the stray.
  {
    const registry = (root, modifications) => writeFileSync(
      join(root, '.claude', 'template-modifications.json'),
      JSON.stringify({ modifications }) + '\n',
    );
    const EDITED = { skip: SKIP, active: ACTIVE, kind: 'differs', skipAlsoInstalled: true, skipEdited: true };
    const RULE_REASON = 'our take on the rule';
    const SKIP_REASON = 'a note about the stray';

    // Under each name: each reason rides its own file, and both are live.
    {
      const root = setupPair({ active: OURS, stray: OURS_IN_SKIP });
      registry(root, { 'rules/optional.md': RULE_REASON, 'rules/optional.md.skip': SKIP_REASON });
      const result = classifyUpdate({ root });
      assertEq(result.activated, [{ ...EDITED, reason: RULE_REASON, skipReason: SKIP_REASON }],
        'activatedPairReason: a pair with a reason under each name carries each on its own file');
      assertEq(result.staleModifications, [],
        'activatedPairReason: and neither is stale while its file differs from the template');
      clean(root);
    }

    // Only under the .skip name: the stray's alone, and the active rule
    // shows none of it.
    {
      const root = setupPair({ active: OURS, stray: OURS_IN_SKIP });
      registry(root, { 'rules/optional.md.skip': SKIP_REASON });
      assertEq(classifyUpdate({ root }).activated, [{ ...EDITED, skipReason: SKIP_REASON }],
        'activatedPairReason: a reason registered only for the .skip path is skipReason, and the active rule carries no reason');
      clean(root);
    }

    // Only under the active name: the rule's, with no skipReason beside it.
    {
      const root = setupPair({ active: OURS, stray: OURS_IN_SKIP });
      registry(root, { 'rules/optional.md': RULE_REASON });
      assertEq(classifyUpdate({ root }).activated, [{ ...EDITED, reason: RULE_REASON }],
        'activatedPairReason: a reason registered only for the active path is the rule\'s, and no skipReason appears');
      clean(root);
    }

    // Staleness is each key's own. A stray already at the payload's .skip
    // has lost the edit its reason describes, while the active rule keeps
    // its own: the one entry is offered for removal, and the other is not
    // shown as the active rule's reason in the same run.
    {
      const root = setupPair({ active: OURS, stray: V2 });
      registry(root, { 'rules/optional.md': RULE_REASON, 'rules/optional.md.skip': SKIP_REASON });
      const result = classifyUpdate({ root });
      assertEq(result.activated,
        [{ skip: SKIP, active: ACTIVE, kind: 'differs', skipAlsoInstalled: true, skipEdited: false, reason: RULE_REASON, skipReason: SKIP_REASON }],
        'activatedPairReason: a stray at the template\'s content is not edited, and each reason stays with its file');
      assertEq(result.staleModifications, [{ file: SKIP, reason: SKIP_REASON }],
        'activatedPairReason: only the .skip key is stale — the active rule still differs from the template');
      clean(root);
    }

    // With no .skip beside the rule the fallback is what it was: a reason
    // registered under the .skip name speaks for the active rule, and is
    // never stale — the file it names is not installed.
    {
      const root = setupPair({ active: OURS, stray: V1 });
      rmSync(join(root, SKIP), { force: true });
      registry(root, { 'rules/optional.md.skip': SKIP_REASON });
      const result = classifyUpdate({ root });
      assertEq(result.activated, [{ skip: SKIP, active: ACTIVE, kind: 'differs', reason: SKIP_REASON }],
        'activatedPairReason: a lone active rule still falls back to the reason registered under the .skip name');
      assertEq(result.staleModifications, [], 'activatedPairReason: and that key is not stale with no .skip installed to compare');
      clean(root);
    }
  }

  // The payload no longer ships the rule: both files are removals, as any two
  // installed files the template dropped are, and nothing is activated.
  for (const [label, baseline] of [['a marked', { [SKIP]: sha(V1) }], ['no', null]]) {
    const root = setupPair({ active: V1, stray: V1, baseline });
    rmSync(join(root, '.workspace-update', SKIP), { force: true });
    const result = classifyUpdate({ root });
    assertEq(result.removed, [ACTIVE, SKIP],
      `activatedPair: with no .skip in the payload both files are plain removals (${label} baseline)`);
    assertEq([result.activated, inPlainLists(result).filter((list) => list !== 'removed')], [[], []],
      `activatedPair: and nothing else is reported of the rule (${label} baseline)`);
    clean(root);
  }

  // Through the commands the skill runs: the baseline an update writes holds
  // the ACTIVE file against the entry, never the .skip beside it. Declined,
  // the old entry stays and the change is offered again — once the .skip is
  // deleted, by the rule of any activated rule; applied, the new hash is
  // recorded and the rule reads identical.
  {
    const root = setupPair({ active: V1, stray: V2 });
    const payload = join(root, '.workspace-update');
    const entry = () => classifyUpdate({ root }).activated[0];
    const recorded = () => JSON.parse(readFileSync(join(root, '.claude', '.template-baseline.json'), 'utf8')).files[SKIP];
    const writeBaseline = () => spawnSync(
      process.execPath,
      [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--write-baseline'],
      { cwd: tmpdir(), encoding: 'utf8' },
    );

    assertEq(entry()?.kind, 'updated', 'activatedPairDeclined: the change presents as updated before the baseline rewrite');
    const declined = writeBaseline();
    assertEq(declined.status, 0, `activatedPairDeclined: --write-baseline exits 0 (stderr: ${declined.stderr.trim().slice(0, 200)})`);
    assertEq(recorded(), sha(V1),
      'activatedPairDeclined: declined, the OLD entry stays — the .skip beside the rule already holds the payload\'s content');
    assertEq(entry(), { skip: SKIP, active: ACTIVE, kind: 'updated', skipAlsoInstalled: true, skipEdited: false },
      'activatedPairDeclined: an unapplied update still presents as updated after the baseline rewrite');
    rmSync(join(root, SKIP), { force: true });
    assertEq(entry(), { skip: SKIP, active: ACTIVE, kind: 'updated' },
      'activatedPairDeclined: the .skip deleted, the rule reads updated by the rule of any activated one');

    writeFileSync(join(root, ACTIVE), V2);
    const applied = writeBaseline();
    assertEq(applied.status, 0, `activatedPairDeclined: a second --write-baseline exits 0 (stderr: ${applied.stderr.trim().slice(0, 200)})`);
    assertEq([recorded(), entry()?.kind], [sha(V2), 'identical'],
      'activatedPairDeclined: applied, the new hash is recorded and the rule reads identical');
    clean(root);
  }

  // An update applied to the active rule while the .skip beside it stays
  // behind. The baseline written records what the rule now holds, so the next
  // change is a plain update once more: held against the .skip, it would keep
  // the old entry, and the next update would take a rule the operator just
  // updated for one edited here.
  {
    const root = setupPair({ active: V1, stray: V1 });
    const payload = join(root, '.workspace-update');
    const recorded = () => JSON.parse(readFileSync(join(root, '.claude', '.template-baseline.json'), 'utf8')).files[SKIP];
    assertEq(classifyUpdate({ root }).activated[0]?.kind, 'updated',
      'activatedPairApplied: the change presents as updated before the baseline rewrite');

    writeFileSync(join(root, ACTIVE), V2);
    const written = spawnSync(
      process.execPath,
      [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--write-baseline'],
      { cwd: tmpdir(), encoding: 'utf8' },
    );
    assertEq(written.status, 0, `activatedPairApplied: --write-baseline exits 0 (stderr: ${written.stderr.trim().slice(0, 200)})`);
    assertEq(recorded(), sha(V2),
      'activatedPairApplied: the baseline records the content applied to the active rule, not the .skip\'s');

    rmSync(join(root, SKIP), { force: true });
    writeFileSync(join(payload, SKIP), V3);
    assertEq(classifyUpdate({ root }).activated, [{ skip: SKIP, active: ACTIVE, kind: 'updated' }],
      'activatedPairApplied: the .skip deleted, the next template change is a plain update');
    clean(root);
  }
}

// 7. removed: installed files with no payload counterpart, minus what the
//    workspace owns (tests, localFiles, gitignored paths, worktrees).
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template\n');
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// template\n');
  // genuinely removed: the template stopped shipping it
  writeFileSync(join(root, '.claude', 'hooks', 'legacy-hook.mjs'), '// old\n');
  // workspace-owned: a test file, a localFiles path, a localFiles glob, and
  // files inside .claude/worktrees/
  mkdirSync(join(root, '.claude', 'scripts'), { recursive: true });
  writeFileSync(join(root, '.claude', 'scripts', 'helper.test.mjs'), '// test\n');
  writeFileSync(join(root, '.claude', 'scripts', 'my-helper.mjs'), '// mine\n');
  mkdirSync(join(root, '.claude', 'skills', 'custom'), { recursive: true });
  writeFileSync(join(root, '.claude', 'skills', 'custom', 'SKILL.md'), '# Mine\n');
  mkdirSync(join(root, '.claude', 'worktrees', 'fix-x', '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'worktrees', 'fix-x', '.claude', 'settings.json'), '{}\n');
  writeFileSync(
    join(root, 'workspace.json'),
    JSON.stringify({ workspace: { localFiles: ['scripts/my-helper.mjs', 'skills/custom/**'] } }, null, 2) + '\n',
  );

  const result = classifyUpdate({ root });
  assertEq(result.removed, ['.claude/hooks/legacy-hook.mjs'], 'removed lists only unowned missing counterparts');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 7b. gitignored files are machine-local, not removed-by-template
{
  const root = setupWorkspace();
  setupPayload(root);
  mkdirSync(join(root, '.claude', 'scripts'), { recursive: true });
  writeFileSync(join(root, '.claude', 'scripts', 'scratch.mjs'), '// local\n');
  writeFileSync(join(root, '.gitignore'), '.claude/scripts/scratch.mjs\n');
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);

  const result = classifyUpdate({ root });
  assertEq(result.removed, [], 'gitignored files are never removed');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 7c. a payload-dropped config file is the workspace's to keep: .mcp.json
//     and .claude/settings.json hold user content (its MCP servers), so the
//     template stopping shipping one never reads as a removal.
{
  const root = setupWorkspace();
  setupPayload(root);
  writeFileSync(join(root, '.mcp.json'), '{"mcpServers":{"mine":{"command":"npx"}}}\n');

  const result = classifyUpdate({ root });
  assertEq(result.removed, [], 'a payload-dropped .mcp.json is never removed');
  assertEq(result.config, [], 'a payload-dropped .mcp.json carries no config entry');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 7d. removed-entry markers (gh:190): a removed hook that a workspace-only
//     settings.json entry still registers is linked to the config-diff paths
//     (so the skill removes the pair, never leaves the entry dangling), and
//     a removed file the baseline never recorded is the workspace's own —
//     userOwned, offered a workspace.localFiles entry instead of deletion.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  // a real template removal: baseline records it, payload dropped it
  writeFileSync(join(root, '.claude', 'hooks', 'old-hook.mjs'), '// template v1\n');
  // a removed hook the workspace's settings.json still registers — once via
  // a workspace-only event key, once via a workspace-only element of an
  // event both sides carry
  writeFileSync(join(root, '.claude', 'hooks', 'worktree-create.mjs'), '// template v1\n');
  writeFileSync(join(payload, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'node .claude/hooks/guard.mjs' }] }],
    },
  }) + '\n');
  writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      WorktreeCreate: [{ type: 'command', command: 'node .claude/hooks/worktree-create.mjs' }],
      PreToolUse: [
        { matcher: 'Edit', hooks: [{ type: 'command', command: 'node .claude/hooks/guard.mjs' }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'node .claude/hooks/worktree-create.mjs' }] },
      ],
    },
  }) + '\n');
  // the workspace's own skill: no baseline entry, no payload counterpart
  mkdirSync(join(root, '.claude', 'skills', 'custom'), { recursive: true });
  writeFileSync(join(root, '.claude', 'skills', 'custom', 'SKILL.md'), '# Mine\n');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.20.0',
    files: {
      '.claude/hooks/old-hook.mjs': sha('// template v1\n'),
      '.claude/hooks/worktree-create.mjs': sha('// template v1\n'),
    },
  }) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.removed, [
    '.claude/hooks/old-hook.mjs',
    { file: '.claude/hooks/worktree-create.mjs', referencedBy: ['settings.json hooks.PreToolUse', 'settings.json hooks.WorktreeCreate'] },
    { file: '.claude/skills/custom/SKILL.md', userOwned: true },
  ], 'removed hooks link their settings references; unrecorded files are userOwned; recorded ones stay plain');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 7d2. a registration spelled with backslashes, as a Windows operator may
//      write it, still links the removed hook it runs (gh:233) — both as a
//      workspace-only event key and as a workspace-only element of an event
//      both sides carry, with the separators mixed in one of them.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(root, '.claude', 'hooks', 'worktree-create.mjs'), '// template v1\n');
  writeFileSync(join(payload, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'node .claude/hooks/guard.mjs' }] }],
    },
  }) + '\n');
  writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      WorktreeCreate: [{ type: 'command', command: 'node .claude\\hooks\\worktree-create.mjs' }],
      PreToolUse: [
        { matcher: 'Edit', hooks: [{ type: 'command', command: 'node .claude/hooks/guard.mjs' }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'node .claude\\hooks/worktree-create.mjs' }] },
      ],
    },
  }) + '\n');
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.20.0',
    files: { '.claude/hooks/worktree-create.mjs': sha('// template v1\n') },
  }) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.removed, [
    { file: '.claude/hooks/worktree-create.mjs', referencedBy: ['settings.json hooks.PreToolUse', 'settings.json hooks.WorktreeCreate'] },
  ], 'a backslash-spelled registration links the removed hook it runs');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 7e. without a baseline nothing can be inferred: every removal stays a
//     plain path, never a userOwned claim (test 7's case, made explicit).
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  mkdirSync(join(root, '.claude', 'skills', 'custom'), { recursive: true });
  writeFileSync(join(root, '.claude', 'skills', 'custom', 'SKILL.md'), '# Mine\n');
  writeFileSync(join(payload, '.claude', 'settings.json'), '{"hooks":{}}\n');
  writeFileSync(join(root, '.claude', 'settings.json'), '{"hooks":{}}\n');

  const result = classifyUpdate({ root });
  assertEq(result.removed, ['.claude/skills/custom/SKILL.md'], 'no baseline means plain removals, no userOwned markers');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 7f. an activated optional rule is template-shipped even though its baseline
//     entry is the .skip twin: when the payload drops the rule entirely, the
//     removal stays plain — never a userOwned/localFiles suggestion (gh:190).
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
  // activated here, optional in the template this workspace came from
  writeFileSync(join(root, '.claude', 'rules', 'optional.md'), '# Activated\n');
  // contrast: a rule with no baseline entry at all is the workspace's own
  writeFileSync(join(root, '.claude', 'rules', 'mine.md'), '# Mine\n');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.20.0',
    files: { '.claude/rules/optional.md.skip': sha('# Optional\n') },
  }) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.removed, [
    { file: '.claude/rules/mine.md', userOwned: true },
    '.claude/rules/optional.md',
  ], 'the .skip baseline twin proves the template shipped an activated rule; unrecorded files stay userOwned');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 7g. The canonical rule (gh:315). build-workspace-context.mjs writes
//     .claude/rules/canonical.md into each workspace, and the template never
//     ships it, so the removed-files walk is the only place a list could hold
//     it. A generated one is in no list at all — nothing for an update to
//     install, remove or ask about — with a baseline or without. One of the
//     workspace's own at that path is its own file like any other: userOwned
//     where a baseline can say the template never shipped it, a plain removal
//     where nothing can, and no removal once it is claimed in localFiles.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const RULE = '.claude/rules/canonical.md';
  // What the builder wrote before canonical was a rule: the header without
  // the folder, and the `generated:` stamp its first versions carried.
  const EARLY = [
    '---', 'type: canonical', 'generated: 2026-04-27T00:00:00.000Z', '---', '',
    '# workspace-context — canonical truths', '',
    '> Auto-generated concatenation of `shared/locked/*.md`. Hand edits will be overwritten — update source files instead.', '',
    '## truth', '', 'Truths are true.', '',
  ].join('\n');
  const OURS = '# Canonical\n\nOur own rules, by hand.\n';
  const setupRule = (content, { baseline = true, localFiles = null } = {}) => {
    const root = setupWorkspace();
    setupPayload(root);
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    if (content !== null) writeFileSync(join(root, ...RULE.split('/')), content);
    if (baseline) {
      writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
        templateVersion: '1.0.0-rc.11',
        files: { '.claudeignore': sha('scratch/\n') },
      }) + '\n');
    }
    if (localFiles !== null) {
      writeFileSync(join(root, '.claude', 'template-modifications.json'), JSON.stringify({ localFiles }) + '\n');
    }
    return root;
  };
  const clean = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  // The whole classification, as the skill reads it.
  const mentionedIn = (result) => JSON.stringify(result).includes(RULE);

  // What the builder writes now is known by its header, wherever it is read:
  // this is the builder's own output, not a copy of it.
  const built = setupRule(null);
  mkdirSync(join(built, 'workspace-context', 'shared', 'locked'), { recursive: true });
  writeFileSync(join(built, 'workspace-context', 'shared', 'locked', 'truth.md'), '---\ndescription: Truth.\n---\n\nTruths are true.\n');
  const wrote = spawnSync(process.execPath, [join(here, 'build-workspace-context.mjs'), '--write', '--root', built], { encoding: 'utf8' });
  assertEq(wrote.status, 0, `the builder writes the rule (stderr: ${wrote.stderr.slice(0, 200)})`);
  assertTrue(existsSync(join(built, ...RULE.split('/'))), 'and it sits at .claude/rules/canonical.md');
  assertTrue(!mentionedIn(classifyUpdate({ root: built })),
    'a generated canonical rule is in no list, with a baseline: not removed, not userOwned, nothing');
  clean(built);

  const earlyRoot = setupRule(EARLY, { baseline: false });
  assertTrue(!mentionedIn(classifyUpdate({ root: earlyRoot })),
    'nor without a baseline, where every other unshipped file is a plain removal');
  clean(earlyRoot);

  const blankRoot = setupRule('  \n', { baseline: false });
  assertTrue(!mentionedIn(classifyUpdate({ root: blankRoot })), 'a blank file at the rule path is the builder\u0027s, and in no list');
  clean(blankRoot);

  // One of the workspace's own: reported exactly as any unshipped file is.
  const oursRoot = setupRule(OURS);
  assertEq(classifyUpdate({ root: oursRoot }).removed, [{ file: RULE, userOwned: true }],
    'a rule of the workspace\u0027s own at that path stays userOwned');
  clean(oursRoot);

  const plainRoot = setupRule(OURS, { baseline: false });
  assertEq(classifyUpdate({ root: plainRoot }).removed, [RULE], 'and stays a plain removal without a baseline');
  clean(plainRoot);

  const claimedRoot = setupRule(OURS, { localFiles: ['rules/canonical.md'] });
  const claimed = classifyUpdate({ root: claimedRoot });
  assertEq(claimed.removed, [], 'and is no removal at all once claimed in the registry\u0027s localFiles');
  assertTrue(!mentionedIn(claimed), 'in no other list either');
  clean(claimedRoot);

  // --write-baseline records the payload's files and nothing else, so the
  // generated rule gains no entry — not even one carried over from a
  // baseline that held it.
  const upgrading = setupRule(EARLY);
  writeFileSync(join(upgrading, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '1.0.0-rc.11',
    files: { [RULE]: sha(EARLY), '.claude/hooks/session-start.mjs': sha('// template v1\n') },
  }) + '\n');
  writeFileSync(join(upgrading, '.workspace-update', '.manifest.json'), JSON.stringify({ templateVersion: '1.1.0' }) + '\n');
  writeFileSync(join(upgrading, '.workspace-update', '.claude', 'hooks', 'session-start.mjs'), '// template v2\n');
  const rewritten = spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', upgrading, '--payload', join(upgrading, '.workspace-update'), '--write-baseline'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  assertEq(rewritten.status, 0, `--write-baseline exits 0 (stderr: ${rewritten.stderr.slice(0, 200)})`);
  const baseline = JSON.parse(readFileSync(join(upgrading, '.claude', '.template-baseline.json'), 'utf8'));
  assertEq(baseline.templateVersion, '1.1.0', 'the baseline moved on to the payload');
  assertEq(Object.keys(baseline.files), ['.claude/hooks/session-start.mjs'],
    '--write-baseline records the generated rule not at all, and drops an entry an earlier baseline held for it');
  clean(upgrading);

  // A symbolic link at the rule path is the workspace's own, wherever it points.
  const linked = setupRule(null);
  const elsewhere = join(linked, 'elsewhere.md');
  writeFileSync(elsewhere, EARLY);
  let madeLink = true;
  try {
    symlinkSync(elsewhere, join(linked, ...RULE.split('/')), 'file');
  } catch (err) {
    // Creating a file symlink needs a privilege Windows sessions lack.
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EINVAL', 'ENOSYS', 'UNKNOWN'].includes(err.code)) throw err;
    madeLink = false;
    console.log('  (skip: a file symlink needs privileges on Windows)');
  }
  if (madeLink) {
    assertEq(classifyUpdate({ root: linked }).removed, [{ file: RULE, userOwned: true }],
      'a link to a generated canonical is the workspace\u0027s own file, and stays userOwned');
  }
  clean(linked);
}

// 8. three-way classification with a baseline: a file the template changed
//    that the user never touched is `updated`, a real local edit is `differs`.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  // untouched-then-template-changed → updated: workspace holds the baseline
  // bytes, the payload ships new ones
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template v2\n');
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// template v1\n');
  // locally edited → differs: workspace matches neither baseline nor payload
  mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(payload, '.claude', 'rules', 'core.md'), 'core v2\n');
  writeFileSync(join(root, '.claude', 'rules', 'core.md'), 'my local take\n');
  // already applied by hand → identical even though it differs from baseline
  writeFileSync(join(payload, '.claudeignore'), 'scratch/ v2\n');
  writeFileSync(join(root, '.claudeignore'), 'scratch/ v2\n');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.20.0',
    files: {
      '.claude/hooks/session-start.mjs': sha('// template v1\n'),
      '.claude/rules/core.md': sha('core v1\n'),
      '.claudeignore': sha('scratch/ v1\n'),
    },
  }) + '\n');

  const result = classifyUpdate({ root });
  assertTrue(result.hasBaseline, 'hasBaseline true when the baseline exists');
  assertEq(result.updated, ['.claude/hooks/session-start.mjs'], 'workspace==baseline≠payload classifies as updated');
  assertEq(result.differs, ['.claude/rules/core.md'], 'workspace≠baseline≠payload classifies as differs');
  assertEq(result.identical, ['.claudeignore'], 'workspace==payload classifies as identical regardless of baseline');
  assertTrue(!result.removed.includes('.claude/.template-baseline.json'), 'the baseline itself is never a removal');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8b. no baseline (pre-v0.21 workspace): template changes land in differs —
//     the old two-way behavior — and hasBaseline is false so the skill can say
//     the first update asks per file.
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template v2\n');
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// template v1\n');

  const result = classifyUpdate({ root });
  assertTrue(!result.hasBaseline, 'hasBaseline false without a baseline');
  assertEq(result.updated, [], 'nothing classifies as updated without a baseline');
  assertEq(result.differs, ['.claude/hooks/session-start.mjs'], 'template change falls back to differs');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8d. localOnly: the workspace holds a local edit to a file the template did
//     NOT change since the baseline (payload == baseline ≠ workspace). Listed
//     for information only — never differs, never asked about, never applied.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  // locally edited, template unchanged: payload and baseline agree
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template v1\n');
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// my take\n');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.21.0',
    files: { '.claude/hooks/session-start.mjs': sha('// template v1\n') },
  }) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.localOnly, ['.claude/hooks/session-start.mjs'], 'local edit on an unchanged template file is localOnly');
  assertEq(result.differs, [], 'localOnly files are never differs');
  assertEq(result.updated, [], 'localOnly files are never updated');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8e. deletedLocally: the baseline records a file, the payload still ships it,
//     but it is missing from the workspace — deleted locally (or never
//     installed). Reported for a restore offer, not batch-installed as new.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template v2\n');
  // a genuinely new file for contrast: payload ships it, baseline never did
  writeFileSync(join(payload, '.claude', 'skills', 'new-skill', 'SKILL.md'), '# New\n');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.20.0',
    files: { '.claude/hooks/session-start.mjs': sha('// template v1\n') },
  }) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.deletedLocally, ['.claude/hooks/session-start.mjs'], 'baseline-recorded missing file is deletedLocally');
  assertTrue(!result.new.includes('.claude/hooks/session-start.mjs'), 'deletedLocally files are never new');
  assertEq(result.new, ['.claude/skills/new-skill/SKILL.md'], 'a file the baseline never recorded stays new');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8h. modification reasons (gh:194): a path registered in
//     .claude/template-modifications.json's `modifications` map carries its
//     reason on every list where a local divergence is visible — differs,
//     localOnly, deletedLocally, and removed — while unregistered paths stay
//     plain strings, and the registry file itself is never offered as a
//     removal (workspace-owned, the template never ships it).
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  // differs: a registered local edit meeting a template change
  mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(payload, '.claude', 'rules', 'core.md'), 'core v2\n');
  writeFileSync(join(root, '.claude', 'rules', 'core.md'), 'my local take\n');
  // an unregistered differs file for contrast
  writeFileSync(join(payload, '.claude', 'rules', 'other.md'), 'other v2\n');
  writeFileSync(join(root, '.claude', 'rules', 'other.md'), 'other local\n');
  // localOnly: a registered local edit on a file the template didn't touch
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template v1\n');
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// my take\n');
  // deletedLocally: baseline records it, payload ships it, workspace lacks it
  writeFileSync(join(payload, '.claude', 'rules', 'missing.md'), 'missing v2\n');
  // removed: baseline records it, payload dropped it, workspace keeps it
  mkdirSync(join(root, '.claude', 'skills', 'gone'), { recursive: true });
  writeFileSync(join(root, '.claude', 'skills', 'gone', 'SKILL.md'), '# Gone\n');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.22.0',
    files: {
      '.claude/rules/core.md': sha('core v1\n'),
      '.claude/rules/other.md': sha('other v1\n'),
      '.claude/hooks/session-start.mjs': sha('// template v1\n'),
      '.claude/rules/missing.md': sha('missing v1\n'),
      '.claude/skills/gone/SKILL.md': sha('# Gone\n'),
    },
  }) + '\n');
  writeFileSync(join(root, '.claude', 'template-modifications.json'), JSON.stringify({
    localFiles: [],
    modifications: {
      'rules/core.md': 'kept our stricter lint gate',
      'hooks/session-start.mjs': 'local hook tweak',
      'rules/missing.md': 'removed on purpose',
      'skills/gone/SKILL.md': 'kept for the legacy flow',
    },
  }, null, 2) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.differs, [
    { file: '.claude/rules/core.md', reason: 'kept our stricter lint gate' },
    '.claude/rules/other.md',
  ], 'a registered differs entry carries its reason; unregistered ones stay plain');
  assertEq(result.localOnly,
    [{ file: '.claude/hooks/session-start.mjs', reason: 'local hook tweak' }],
    'a registered localOnly entry carries its reason');
  assertEq(result.deletedLocally,
    [{ file: '.claude/rules/missing.md', reason: 'removed on purpose' }],
    'a registered deletedLocally entry carries its reason');
  assertEq(result.removed,
    [{ file: '.claude/skills/gone/SKILL.md', reason: 'kept for the legacy flow' }],
    'a registered removed entry carries its reason');
  assertTrue(!result.removed.some((e) => (typeof e === 'string' ? e : e.file) === '.claude/template-modifications.json'),
    'the registry file itself is never a removal');
  assertEq(result.legacyKeys, [], 'no legacy keys when workspace.json carries none');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8h-b. a reason rides on a userOwned removed entry too, alongside its
//       existing marker fields (gh:194).
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  mkdirSync(join(root, '.claude', 'skills', 'custom'), { recursive: true });
  writeFileSync(join(root, '.claude', 'skills', 'custom', 'SKILL.md'), '# Mine\n');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.22.0',
    files: {},
  }) + '\n');
  writeFileSync(join(root, '.claude', 'template-modifications.json'), JSON.stringify({
    modifications: { 'skills/custom/SKILL.md': 'our team-specific skill' },
  }, null, 2) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.removed,
    [{ file: '.claude/skills/custom/SKILL.md', userOwned: true, reason: 'our team-specific skill' }],
    'a userOwned removal keeps its marker and gains the reason');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8i. staleModifications (gh:194): a registration whose installed file now
//     equals the payload — the workspace already took the template's version
//     — is offered for dropping. A registration whose file still differs, or
//     whose file is absent (a deliberate deletion, explained via
//     deletedLocally), is live and never reports.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
  // took the template's version already: installed == payload
  writeFileSync(join(payload, '.claude', 'rules', 'same.md'), 'v2\n');
  writeFileSync(join(root, '.claude', 'rules', 'same.md'), 'v2\n');
  // still locally edited: differs from the payload
  writeFileSync(join(payload, '.claude', 'rules', 'kept.md'), 'v2\n');
  writeFileSync(join(root, '.claude', 'rules', 'kept.md'), 'ours\n');
  // deleted deliberately: installed missing, payload ships it
  writeFileSync(join(payload, '.claude', 'rules', 'absent.md'), 'v2\n');
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.22.0',
    files: {
      '.claude/rules/same.md': sha('v1\n'),
      '.claude/rules/kept.md': sha('v1\n'),
      '.claude/rules/absent.md': sha('v1\n'),
    },
  }) + '\n');
  writeFileSync(join(root, '.claude', 'template-modifications.json'), JSON.stringify({
    modifications: {
      'rules/same.md': 'took the template back',
      'rules/kept.md': 'still ours',
      'rules/absent.md': 'deleted deliberately',
    },
  }, null, 2) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.staleModifications,
    [{ file: '.claude/rules/same.md', reason: 'took the template back' }],
    'only the registration matching the payload reports stale');
  assertEq(result.deletedLocally,
    [{ file: '.claude/rules/absent.md', reason: 'deleted deliberately' }],
    'an absent registered file is a live deletion decision, not stale');
  assertTrue(!result.staleModifications.some((e) => e.file === '.claude/rules/kept.md'),
    'a still-edited registration is not stale');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8i-a. staleModifications for an activated optional rule (gh:306): the
//       workspace holds the rule as rules/{name}.md while the payload ships
//       rules/{name}.md.skip, so a registration on the active path compares
//       the active file with the payload's .skip. Equal bytes are stale;
//       still-edited ones stay live.
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  mkdirSync(join(payload, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(payload, '.claude', 'rules', 'on.md.skip'), 'v2\n');
  writeFileSync(join(root, '.claude', 'rules', 'on.md'), 'v2\n');
  writeFileSync(join(payload, '.claude', 'rules', 'mine.md.skip'), 'v2\n');
  writeFileSync(join(root, '.claude', 'rules', 'mine.md'), 'ours\n');
  writeFileSync(join(root, '.claude', 'template-modifications.json'), JSON.stringify({
    modifications: {
      'rules/on.md': 'activated and edited, then took the template back',
      'rules/mine.md': 'activated and still ours',
    },
  }, null, 2) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.staleModifications,
    [{ file: '.claude/rules/on.md', reason: 'activated and edited, then took the template back' }],
    'activatedStale: a registered activated rule equal to the payload .skip reports stale');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8i-b. non-file and escaped registry keys (gh:194 review): a key naming a
//       directory — present as a directory on BOTH sides — or one that
//       normalizes away ('.claude/') must not crash the stale check (only
//       regular files compare), and a key escaping .claude/ passes through
//       as ignoredKeys for the operator to fix.
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  // .claude/scripts exists as a directory on both sides
  mkdirSync(join(root, '.claude', 'scripts'), { recursive: true });
  mkdirSync(join(payload, '.claude', 'scripts'), { recursive: true });
  writeFileSync(join(root, '.claude', 'template-modifications.json'), JSON.stringify({
    modifications: {
      scripts: 'a directory key',
      '.claude/': 'normalizes away',
      '../CLAUDE.md': 'a root file the registry does not cover',
    },
  }, null, 2) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.staleModifications, [],
    'directory keys and keys normalizing away never report stale — and never crash');
  assertEq(result.ignoredKeys, ['../CLAUDE.md'],
    'a key escaping .claude/ passes through as ignoredKeys');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8j. registry localFiles exclude removals (gh:194), the legacy
//     workspace.json array still works and reports legacyKeys, and a broken
//     registry surfaces modificationsError without inventing reasons.
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  mkdirSync(join(root, '.claude', 'skills', 'custom'), { recursive: true });
  writeFileSync(join(root, '.claude', 'skills', 'custom', 'SKILL.md'), '# Mine\n');
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template v2\n');
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// my take\n');
  writeFileSync(join(root, '.claude', 'template-modifications.json'), JSON.stringify({
    localFiles: ['skills/custom/**'],
  }, null, 2) + '\n');

  let result = classifyUpdate({ root });
  assertEq(result.removed, [], 'a registry localFiles glob excludes the file from removal');
  assertEq(result.legacyKeys, [], 'no registry file means no legacyKeys either way');
  assertEq(result.modificationsError, undefined, 'no modificationsError on a clean registry');

  // legacy fallback: the same exclusion from workspace.json, with legacyKeys
  // naming what /workspace-update offers to migrate
  rmSync(join(root, '.claude', 'template-modifications.json'));
  writeFileSync(
    join(root, 'workspace.json'),
    JSON.stringify({ workspace: { localFiles: ['skills/custom/**'] } }, null, 2) + '\n',
  );
  result = classifyUpdate({ root });
  assertEq(result.removed, [], 'the legacy workspace.json localFiles array still excludes');
  assertEq(result.legacyKeys, ['localFiles'], 'legacyKeys names the unmigrated workspace.json key');

  // a broken registry: the error surfaces, reasons/exclusions from the file
  // are unavailable, content decisions stay plain — never guessed at — and
  // every removal fails closed as unverifiable: the file's ownership claims
  // cannot be read, so nothing is offered as a plain removal
  mkdirSync(join(root, '.claude', 'skills', 'claimed'), { recursive: true });
  writeFileSync(join(root, '.claude', 'skills', 'claimed', 'SKILL.md'), '# Claimed by the broken registry\n');
  writeFileSync(join(root, '.claude', 'template-modifications.json'), '{ not json\n');
  result = classifyUpdate({ root });
  assertTrue(typeof result.modificationsError === 'string' && result.modificationsError.length > 0,
    'a broken registry reports modificationsError');
  assertEq(result.differs, ['.claude/hooks/session-start.mjs'], 'a broken registry attaches no reasons');
  assertEq(result.removed, [{ file: '.claude/skills/claimed/SKILL.md', unverifiable: true }],
    'a file only the broken registry could claim is never offered as a plain removal');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8f. CRLF: an autocrlf checkout stores CRLF where the payload ships LF. All
//     sides hash with CRLF normalized, so the file classifies as identical —
//     not as locally modified on every update.
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template\n// v2\n');
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// template\r\n// v2\r\n');

  const result = classifyUpdate({ root });
  assertEq(result.identical, ['.claude/hooks/session-start.mjs'], 'a CRLF checkout of an LF payload classifies as identical');
  assertEq(result.differs, [], 'line endings alone never read as local edits');
  assertEq(result.localOnly, [], 'line endings alone never read as local-only edits either');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8g. a declined `updated` batch stays `updated`: writing the baseline keeps
//     the OLD entry when the workspace still holds the baseline content and
//     the payload ships something new, so the change is offered again next
//     update instead of being filed away.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template v2\n');
  // the user declined the update: the workspace keeps the baseline content
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// template v1\n');
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.20.0',
    files: { '.claude/hooks/session-start.mjs': sha('// template v1\n') },
  }) + '\n');

  const before = classifyUpdate({ root });
  assertEq(before.updated, ['.claude/hooks/session-start.mjs'], 'the change presents as updated before the baseline rewrite');

  const r = spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--write-baseline'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  assertEq(r.status, 0, `--write-baseline exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);

  const after = classifyUpdate({ root });
  assertEq(after.updated, ['.claude/hooks/session-start.mjs'], 'an unapplied update still presents as updated after the baseline rewrite');
  assertEq(after.differs, [], 'an unapplied update never demotes to differs');
  assertEq(after.localOnly, [], 'an unapplied update never demotes to localOnly');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 12. config: .mcp.json and .claude/settings.json are never classified by
//     content — never new/updated/differs/identical, whatever the baseline
//     says — and carry a nested key-level diff instead, so the skill merges
//     key by key instead of copying wholesale and wiping the workspace's
//     own MCP servers (gh:186).
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  // Payload .mcp.json: a server the workspace lacks, a server it changed,
  // a server both hold identically, and a template-only top-level key.
  writeFileSync(join(payload, '.mcp.json'), JSON.stringify({
    mcpServers: {
      playwright: { command: 'npx', args: ['@playwright/mcp@v2'] },
      brandnew: { command: 'npx' },
      shared: { command: 'node' },
    },
    enableAllProjectMcpServers: true,
  }, null, 2) + '\n');
  // Workspace .mcp.json: its own server, its own top-level key, a changed
  // playwright, and the identical shared server.
  writeFileSync(join(root, '.mcp.json'), JSON.stringify({
    mcpServers: {
      playwright: { command: 'npx', args: ['@playwright/mcp@v1'] },
      mine: { command: 'npx' },
      shared: { command: 'node' },
    },
    customTopLevel: { a: 1 },
  }, null, 2) + '\n');
  // The bytes differ from the baseline too — irrelevant for a config file.
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.21.0',
    files: {
      '.mcp.json': sha('{"mcpServers":{}}\n'),
      '.claude/settings.json': sha('{}\n'),
    },
  }) + '\n');
  // settings.json: identical on both sides — empty diff, nothing to ask.
  writeFileSync(join(payload, '.claude', 'settings.json'), '{"permissions":{"deny":[]}}\n');
  writeFileSync(join(root, '.claude', 'settings.json'), '{"permissions":{"deny":[]}}\n');

  const result = classifyUpdate({ root });
  assertEq(result.config, [
    { path: '.claude/settings.json', added: [], workspaceOnly: [], changed: [], arrays: [] },
    {
      path: '.mcp.json',
      added: ['enableAllProjectMcpServers', 'mcpServers/brandnew'],
      workspaceOnly: ['customTopLevel', 'mcpServers/mine'],
      changed: ['mcpServers/playwright'],
      arrays: [],
    },
  ], 'config carries the key-level diff at unit depth, sorted paths');
  for (const list of [result.new, result.updated, result.differs, result.identical, result.localOnly, result.removed]) {
    assertTrue(!list.includes('.mcp.json') && !list.includes('.claude/settings.json'),
      'config files never appear in a content list');
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 12b. config with no installed counterpart: nothing of the workspace's is
//      at risk, so the payload's copy can be installed as-is.
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.mcp.json'), '{"mcpServers":{"playwright":{"command":"npx"}}}\n');

  const result = classifyUpdate({ root });
  assertEq(result.config, [{ path: '.mcp.json', notInstalled: true }], 'a missing workspace config flags notInstalled');
  assertTrue(!result.new.includes('.mcp.json'), 'a missing config file is never new');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 12c. broken JSON on either side flags unparseable — the skill must ask,
//      never merge blind and never copy wholesale.
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.mcp.json'), '{ not json\n');
  writeFileSync(join(payload, '.claude', 'settings.json'), '{"hooks":{}}\n');
  writeFileSync(join(root, '.claude', 'settings.json'), '{ also not json\n');

  const result = classifyUpdate({ root });
  assertEq(result.config, [
    { path: '.claude/settings.json', unparseable: true },
    { path: '.mcp.json', unparseable: true },
  ], 'unparseable configs are flagged, one per side');
  assertTrue(!result.differs.includes('.mcp.json'), 'an unparseable config is still never differs');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 12d. Array-valued config keys diff by ELEMENT: hooks event lists and
//      permissions.allow/deny are sets both sides extend, so the skill
//      union-merges them (keep the workspace's elements, add the template's)
//      instead of choosing one side whole — never a `changed` ask (gh:186).
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'a.mjs' }] },
        { matcher: 'Edit', hooks: [] },
      ],
    },
    permissions: { allow: ['Bash(node:*)', 'WebFetch'], deny: ['Bash(rm:*)'] },
  }) + '\n');
  writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'a.mjs' }] },
        { matcher: 'Read', hooks: [] },
      ],
    },
    permissions: { allow: ['Bash(node:*)', 'Bash(git:*)'], deny: [] },
  }) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.config, [{
    path: '.claude/settings.json',
    added: [],
    workspaceOnly: [],
    changed: [],
    arrays: [
      {
        path: 'hooks/PreToolUse',
        added: [{ matcher: 'Edit', hooks: [] }],
        workspaceOnly: [{ matcher: 'Read', hooks: [] }],
      },
      { path: 'permissions/allow', added: ['WebFetch'], workspaceOnly: ['Bash(git:*)'] },
      { path: 'permissions/deny', added: ['Bash(rm:*)'], workspaceOnly: [] },
    ],
  }], 'arrays diff by element with the key path, never as changed');
}

// 13. Baseline resolution order (gh:186): the workspace's own baseline
//     wins, the payload's .template-baseline.reconstructed.json (staged by
//     --upgrade for pre-baseline workspaces) is the fallback an explicit
//     --baseline overrides, and a corrupt root baseline counts as absent.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template v2\n');
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// template v1\n');
  writeFileSync(join(payload, '.template-baseline.reconstructed.json'), JSON.stringify({
    templateVersion: '0.20.0',
    reconstructed: true,
    files: { '.claude/hooks/session-start.mjs': sha('// template v1\n') },
  }) + '\n');

  // no root baseline: the payload's reconstructed one drives three-way
  // classification — the worktree-flow case, where <root> is a worktree
  // that cannot see the launcher's files
  let result = classifyUpdate({ root });
  assertTrue(result.hasBaseline, 'the payload reconstructed baseline is found without a root one');
  assertEq(result.baselineSource, '.workspace-update/.template-baseline.reconstructed.json',
    'baselineSource names the reconstructed file');
  assertTrue(result.baselineReconstructed, 'baselineReconstructed flags a reconstructed baseline');
  assertEq(result.updated, ['.claude/hooks/session-start.mjs'],
    'the reconstructed baseline drives three-way classification (updated, not differs)');

  // a root baseline wins over the payload fallback
  writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
    templateVersion: '0.19.0',
    files: { '.claude/hooks/session-start.mjs': sha('// something else\n') },
  }) + '\n');
  result = classifyUpdate({ root });
  assertEq(result.baselineSource, '.claude/.template-baseline.json',
    'the root baseline wins over the payload fallback');
  assertTrue(!result.baselineReconstructed, 'the root baseline is not flagged reconstructed');
  assertEq(result.differs, ['.claude/hooks/session-start.mjs'],
    'the root baseline hashes drive classification, not the reconstructed ones');

  // an explicit --baseline beats both, on the CLI as in the API
  const explicit = join(root, 'explicit-baseline.json');
  writeFileSync(explicit, JSON.stringify({
    templateVersion: '0.20.0',
    files: { '.claude/hooks/session-start.mjs': sha('// template v1\n') },
  }) + '\n');
  result = classifyUpdate({ root, baseline: explicit });
  assertEq(result.baselineSource, explicit, 'an explicit baseline wins');
  assertEq(result.updated, ['.claude/hooks/session-start.mjs'], 'the explicit baseline drives classification');
  const cli = spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--baseline', explicit],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  assertEq(cli.status, 0, `CLI accepts --baseline (stderr: ${cli.stderr.trim().slice(0, 200)})`);
  assertEq(JSON.parse(cli.stdout).baselineSource, explicit, 'CLI --baseline drives classification');

  // a corrupt root baseline counts as absent — the fallback applies
  writeFileSync(join(root, '.claude', '.template-baseline.json'), '{ broken\n');
  result = classifyUpdate({ root });
  assertEq(result.baselineSource, '.workspace-update/.template-baseline.reconstructed.json',
    'a corrupt root baseline falls through to the reconstructed one');
  assertEq(result.updated, ['.claude/hooks/session-start.mjs'],
    'the reconstructed baseline classifies after a corrupt root file');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 14. implicitDefaults (gh:190): the canonical budget was an implicit default
//     only between v0.15.0-beta.1 (which introduced it — absent meant a
//     40960-byte budget) and v0.19.0-beta.0 (which made it opt-in — absent
//     means off since). An upgrade from inside that window into a workspace
//     that never wrote the key reports it, so the skill writes the value
//     explicitly instead of letting trimming silently stop. Outside the window
//     nothing reports: before v0.15 there was no budget to preserve, and
//     reporting one would turn trimming ON. Prerelease ordering must hold on
//     both edges: 0.15.0-beta.1 is inside, 0.19.0-beta.0 is not.
{
  const mk = (fromVersion, workspace) => {
    const root = setupWorkspace();
    const payload = setupPayload(root);
    if (fromVersion !== null) {
      writeFileSync(join(payload, '.manifest.json'), JSON.stringify({ fromVersion, templateVersion: '0.23.0-beta.0' }) + '\n');
    }
    if (workspace !== undefined) {
      writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace }, null, 2) + '\n');
    }
    return classifyUpdate({ root }).implicitDefaults;
  };
  const expected = [{
    key: 'canonicalBudgetBytes',
    value: 40960,
    reason: 'absent meant a 40960-byte canonical budget before v0.19 and means off since — write the value explicitly or trimming silently stops',
  }];
  assertEq(mk('0.14.0-beta.3', { name: 'demo' }), [], 'fromVersion 0.14.0-beta.3 does not — no budget existed to preserve');
  assertEq(mk('0.15.0-beta.1', { name: 'demo' }), expected, 'fromVersion 0.15.0-beta.1 reports the lost implicit default');
  assertEq(mk('0.17.2', { name: 'demo' }), expected, 'fromVersion 0.17.2 reports it too');
  assertEq(mk('0.18.2', { name: 'demo' }), expected, 'fromVersion 0.18.2 reports it too — still inside the window');
  assertEq(mk('0.19.0', { name: 'demo' }), [], 'fromVersion 0.19.0 does not — absent already meant off');
  assertEq(mk('0.19.0-beta.0', { name: 'demo' }), [], 'fromVersion 0.19.0-beta.0 does not — the beta that shipped the change');
  assertEq(mk('0.15.0-beta.1', { name: 'demo', canonicalBudgetBytes: 40960 }), [],
    'an explicit key is never reported, whatever the fromVersion');
  assertEq(mk(null, { name: 'demo' }), [], 'no manifest means nothing to infer');
  assertEq(mk('0.15.0-beta.1', undefined), [], 'no workspace.json means nowhere to write the key');
}

// 15. --write-baseline resolves its previous baseline the same way: in the
//     worktree flow (root has no baseline yet) a declined update keeps its
//     old entry from the payload's reconstructed baseline, instead of the
//     change being silently filed away as applied.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template v2\n');
  writeFileSync(join(payload, '.manifest.json'), JSON.stringify({ templateVersion: '0.22.0' }) + '\n');
  // the user declined the update: the workspace keeps the old content
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// template v1\n');
  writeFileSync(join(payload, '.template-baseline.reconstructed.json'), JSON.stringify({
    templateVersion: '0.20.0',
    reconstructed: true,
    files: { '.claude/hooks/session-start.mjs': sha('// template v1\n') },
  }) + '\n');

  const r = spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--write-baseline'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  assertEq(r.status, 0, `--write-baseline exits 0 with a reconstructed previous (stderr: ${r.stderr.trim().slice(0, 200)})`);
  const baseline = JSON.parse(readFileSync(join(root, '.claude', '.template-baseline.json'), 'utf8'));
  assertEq(baseline.files['.claude/hooks/session-start.mjs'], sha('// template v1\n'),
    'a declined update keeps its old hash from the payload reconstructed baseline');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8c. staleTests: *.test.mjs under .claude/ with no payload counterpart are
//     listed for removal, never counted as template removals.
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template\n');
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// template\n');
  mkdirSync(join(root, '.claude', 'scripts'), { recursive: true });
  writeFileSync(join(root, '.claude', 'scripts', 'helper.test.mjs'), '// stale\n');
  mkdirSync(join(root, '.claude', 'worktrees', 'fix-x'), { recursive: true });
  writeFileSync(join(root, '.claude', 'worktrees', 'fix-x', 'nested.test.mjs'), '// inside a worktree\n');
  // a test the payload DOES carry is not stale — it updates with the template
  mkdirSync(join(payload, '.claude', 'scripts'), { recursive: true });
  writeFileSync(join(payload, '.claude', 'scripts', 'current.test.mjs'), '// current\n');
  writeFileSync(join(root, '.claude', 'scripts', 'current.test.mjs'), '// current\n');

  const result = classifyUpdate({ root });
  assertEq(result.staleTests, ['.claude/scripts/helper.test.mjs'], 'staleTests lists orphaned test files only');
  assertEq(result.removed, [], 'test files are never template removals');
  assertTrue(result.identical.includes('.claude/scripts/current.test.mjs'), 'a payload-carried test classifies normally');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 8d. A test the workspace claims in the registry's localFiles is its own:
//     never listed as stale, so no update offers to delete it (gh:256).
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template\n');
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// template\n');
  mkdirSync(join(root, '.claude', 'scripts'), { recursive: true });
  writeFileSync(join(root, '.claude', 'scripts', 'own-token.test.mjs'), '// our own test\n');
  writeFileSync(join(root, '.claude', 'scripts', 'helper.test.mjs'), '// stale\n');
  writeFileSync(join(root, '.claude', 'template-modifications.json'), JSON.stringify({
    localFiles: ['scripts/own-token.test.mjs'],
    modifications: {},
  }) + '\n');

  const result = classifyUpdate({ root });
  assertEq(result.staleTests, ['.claude/scripts/helper.test.mjs'], 'a claimed test is not stale; an unclaimed one still is');
  assertTrue(!result.removed.some((e) => (typeof e === 'string' ? e : e.file) === '.claude/scripts/own-token.test.mjs'),
    'a claimed test is not a removal either');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 9. CLI --write-baseline: records the payload hashes (the template's content,
//    regardless of what the workspace holds) and prints a confirmation.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, '.manifest.json'), JSON.stringify({ templateVersion: '0.21.0' }) + '\n');
  writeFileSync(join(payload, '.claude', 'hooks', 'session-start.mjs'), '// template v2\n');
  // the user kept a local edit; the baseline must still record the payload hash
  writeFileSync(join(root, '.claude', 'hooks', 'session-start.mjs'), '// my version\n');
  writeFileSync(join(root, '.claude', 'skills', 'kept', 'SKILL.md'), '# Same\n');
  writeFileSync(join(payload, '.claude', 'skills', 'kept', 'SKILL.md'), '# Same\n');

  const r = spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--write-baseline'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  assertEq(r.status, 0, `--write-baseline exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
  const parsed = JSON.parse(r.stdout);
  assertEq(parsed.written, true, 'confirmation JSON says written');
  assertEq(parsed.templateVersion, '0.21.0', 'confirmation carries the payload version');
  const baseline = JSON.parse(readFileSync(join(root, '.claude', '.template-baseline.json'), 'utf8'));
  assertEq(baseline.templateVersion, '0.21.0', 'baseline records the payload version');
  assertEq(baseline.files['.claude/hooks/session-start.mjs'], sha('// template v2\n'),
    'a kept local edit records the PAYLOAD hash — the divergence stays visible next update');
  assertEq(baseline.files['.claude/skills/kept/SKILL.md'], sha('# Same\n'), 'applied files record the payload hash too');
  assertTrue(Object.keys(baseline.files).every((k) => !k.endsWith('.test.mjs')), 'tests are never baselined');

  // with the fresh baseline, the same workspace classifies the kept file as
  // localOnly — the divergence is visible but the template didn't change the
  // file since, so it is listed for information, never re-asked per file
  const result = classifyUpdate({ root });
  assertEq(result.localOnly, ['.claude/hooks/session-start.mjs'], 'kept local edit reads as localOnly against the payload-hash baseline');
  assertEq(result.differs, [], 'nothing reads as differs');
  assertEq(result.updated, [], 'nothing reads as updated');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 10. mergeClaudeMd — template lines update, workspace lines survive
{
  const current = [
    '## Workspace: demo',
    '',
    'This is a claude-workspace.',
    '',
    '## Skills',
    '- `/start-work [handoff|blank]` — begin a work session (reworded locally)',
    '- `/my-skill` — added by this workspace',
    '',
    '## Local Conventions',
    'Deploy on Fridays only.',
    '',
  ].join('\n') + '\n';
  const next = [
    '## Workspace: demo',
    '',
    'This is a claude-workspace. All conventions are defined in .claude/rules/.',
    '',
    '## Skills',
    '- `/start-work [handoff|blank]` — begin a work session',
    '- `/brand-new` — shipped by the new template',
    '',
    '## Freshness',
    'New template section.',
    '',
  ].join('\n') + '\n';

  const merged = mergeClaudeMd(current, next);
  const lines = merged.split('\n');
  assertTrue(merged.includes('All conventions are defined in .claude/rules/.'), 'template prose lines update');
  assertTrue(lines.includes('- `/start-work [handoff|blank]` — begin a work session'),
    'a skill entry the template reworded takes the template line (matched by /name)');
  assertTrue(!merged.includes('reworded locally'), 'the workspace stale rewording of that entry is dropped');
  assertTrue(lines.includes('- `/my-skill` — added by this workspace'), 'a workspace-only skill entry is kept');
  assertTrue(lines.includes('- `/brand-new` — shipped by the new template'), 'a new template entry lands');
  assertTrue(merged.includes('## Local Conventions') && merged.includes('Deploy on Fridays only.'),
    'a workspace-only section survives');
  assertTrue(merged.includes('## Freshness') && merged.includes('New template section.'),
    'a new template section is appended');
  assertTrue(merged.indexOf('## Local Conventions') < merged.indexOf('## Freshness'),
    'workspace sections keep their place before appended template sections');
}

// 10b. mergeClaudeMd — identical inputs round-trip byte-for-byte
{
  const text = readFileSync(join(here, '..', '..', '..', '..', 'CLAUDE.md.tmpl'), 'utf8')
    .replace(/\{\{project-name\}\}/g, 'demo');
  assertEq(mergeClaudeMd(text, text), text, 'merging a file with itself changes nothing');
  assertEq(mergeClaudeMd('', text), text, 'an empty current file takes the template as-is');
}

// 10c. mergeClaudeMd — any `## Workspace:` heading is the same section: a
//      renamed workspace merges its intro with the template's instead of
//      keeping two intro sections side by side.
{
  const current = '## Workspace: old-name\n\nIntro prose.\n\n## Skills\n- `/a` — one\n';
  const next = '## Workspace: new-name\n\nIntro prose, reworded.\n\n## Skills\n- `/a` — one\n';
  const merged = mergeClaudeMd(current, next);

  const introHeadings = merged.split('\n').filter((l) => l.startsWith('## Workspace:'));
  assertEq(introHeadings, ['## Workspace: new-name'], 'one intro heading survives, the template\'s wording wins');
  assertTrue(merged.includes('Intro prose, reworded.'), 'the template intro body lands');
  assertTrue(
    merged.indexOf('Intro prose, reworded.') < merged.indexOf('Intro prose.'),
    'the workspace\'s old intro line is kept only as a trailing line of the merged section, never as a second intro section',
  );
}

// 10d. mergeClaudeMd — `## ` lines inside fenced code blocks are content, not
//      section headings.
{
  const current = [
    '## Skills',
    'Example config:',
    '',
    '```markdown',
    '## Workspace: fake',
    'not a heading',
    '```',
    '',
    '## Notes',
    'Real section.',
  ].join('\n') + '\n';
  const next = '## Skills\n- `/a` — one\n';
  const merged = mergeClaudeMd(current, next);

  assertTrue(merged.includes('## Workspace: fake') && merged.includes('not a heading'),
    'the fenced pseudo-heading stays inside its section');
  assertTrue(merged.indexOf('## Workspace: fake') < merged.indexOf('## Notes'),
    'content after a fenced pseudo-heading stays in the enclosing section');
  const fakeIdx = merged.split('\n').indexOf('## Workspace: fake');
  assertTrue(
    fakeIdx > 0 && merged.split('\n')[fakeIdx - 1] === '```markdown',
    'the pseudo-heading stays fenced content (the line before it is the fence opener)',
  );
}

// 10e. mergeClaudeMd — line endings follow the current file: CRLF in, CRLF out
{
  const current = '## Skills\r\n- `/a` — ours\r\n- `/b` — mine\r\n';
  const next = '## Skills\n- `/a` — theirs\n';
  const merged = mergeClaudeMd(current, next);

  assertTrue(merged.includes('\r\n'), 'a CRLF workspace file merges to CRLF');
  assertTrue(!/[^\r]\n/.test(merged), 'no bare LF sneaks into a CRLF result');
  assertTrue(merged.includes('- `/a` — theirs\r\n'), 'template lines arrive, re-wrapped in CRLF');
  assertTrue(merged.includes('- `/b` — mine\r\n'), 'workspace lines keep their CRLF');
}

// 10e'. mergeClaudeMd — a current file with no lines of its own yet has no
//       line endings to follow, so it takes the template's: a CRLF template
//       (an autocrlf checkout, or a payload packed from one) is not silently
//       re-wrapped to LF on its way into a fresh workspace.
{
  const next = '## Workspace: demo\r\n\r\nIntro.\r\n\r\n## Skills\r\n- `/a` — theirs\r\n';
  assertEq(mergeClaudeMd('', next), next, 'an empty current file keeps a CRLF template\'s line endings');
  assertEq(mergeClaudeMd(null, next), next, 'an absent current file keeps a CRLF template\'s line endings');
  assertEq(mergeClaudeMd('  \n\n', next), next, 'a blank current file keeps a CRLF template\'s line endings');
  const lf = '## Workspace: demo\n\nIntro.\n\n## Skills\n- `/a` — theirs\n';
  assertEq(mergeClaudeMd('', lf), lf, 'an LF template still arrives with LF');
  assertEq(mergeClaudeMd('', lf), mergeClaudeMd(null, lf), 'empty and absent current files give the same result');
}

// 11. CLI --merge-claude-md — substitutes {{project-name}}, merges with the
//     workspace's CLAUDE.md, and prints JSON { claudeMd, droppedIncludes,
//     droppedLines, missingIncludes }: the merged text; the retired @-includes
//     and prose lines it dropped from the workspace's copy because this
//     payload no longer ships them (gh:196); and every `@{path}` include the
//     file carries whose target is absent at the root, minus machine-local
//     local-only-* targets (gh:190).
{
  const root = setupWorkspace();
  const payload = setupPayload(root);
  writeFileSync(join(payload, 'CLAUDE.md.tmpl'), '## Workspace: {{project-name}}\n\n## Skills\n- `/start-work` — begin\n');
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace: { name: 'acme' } }) + '\n');
  writeFileSync(join(root, 'CLAUDE.md'), '## Workspace: acme\n\n## Skills\n- `/start-work` — begin\n- `/acme-deploy` — ours\n');

  const r = spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--merge-claude-md'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  assertEq(r.status, 0, `--merge-claude-md exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
  const parsed = JSON.parse(r.stdout);
  assertTrue(parsed.claudeMd.includes('## Workspace: acme'), '{{project-name}} substituted from workspace.json');
  assertTrue(parsed.claudeMd.includes('- `/acme-deploy` — ours'), 'workspace skill entries survive the CLI merge');
  assertEq(parsed.missingIncludes, [], 'no include lines in the merge, nothing missing');
  assertEq(parsed.droppedIncludes, [], 'nothing retired to drop when the workspace carries no retired include');
  assertEq(parsed.droppedLines, [], 'nothing retired to drop when the workspace carries no retired prose');
  assertTrue(readFileSync(join(root, 'CLAUDE.md'), 'utf8').includes('## Workspace: acme'),
    'the mode prints only — the workspace file is untouched until the skill writes it');

  // gained includes: only absent, non-machine-local targets report — the
  // merged text still carries every line, the decision is the skill's
  const gained = setupWorkspace();
  const gainedPayload = setupPayload(gained);
  writeFileSync(
    join(gainedPayload, 'CLAUDE.md.tmpl'),
    '## Workspace: {{project-name}}\n\n@CODEBASE.md\n@workspace.json\n@local-only-draft.md\n',
  );
  writeFileSync(join(gained, 'workspace.json'), JSON.stringify({ workspace: { name: 'acme' } }) + '\n');
  writeFileSync(join(gained, 'CLAUDE.md'), '## Workspace: acme\n');
  const r3 = spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', gained, '--payload', gainedPayload, '--merge-claude-md'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  assertEq(r3.status, 0, `--merge-claude-md with gained includes exits 0 (stderr: ${r3.stderr.trim().slice(0, 200)})`);
  const parsed3 = JSON.parse(r3.stdout);
  assertEq(parsed3.missingIncludes, ['CODEBASE.md'],
    'only the absent non-machine-local include reports, in line order');
  for (const line of ['@CODEBASE.md', '@workspace.json', '@local-only-draft.md']) {
    assertTrue(parsed3.claudeMd.includes(line), `the merged text carries ${line} — reporting never drops it`);
  }
  assertEq(parsed3.droppedIncludes, [],
    'an include this payload still ships is never dropped, only merged');

  // retired include: the workspace carries @workspace.json, the payload's
  // template no longer does — the merge drops the line and names it (gh:196)
  const retired = setupWorkspace();
  const retiredPayload = setupPayload(retired);
  writeFileSync(
    join(retiredPayload, 'CLAUDE.md.tmpl'),
    '## Workspace: {{project-name}}\n\n## Workspace Config\n@local-only-template-freshness.md\n',
  );
  writeFileSync(join(retired, 'workspace.json'), JSON.stringify({ workspace: { name: 'acme' } }) + '\n');
  writeFileSync(
    join(retired, 'CLAUDE.md'),
    '## Workspace: acme\n\n## Workspace Config\n@workspace.json\n@local-only-template-freshness.md\n\n## Skills\n- `/acme-deploy` — ours\n',
  );
  const r4 = spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', retired, '--payload', retiredPayload, '--merge-claude-md'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  assertEq(r4.status, 0, `--merge-claude-md with a retired include exits 0 (stderr: ${r4.stderr.trim().slice(0, 200)})`);
  const parsed4 = JSON.parse(r4.stdout);
  assertEq(parsed4.droppedIncludes, ['workspace.json'],
    'the retired include the workspace still carries is named in droppedIncludes');
  assertTrue(!parsed4.claudeMd.includes('@workspace.json'),
    'the merged text no longer carries the retired include');
  assertTrue(parsed4.claudeMd.includes('@local-only-template-freshness.md'),
    'the include the template still ships survives the merge');
  assertTrue(parsed4.claudeMd.includes('- `/acme-deploy` — ours'),
    'workspace content around the dropped line survives');

  // the code map's include (gh:235): the template no longer ships it, so the
  // workspace's line stays only while CODEBASE.md exists
  for (const hasMap of [false, true]) {
    const ws = setupWorkspace();
    const wsPayload = setupPayload(ws);
    writeFileSync(join(wsPayload, 'CLAUDE.md.tmpl'), '## Workspace: {{project-name}}\n\n## Team Knowledge\n@workspace-context/canonical.md\n');
    writeFileSync(join(ws, 'workspace.json'), JSON.stringify({ workspace: { name: 'acme' } }) + '\n');
    writeFileSync(join(ws, 'CLAUDE.md'), '## Workspace: acme\n\n## Team Knowledge\n@CODEBASE.md\n@workspace-context/canonical.md\n');
    mkdirSync(join(ws, 'workspace-context'), { recursive: true });
    writeFileSync(join(ws, 'workspace-context', 'canonical.md'), '# c\n');
    if (hasMap) writeFileSync(join(ws, 'CODEBASE.md'), '# Code map\n');
    const run = spawnSync(
      process.execPath,
      [join(here, 'classify-update.mjs'), '--root', ws, '--payload', wsPayload, '--merge-claude-md'],
      { cwd: tmpdir(), encoding: 'utf8' },
    );
    const out = JSON.parse(run.stdout);
    if (hasMap) {
      assertEq([out.droppedIncludes, out.missingIncludes], [[], []], 'a workspace with a code map keeps @CODEBASE.md as its own line');
      assertTrue(out.claudeMd.includes('@CODEBASE.md'), 'and the merged text still carries it');
    } else {
      assertEq([out.droppedIncludes, out.missingIncludes], [['CODEBASE.md'], []], 'with no code map, @CODEBASE.md is dropped and named, never reported missing');
      assertTrue(!out.claudeMd.includes('@CODEBASE.md'), 'and the merged text no longer carries it');
    }
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // same drop under CRLF: stripping the line must not rewrite the file's EOLs
  const crlf = setupWorkspace();
  const crlfPayload = setupPayload(crlf);
  writeFileSync(
    join(crlfPayload, 'CLAUDE.md.tmpl'),
    '## Workspace: {{project-name}}\n\n## Workspace Config\n@local-only-template-freshness.md\n',
  );
  writeFileSync(join(crlf, 'workspace.json'), JSON.stringify({ workspace: { name: 'acme' } }) + '\n');
  writeFileSync(
    join(crlf, 'CLAUDE.md'),
    '## Workspace: acme\r\n\r\n## Workspace Config\r\n@workspace.json\r\n@local-only-template-freshness.md\r\n',
  );
  const r5 = spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', crlf, '--payload', crlfPayload, '--merge-claude-md'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  assertEq(r5.status, 0, `--merge-claude-md with a retired include under CRLF exits 0 (stderr: ${r5.stderr.trim().slice(0, 200)})`);
  const parsed5 = JSON.parse(r5.stdout);
  assertEq(parsed5.droppedIncludes, ['workspace.json'], 'CRLF retires the include too');
  assertTrue(!/[^\r]\n/.test(parsed5.claudeMd), 'no bare LF sneaks into the CRLF result');
  assertTrue(!parsed5.claudeMd.includes('@workspace.json'), 'the retired include is gone under CRLF as well');
  rmSync(retired, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(crlf, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // Retired prose. A line the template shipped in an earlier version, no
  // longer carries, and that is no longer true would otherwise be kept as a
  // line of the workspace's own — in every workspace that upgrades, beside
  // the line that replaced it. So it is dropped, and named. A line can be
  // retired two ways: word for word, or by the shape that makes it the
  // template's. What the cases share:
  const launcherLine = '- This root is the launcher — all work happens in workspace worktrees at `work-sessions/{name}/workspace/`';
  const sessionLine = '- Each session is a self-contained folder at `work-sessions/{name}/` containing the worktree, nested project worktrees, and the session tracker';
  // The session lifecycle's skill-list entries, as every template that
  // shipped them wrote them.
  const pauseLine = '- `/pause-work` — suspend work, push, draft PR';
  const syncLine = '- `/sync-work` — push branches without ceremony';
  const startQuick = '- `/start-work` to start a task';
  const startSkill = '- `/start-work [issue|handoff|blank]` — start a task, or resume one this chat already has';
  // The compaction line, before and after. The template reworded it instead
  // of dropping it, and plain prose that was reworded is kept in the
  // workspace's old wording — so the old one has to be retired by shape.
  const compactLine = "Files in `workspace-context/`, the session tracker (`session.md`) or chat drawer (`workspace-scratchpad/chats/{chat}/`), and any `design-*.md`/`plan-*.md` survive compaction — they're on disk; re-read them on demand.";
  const newCompactLine = "Files in `workspace-context/` or the chat drawer (`workspace-scratchpad/chats/{chat}/`), and any `design-*.md`/`plan-*.md` in them, survive compaction — they're on disk; re-read them on demand.";
  const taskTemplate = [
    '## Workspace: {{project-name}}',
    '',
    '## Quick Reference',
    '- This root is the launcher — all work happens in task worktrees',
    startQuick,
    '- From root: only `local-only-*` is writable',
    '',
    '## Skills',
    startSkill,
    '',
    '## Compact Instructions',
    '',
    'When auto-compacting context, preserve in the summary:',
    '',
    newCompactLine,
    '',
  ].join('\n');
  // One --merge-claude-md run: a workspace whose CLAUDE.md is `lines` joined
  // with `eol`, merged with `template`. Returns the parsed JSON with the
  // workspace root beside it; the caller removes the root.
  const mergeWith = (lines, template, eol = '\n') => {
    const root = setupWorkspace();
    const payload = setupPayload(root);
    writeFileSync(join(payload, 'CLAUDE.md.tmpl'), template);
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace: { name: 'acme' } }) + '\n');
    writeFileSync(join(root, 'CLAUDE.md'), lines.join(eol));
    const r = spawnSync(
      process.execPath,
      [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--merge-claude-md'],
      { cwd: tmpdir(), encoding: 'utf8' },
    );
    assertEq(r.status, 0, `--merge-claude-md exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    return { root, ...JSON.parse(r.stdout) };
  };
  const gone = (parsed, line, why) => {
    const merged = parsed.claudeMd.split(/\r?\n/);
    assertTrue(!merged.includes(line) && !merged.includes('  ' + line), why);
  };

  // Word for word: the launcher bullet is named once however often it
  // appears and gone with its indented copy. A copy the workspace reworded
  // is its own line and stays.
  const reworded = launcherLine.replace('all work happens', 'most work happens');
  const wordForWord = mergeWith(
    ['## Workspace: acme', '', '## Quick Reference', launcherLine, '  ' + launcherLine, reworded, '- From root: only `local-only-*` is writable', ''],
    taskTemplate,
  );
  assertEq(wordForWord.droppedLines, [launcherLine],
    'the retired line the workspace still carries is named once, however often it appears');
  gone(wordForWord, launcherLine, 'the retired bullet is gone, indented copy included');
  assertTrue(wordForWord.claudeMd.includes(reworded), 'a copy the workspace reworded is its own line and survives');
  assertTrue(wordForWord.claudeMd.includes('- This root is the launcher — all work happens in task worktrees'),
    "the template's replacement is what remains");
  rmSync(wordForWord.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // Word for word, again: the plugin bullet as the template first worded it
  // (gh:267). The template reworded it — "folder trust" became the folder's
  // own trust, because a trusted parent folder does not load the plugin — and
  // plain prose that was reworded is kept in its old wording from the end of
  // the section, so an upgraded workspace would carry the bullet twice. The
  // template as it ships supplies both wordings: what the earlier template
  // wrote is its bullet with the new clause put back to the old one.
  const bulletStart = '- Ulysses commands come from the plugin at `.claude/skills/ulysses/`.';
  const newClause = "this folder's own trust (a parent's is not enough),";
  const oldClause = 'folder trust,';
  const pluginBulletNow = readFileSync(join(here, '..', '..', '..', '..', 'CLAUDE.md.tmpl'), 'utf8')
    .split(/\r?\n/)
    .find((line) => line.startsWith(bulletStart));
  assertTrue(typeof pluginBulletNow === 'string' && pluginBulletNow.includes(newClause),
    'the template ships the plugin bullet with the clause about the folder\'s own trust');
  const pluginBulletBefore = pluginBulletNow.replace(newClause, oldClause);
  const pluginTemplate = [
    '## Workspace: {{project-name}}',
    '',
    '## Quick Reference',
    startQuick,
    pluginBulletNow,
    '',
  ].join('\n');
  const pluginTrust = mergeWith(
    ['## Workspace: acme', '', '## Quick Reference', startQuick, pluginBulletBefore, '  ' + pluginBulletBefore, ''],
    pluginTemplate,
  );
  assertEq(pluginTrust.droppedLines, [pluginBulletBefore],
    'the plugin bullet as the template first worded it is named once, however often it appears');
  gone(pluginTrust, pluginBulletBefore, 'that bullet is gone, indented copy included');
  assertEq(
    pluginTrust.claudeMd.split(/\r?\n/).filter((line) => line.startsWith(bulletStart)),
    [pluginBulletNow],
    "after an update the template's bullet is the only one left",
  );
  rmSync(pluginTrust.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // The whole file, then. A workspace that still carries the previous
  // template's CLAUDE.md, untouched, comes out of the update with the new
  // template's: one line is named as dropped, and nothing is duplicated.
  const previousTemplate = readFileSync(join(here, '..', '..', '..', '..', 'CLAUDE.md.tmpl'), 'utf8')
    .replace(newClause, oldClause);
  const wholeTemplate = readFileSync(join(here, '..', '..', '..', '..', 'CLAUDE.md.tmpl'), 'utf8');
  const whole = mergeWith(
    previousTemplate.replace(/\{\{project-name\}\}/g, 'acme').split('\n'),
    wholeTemplate,
  );
  assertEq(whole.droppedLines, [pluginBulletBefore],
    'upgrading the previous template names the one line the two differ by');
  assertEq(whole.claudeMd, wholeTemplate.replace(/\{\{project-name\}\}/g, 'acme'),
    "a workspace on the previous template ends the update with the new template's CLAUDE.md, word for word");
  rmSync(whole.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // As with any line retired word for word, a copy the workspace reworded is
  // its own: it is not named, and it stays beside the template's.
  const oursPluginBullet = pluginBulletNow.replace(newClause, 'our own wording,');
  const ownPlugin = mergeWith(
    ['## Workspace: acme', '', '## Quick Reference', oursPluginBullet, ''],
    pluginTemplate,
  );
  assertEq(ownPlugin.droppedLines, [], 'a reworded copy of the plugin bullet is not the template\'s line, and is not named');
  assertTrue(ownPlugin.claudeMd.includes(oursPluginBullet) && ownPlugin.claudeMd.includes(pluginBulletNow),
    'a reworded copy of the plugin bullet survives beside the template\'s');
  rmSync(ownPlugin.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // A payload whose template still ships the first wording — an older one,
  // applied to an older workspace — merges it like any other template line.
  const stillShips = mergeWith(
    ['## Workspace: acme', '', '## Quick Reference', startQuick, pluginBulletBefore, ''],
    ['## Workspace: {{project-name}}', '', '## Quick Reference', startQuick, pluginBulletBefore, ''].join('\n'),
  );
  assertEq(stillShips.droppedLines, [], 'a payload that still ships the first wording retires nothing');
  assertEq(stillShips.claudeMd.split('\n').filter((line) => line.startsWith(bulletStart)), [pluginBulletBefore],
    'and the bullet is merged as the template\'s own line');
  rmSync(stillShips.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // By shape: the session lifecycle's four lines, exactly as the templates
  // shipped them. Kept, they would advertise skills that no longer exist and
  // a layout nothing writes to.
  const lifecycle = mergeWith(
    [
      '## Workspace: acme',
      '',
      '## Quick Reference',
      sessionLine,
      '  ' + sessionLine,
      '',
      '## Skills',
      pauseLine,
      '  ' + pauseLine,
      syncLine,
      '- `/acme-deploy` — ours',
      '',
      '## Compact Instructions',
      '',
      compactLine,
      '',
    ],
    taskTemplate,
  );
  assertEq(lifecycle.droppedLines, [pauseLine, syncLine, sessionLine, compactLine],
    'each retired line is named once, in the wording the workspace carries, however often it appears');
  for (const line of [pauseLine, syncLine, sessionLine, compactLine]) {
    gone(lifecycle, line, `retired by shape, indented copy included: ${line}`);
  }
  assertTrue(lifecycle.claudeMd.includes('- `/acme-deploy` — ours'), "a skill entry of the workspace's own survives beside them");
  assertEq(lifecycle.claudeMd.split('\n').filter((l) => l === newCompactLine).length, 1,
    "the template's reworded compaction line is there once, with no stale copy beside it");
  assertTrue(!lifecycle.claudeMd.includes('session.md'), 'nothing in the merged file names a session tracker');
  rmSync(lifecycle.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // By shape, across small wording differences: another description,
  // argument hint, bullet character, separator and tail.
  const rewordedPause = '- `/pause-work [name]` – suspend the current session (our wording)';
  const rewordedSync = '* `/sync-work`: push it all';
  const rewordedSession = '- Each session is a self-contained folder at `work-sessions/{name}/` — our own tail';
  const rewordedLines = mergeWith(
    ['## Workspace: acme', '', '## Quick Reference', rewordedSession, '', '## Skills', rewordedPause, rewordedSync, ''],
    taskTemplate,
  );
  assertEq(rewordedLines.droppedLines, [rewordedPause, rewordedSync, rewordedSession],
    'a reworded description, argument hint, bullet character or separator does not rescue the line');
  for (const line of [rewordedPause, rewordedSync, rewordedSession]) {
    assertTrue(!rewordedLines.claudeMd.includes(line), `reworded, and still retired: ${line}`);
  }
  rmSync(rewordedLines.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // Never a line of the workspace's own. Prose that mentions a removed skill
  // is not an entry; neither is a sentence that merely starts with one; and
  // the same sentence about some other folder is the workspace's. The
  // compaction line is recognised only by the clause that names the tracker:
  // the workspace's own sentence about files that survive compaction is kept,
  // tracker or no.
  const ours = [
    '- `/acme-deploy` — ours',
    'We used to run `/pause-work` every Friday before `/sync-work`.',
    '- `/pause-work` the branch by hand, then `/release`',
    '- `/sync-work` is gone; push with git',
    '- Each session is logged in `notes/sessions/`',
    '- Each session is a self-contained folder at `notes/sessions/`',
    "Files in `workspace-context/` or `notes/` survive compaction — ours.",
    "We keep files in `workspace-context/`, the session tracker (`session.md`) aside.",
    // Skills of the workspace's own whose names merely begin with a removed
    // one. The name must end at the entry's own backtick or at a space
    // before its argument hints: a hyphen is a word boundary to `\b`, so a
    // word-boundary check would take `/pause-work-lite` for `/pause-work`.
    '- `/pause-work-lite` — my own thing',
    '- `/sync-work-items` — mine',
    '- `/pause-work.v2` — ours too',
    '- `/pause-workflows` — our own skill, whose name begins the same way',
    '- `/sync-worker` — ours as well',
  ];
  const own = mergeWith(
    ['## Workspace: acme', '', '## Our notes', ...ours, '', '## Skills', '- `/acme-deploy` — ours', ''],
    taskTemplate,
  );
  assertEq(own.droppedLines, [], "nothing of the workspace's own is retired");
  for (const line of ours) {
    assertTrue(own.claudeMd.includes(line), `a line of the workspace's own survives: ${line}`);
  }
  rmSync(own.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // A skill entry the template still ships is replaced rather than retired.
  // Both /start-work lines once promised a session the skill does not
  // resume; an upgraded workspace gets the task-only wording in their place,
  // once each, and nothing is named as dropped.
  const staleStart = mergeWith(
    [
      '## Workspace: acme',
      '',
      '## Quick Reference',
      '- `/start-work` to start a task, or resume a `work-sessions/` session the workspace already has',
      '',
      '## Skills',
      '- `/start-work [issue|handoff|blank]` — start a task, or resume an existing session',
      '',
    ],
    taskTemplate,
  );
  assertEq(staleStart.droppedLines, [], 'a skill the template still ships is replaced, not retired');
  assertEq(staleStart.claudeMd.split('\n').filter((l) => l.startsWith('- `/start-work')),
    [startQuick, startSkill], 'each /start-work entry takes the template\'s wording, once');
  assertTrue(!staleStart.claudeMd.includes('resume an existing session') && !staleStart.claudeMd.includes('`work-sessions/` session'),
    'no copy survives beside it still promising a session');
  rmSync(staleStart.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // A payload whose template still ships the lines merges them like any
  // other template line: retiring is the template's statement, not this
  // script's.
  const olderTemplate = [
    '## Workspace: {{project-name}}',
    '',
    '## Quick Reference',
    launcherLine,
    sessionLine,
    '',
    '## Skills',
    pauseLine,
    syncLine,
    '',
    '## Compact Instructions',
    '',
    compactLine,
    '',
  ].join('\n');
  const stillShipped = [launcherLine, sessionLine, pauseLine, syncLine, compactLine];
  const older = mergeWith(
    ['## Workspace: acme', '', '## Quick Reference', launcherLine, sessionLine, '', '## Skills', pauseLine, syncLine, '', '## Compact Instructions', '', compactLine, ''],
    olderTemplate,
  );
  assertEq(older.droppedLines, [], 'a line this payload still ships is never dropped, word for word or by shape');
  for (const line of stillShipped) {
    assertEq(older.claudeMd.split('\n').filter((l) => l === line).length, 1, `it merges like any other template line: ${line}`);
  }
  rmSync(older.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // Under CRLF the drop leaves the file's other EOLs alone.
  const proseCrlf = mergeWith(
    ['## Workspace: acme', '', '## Quick Reference', launcherLine, sessionLine, '- Ours, kept.', '', '## Skills', pauseLine, syncLine, '', '## Compact Instructions', '', compactLine, ''],
    taskTemplate,
    '\r\n',
  );
  assertEq(proseCrlf.droppedLines, [launcherLine, pauseLine, syncLine, sessionLine, compactLine], 'CRLF retires the prose too');
  for (const line of stillShipped) {
    assertTrue(!proseCrlf.claudeMd.includes(line), `retired under CRLF as well: ${line}`);
  }
  assertTrue(!/[^\r]\n/.test(proseCrlf.claudeMd), 'no bare LF sneaks into the CRLF result');
  assertTrue(proseCrlf.claudeMd.includes('- Ours, kept.'), 'the workspace line beside them survives');
  rmSync(proseCrlf.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // no template in the payload → named error
  const bare = setupWorkspace();
  setupPayload(bare);
  const r2 = spawnSync(
    process.execPath,
    [join(here, 'classify-update.mjs'), '--root', bare, '--payload', join(bare, '.workspace-update'), '--merge-claude-md'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  assertEq(r2.status, 1, 'missing CLAUDE.md.tmpl exits 1');
  assertTrue(r2.stderr.includes('CLAUDE.md.tmpl'), 'error names the missing template');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(gained, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(bare, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}


// 11b. The old canonical include (gh:315). Canonical is generated as a rule
//      at .claude/rules/canonical.md and loads from there. A CLAUDE.md that
//      still imports workspace-context/canonical.md loses the line only once
//      that file is gone: until then the import is what loads canonical in
//      the workspace, and the merge judges the file by its presence alone.
{
  const IMPORT = '@workspace-context/canonical.md';
  const OLD = 'workspace-context/canonical.md';
  // The old file as the builder last wrote it beside the indexes.
  const EARLY = [
    '---', 'type: canonical', '---', '',
    '# workspace-context — canonical truths', '',
    '> Auto-generated concatenation of `shared/locked/*.md`. Hand edits will be overwritten — update source files instead.', '',
    '## truth', '', 'Truths are true.', '',
  ].join('\n');
  const CURRENT = '## Workspace: acme\n\n## Team Knowledge\n@workspace-context/canonical.md\n@workspace-context/index.md\n\n## Skills\n- `/acme-deploy` — ours\n';
  const TEMPLATE = '## Workspace: {{project-name}}\n\n## Team Knowledge\n@workspace-context/index.md\n';
  const setupMerging = ({ old = null, current = CURRENT, template = TEMPLATE } = {}) => {
    const root = setupWorkspace();
    const payload = setupPayload(root);
    writeFileSync(join(payload, 'CLAUDE.md.tmpl'), template);
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace: { name: 'acme' } }) + '\n');
    writeFileSync(join(root, 'CLAUDE.md'), current);
    mkdirSync(join(root, 'workspace-context'), { recursive: true });
    writeFileSync(join(root, 'workspace-context', 'index.md'), '# index\n');
    if (old !== null) writeFileSync(join(root, ...OLD.split('/')), old);
    return { root, payload };
  };
  const merge = (root, payload) => {
    const r = spawnSync(
      process.execPath,
      [join(here, 'classify-update.mjs'), '--root', root, '--payload', payload, '--merge-claude-md'],
      { cwd: tmpdir(), encoding: 'utf8' },
    );
    assertEq(r.status, 0, `--merge-claude-md exits 0 (stderr: ${r.stderr.slice(0, 200)})`);
    return JSON.parse(r.stdout);
  };
  const clean = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // While the old file is there, the line stays: it is what loads canonical.
  const kept = setupMerging({ old: EARLY });
  const first = merge(kept.root, kept.payload);
  assertEq([first.droppedIncludes, first.missingIncludes], [[], []],
    'with workspace-context/canonical.md still on disk the include is neither dropped nor reported missing');
  assertEq(first.claudeMd.split('\n').filter((line) => line === IMPORT), [IMPORT], 'and stands in the merged text, once');
  assertTrue(first.claudeMd.includes('@workspace-context/index.md') && first.claudeMd.includes('- `/acme-deploy` — ours'),
    'the include the template still ships and the workspace\u0027s own line are kept around it');

  // Once it is gone, the line includes nothing: it is dropped and named.
  rmSync(join(kept.root, ...OLD.split('/')));
  const second = merge(kept.root, kept.payload);
  assertEq(second.droppedIncludes, [OLD], 'with the old file gone the include is dropped and named');
  assertTrue(!second.claudeMd.includes(IMPORT), 'and the merged text no longer carries it');
  assertEq(second.missingIncludes, [], 'dropped, it is never reported as a missing include');
  assertTrue(second.claudeMd.includes('@workspace-context/index.md') && second.claudeMd.includes('- `/acme-deploy` — ours'),
    'the lines around it survive the drop');

  // A second merge over the first one\u0027s result drops nothing and changes nothing.
  writeFileSync(join(kept.root, 'CLAUDE.md'), second.claudeMd);
  const again = merge(kept.root, kept.payload);
  assertEq([again.droppedIncludes, again.droppedLines, again.missingIncludes], [[], [], []], 'a second merge drops nothing');
  assertEq(again.claudeMd, second.claudeMd, 'and returns the text unchanged');
  clean(kept.root);

  // Only once this payload no longer ships it: an older payload\u0027s template
  // still carries the line, so it merges like any template line — and, its
  // target being absent, it reports as a missing include.
  const older = setupMerging({ template: CURRENT.replace('acme', '{{project-name}}').replace('\n\n## Skills\n- `/acme-deploy` — ours\n', '') });
  const fromOlder = merge(older.root, older.payload);
  assertEq([fromOlder.droppedIncludes, fromOlder.missingIncludes], [[], [OLD]],
    'an include this payload still ships is never dropped, only reported missing');
  assertTrue(fromOlder.claudeMd.includes(IMPORT), 'and stays in the merged text');
  clean(older.root);

  // The file\u0027s presence is all the merge reads: a hand-written one keeps
  // its import too. That file is the workspace\u0027s own, and the builder says so.
  const handwritten = setupMerging({ old: 'Our own notes on what is canonical here.\n' });
  const keptToo = merge(handwritten.root, handwritten.payload);
  assertEq(keptToo.droppedIncludes, [], 'a hand-written file at the old path keeps its import as well');
  clean(handwritten.root);

  // Under CRLF the drop leaves the file\u0027s line endings alone.
  const crlfCurrent = CURRENT.replace(/\n/g, '\r\n');
  const crlfGone = setupMerging({ current: crlfCurrent });
  const dropped = merge(crlfGone.root, crlfGone.payload);
  assertEq(dropped.droppedIncludes, [OLD], 'CRLF retires the include once the old file is gone');
  assertTrue(!dropped.claudeMd.includes(IMPORT) && !/[^\r]\n/.test(dropped.claudeMd), 'and the result stays CRLF throughout');
  clean(crlfGone.root);
  const crlfThere = setupMerging({ current: crlfCurrent, old: EARLY.replace(/\n/g, '\r\n') });
  const held = merge(crlfThere.root, crlfThere.payload);
  assertEq([held.droppedIncludes, held.missingIncludes], [[], []], 'and keeps it while a CRLF copy of the old file is there');
  assertTrue(held.claudeMd.includes(`${IMPORT}\r\n`), 'in its place, CRLF and all');
  clean(crlfThere.root);
}

// 11c. Canonical loads exactly once at every point of an update (gh:315).
//      A workspace holds the old canonical, a CLAUDE.md importing it and a
//      baseline. The update installs files, merges CLAUDE.md, writes the
//      baseline and runs the builder — in whatever order the operator\u0027s
//      answers allow, with any step declined or skipped. After every step,
//      however it went, canonical is loaded by exactly one of two things: the
//      old file through its import, or the rule at .claude/rules/canonical.md.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const RULE = '.claude/rules/canonical.md';
  const OLD = 'workspace-context/canonical.md';
  const IMPORT = `@${OLD}`;
  // The old canonical as the last version wrote it.
  const EARLY = [
    '---', 'type: canonical', '---', '',
    '# workspace-context — canonical truths', '',
    '> Auto-generated concatenation of `shared/locked/*.md`. Hand edits will be overwritten — update source files instead.', '',
    '## truth', '', 'Truths are true.', '',
  ].join('\n');
  const hasImport = (root) => readFileSync(join(root, 'CLAUDE.md'), 'utf8').split(/\r?\n/).some((line) => line.trim() === IMPORT);
  const loads = (root) =>
    (existsSync(join(root, ...OLD.split('/'))) && hasImport(root) ? 1 : 0)
    + (existsSync(join(root, ...RULE.split('/'))) ? 1 : 0);

  // A workspace mid-way between two template versions: the old canonical, the
  // CLAUDE.md that imports it, a baseline, and a staged payload with a new
  // plugin file and the template without the canonical include.
  const upgrading = () => {
    const root = setupWorkspace();
    const payload = setupPayload(root);
    mkdirSync(join(root, 'workspace-context', 'shared', 'locked'), { recursive: true });
    writeFileSync(join(root, 'workspace-context', 'shared', 'locked', 'truth.md'), '---\ndescription: Truth.\n---\n\nTruths are true.\n');
    writeFileSync(join(root, ...OLD.split('/')), EARLY);
    writeFileSync(join(root, 'workspace-context', 'index.md'), 'stale index\n');
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace: { name: 'acme' } }) + '\n');
    writeFileSync(join(root, 'CLAUDE.md'), `## Workspace: acme\n\n## Team Knowledge\n${IMPORT}\n@workspace-context/index.md\n`);
    writeFileSync(join(root, '.claude', 'skills', 'kept', 'SKILL.md'), '# Same\n');
    writeFileSync(join(root, '.claude', '.template-baseline.json'), JSON.stringify({
      templateVersion: '1.0.0-rc.11',
      files: { '.claude/skills/kept/SKILL.md': sha('# Same\n') },
    }) + '\n');
    writeFileSync(join(payload, '.manifest.json'), JSON.stringify({ templateVersion: '1.1.0', action: 'upgrade' }) + '\n');
    writeFileSync(join(payload, '.claude', 'skills', 'kept', 'SKILL.md'), '# Same\n');
    mkdirSync(join(payload, '.claude', 'skills', 'ulysses', 'scripts'), { recursive: true });
    writeFileSync(join(payload, '.claude', 'skills', 'ulysses', 'scripts', 'new.mjs'), '// new\n');
    writeFileSync(join(payload, 'CLAUDE.md.tmpl'), '## Workspace: {{project-name}}\n\n## Team Knowledge\n@workspace-context/index.md\n');
    return { root, payload };
  };

  // One step of the update, as the skill runs it. Each returns what it did.
  const cli = (script, args) => {
    const r = spawnSync(process.execPath, [join(here, script), ...args], { cwd: tmpdir(), encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const steps = {
    // The batch `new` files land where the payload has them.
    install: ({ root, payload }) => {
      for (const rel of classifyUpdate({ root }).new) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        cpSync(join(payload, rel), join(root, rel));
      }
      return 'new files installed';
    },
    // The operator approves the merged CLAUDE.md.
    merge: (ws) => {
      const r = cli('classify-update.mjs', ['--root', ws.root, '--payload', ws.payload, '--merge-claude-md']);
      assertEq(r.status, 0, `--merge-claude-md exits 0 (stderr: ${r.stderr.slice(0, 200)})`);
      writeFileSync(join(ws.root, 'CLAUDE.md'), JSON.parse(r.stdout).claudeMd);
      return JSON.parse(r.stdout).droppedIncludes.length > 0
        ? `CLAUDE.md merged, ${IMPORT} dropped`
        : 'CLAUDE.md merged, its canonical include kept';
    },
    baseline: (ws) => {
      const r = cli('classify-update.mjs', ['--root', ws.root, '--payload', ws.payload, '--write-baseline']);
      assertEq(r.status, 0, `--write-baseline exits 0 (stderr: ${r.stderr.slice(0, 200)})`);
      return 'baseline written';
    },
    // /workspace-update's post-update rebuild of the catalogs.
    build: (ws) => {
      const r = cli('build-workspace-context.mjs', ['--write', '--root', ws.root]);
      assertEq(r.status, 0, `--write exits 0 (stderr: ${r.stderr.slice(0, 200)})`);
      return JSON.parse(r.stdout).removed ? 'catalogs rebuilt, the old canonical removed' : 'catalogs rebuilt';
    },
    // What the operator did instead of a step.
    declined: (_ws, what) => `${what} declined`,
    skipped: (_ws, _what) => 'nothing',
  };
  // Walk one update from the starting workspace, asserting after every step
  // and naming each in the failure message.
  const walk = (label, sequence) => {
    const ws = upgrading();
    const trail = [];
    const check = (after) => assertEq(loads(ws.root), 1,
      `${label}: canonical loads exactly once after ${after} [${trail.join(' → ')}]`);
    check('the update begins');
    for (const [name, ...rest] of sequence) {
      const did = steps[name](ws, ...rest);
      trail.push(did);
      check(trail[trail.length - 1]);
    }
    // A count of one is also what a workspace gets that never moved at all,
    // so a walk that ends with the rebuild says where canonical ended: on
    // the rule, with the old file gone.
    if (sequence[sequence.length - 1][0] === 'build') {
      assertEq(
        [existsSync(join(ws.root, ...OLD.split('/'))), existsSync(join(ws.root, ...RULE.split('/')))],
        [false, true],
        `${label}: the rebuild leaves the rule in place and the old file gone [${trail.join(' → ')}]`,
      );
    }
    rmSync(ws.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };

  // The four ways an update goes.
  walk('builder before the merge', [['install'], ['build'], ['merge'], ['baseline'], ['build']]);
  walk('the merge before the builder', [['install'], ['merge'], ['baseline'], ['build']]);
  walk('the merge declined', [['install'], ['build'], ['declined', 'the merge'], ['baseline'], ['build']]);
  walk('the builder step skipped', [['install'], ['merge'], ['baseline'], ['skipped', 'the builder'], ['build']]);

  // What each ends in, read once more than as a count. With the merge before
  // the builder the old file was still there to keep the include, so the line
  // outlives its file: it loads nothing, and the next update drops it.
  const dangling = upgrading();
  for (const name of ['install', 'merge', 'baseline', 'build']) steps[name](dangling);
  assertTrue(hasImport(dangling.root), 'after an update that merged before it rebuilt, CLAUDE.md still carries the old include');
  assertEq(loads(dangling.root), 1, 'which loads nothing: canonical comes from the rule alone');
  const next = cli('classify-update.mjs', ['--root', dangling.root, '--payload', dangling.payload, '--merge-claude-md']);
  assertEq(JSON.parse(next.stdout).droppedIncludes, [OLD], 'and the next update drops the line, naming it');
  rmSync(dangling.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // Skipped, the rebuild leaves the old file and its import in place: the
  // workspace stays on the canonical it had until the builder runs.
  const postponed = upgrading();
  steps.install(postponed);
  steps.merge(postponed);
  steps.baseline(postponed);
  assertTrue(existsSync(join(postponed.root, ...OLD.split('/'))) && hasImport(postponed.root),
    'an update that never ran the builder still loads canonical from the old file');
  assertEq(loads(postponed.root), 1, 'once, through its import');
  rmSync(postponed.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // And every order of the two steps that move canonical, each taken or not,
  // with the rebuild running last as a later update would run it. The
  // baseline step is left out here: it touches none of the three paths.
  for (const order of [[], ['merge'], ['build'], ['merge', 'build'], ['build', 'merge']]) {
    walk(`every order: install → ${order.join(' → ') || 'nothing'} → build`,
      [['install'], ...order.map((name) => [name]), ['build']]);
  }
}

// 16. CLI --prune-empty — the folders a deletion left empty. /workspace-update
//     deletes a removed file and then runs this on its path: from the file's
//     folder upward, each empty folder goes, until a folder that is not
//     empty. `.claude/` itself is never removed, nor is anything outside it,
//     and a path that is not under `.claude/`, that climbs out with `..`, or
//     that is absolute is refused before any folder is touched. The mode
//     prints { removed: [...] } and exits 0 when there is nothing to remove.
{
  // One run of the mode against `root`, with the arguments in the order the
  // skill writes them. cwd is somewhere else entirely, so a root derived from
  // the script's location or the cwd could not find the workspace.
  const prune = (root, files, { cwd = tmpdir(), withRoot = true } = {}) => {
    const argv = [join(here, 'classify-update.mjs')];
    if (withRoot) argv.push('--root', root);
    argv.push('--prune-empty', ...files);
    const r = spawnSync(process.execPath, argv, { cwd, encoding: 'utf8' });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* left null: nothing was printed */ }
    return { status: r.status, json, stdout: r.stdout, stderr: r.stderr };
  };
  // A workspace with a skill that is one file in a folder, a hook beside
  // another, a folder holding only a hidden file, and a nested chain.
  const fixture = () => {
    const root = mkdtempSync(join(tmpdir(), 'prune-test-'));
    const file = (rel, content = 'x') => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), content);
    };
    file('.claude/skills/pause-work/SKILL.md');
    file('.claude/skills/promote/SKILL.md');
    file('.claude/hooks/session-start.mjs');
    file('.claude/hooks/other.mjs');
    file('.claude/dirty/x.md');
    file('.claude/dirty/.DS_Store', '');
    file('.claude/a/b/c.js');
    file('.claude/solo/only.js');
    file('README.md');
    return root;
  };
  // Every folder under .claude/, as workspace-relative paths with forward
  // slashes, so an expected list reads the way the mode reports.
  const folders = (root) => {
    const out = [];
    const walk = (rel) => {
      for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const relChild = `${rel}/${e.name}`;
        out.push(relChild);
        walk(relChild);
      }
    };
    walk('.claude');
    return out.sort();
  };
  const roots = [];
  const withFixture = (fn) => {
    const root = fixture();
    roots.push(root);
    fn(root);
  };

  // A skill folder emptied by its one file: the folder goes, and nothing
  // above it that still has content does.
  withFixture((root) => {
    rmSync(join(root, '.claude/skills/pause-work/SKILL.md'));
    const r = prune(root, ['.claude/skills/pause-work/SKILL.md']);
    assertEq(r.status, 0, 'pruning an emptied skill folder exits 0');
    assertEq(r.json, { removed: ['.claude/skills/pause-work'] }, 'the folder that held the skill is removed, and reported');
    assertTrue(existsSync(join(root, '.claude/skills/promote/SKILL.md')), 'the skill beside it is untouched');
    assertEq(folders(root), ['.claude/a', '.claude/a/b', '.claude/dirty', '.claude/hooks', '.claude/skills', '.claude/skills/promote', '.claude/solo'],
      'every other folder under .claude/ is where it was');
  });

  // Nested empty folders: the whole chain that the deletion emptied goes,
  // reported bottom-up, and .claude/ stays.
  withFixture((root) => {
    rmSync(join(root, '.claude/a/b/c.js'));
    const r = prune(root, ['.claude/a/b/c.js']);
    assertEq(r.status, 0, 'pruning a nested chain exits 0');
    assertEq(r.json, { removed: ['.claude/a/b', '.claude/a'] }, 'both folders of the chain are removed, the deeper first');
    assertTrue(existsSync(join(root, '.claude')), '.claude/ itself is never removed');
  });

  // A folder that still holds a file is not empty, whether or not the file
  // the mode was given is the one still there.
  withFixture((root) => {
    const stillThere = prune(root, ['.claude/skills/promote/SKILL.md']);
    assertEq([stillThere.status, stillThere.json], [0, { removed: [] }], 'a file that still exists leaves its folder, and the mode exits 0');
    assertTrue(existsSync(join(root, '.claude/skills/promote/SKILL.md')), 'and the file itself is untouched: the mode removes folders, never files');
    rmSync(join(root, '.claude/dirty/x.md'));
    const hidden = prune(root, ['.claude/dirty/x.md']);
    assertEq([hidden.status, hidden.json], [0, { removed: [] }], 'a folder that still holds a .DS_Store is not empty');
    assertTrue(existsSync(join(root, '.claude/dirty/.DS_Store')), 'the hidden file stays');
  });

  // The walk stops at the first folder that is not empty, so a component
  // folder survives while any of its files does, and goes once none does.
  withFixture((root) => {
    rmSync(join(root, '.claude/hooks/other.mjs'));
    assertEq(prune(root, ['.claude/hooks/other.mjs']).json, { removed: [] }, 'a hook folder with a hook still in it stays');
    rmSync(join(root, '.claude/hooks/session-start.mjs'));
    assertEq(prune(root, ['.claude/hooks/session-start.mjs']).json, { removed: ['.claude/hooks'] }, 'with its last file gone, the folder goes with it');
    assertTrue(existsSync(join(root, '.claude')), '.claude/ survives that too');
  });

  // A missing path is nothing to remove, not an error: the deletion may
  // already have taken the whole folder.
  withFixture((root) => {
    assertEq([prune(root, ['.claude/nope/x.md']).status, prune(root, ['.claude/nope/x.md']).json], [0, { removed: [] }], 'a path whose folders do not exist exits 0 with nothing removed');
    rmSync(join(root, '.claude/a/b'), { recursive: true });
    assertEq(prune(root, ['.claude/a/b/c.js']).json, { removed: ['.claude/a'] }, 'a folder the deletion took already is walked through, so the folder it emptied above still goes');
    assertEq(prune(mkdtempSync(join(tmpdir(), 'prune-test-')), ['.claude/skills/x/SKILL.md']).status, 0, 'a root without .claude/ is nothing to remove');
  });

  // Several paths in one run, and the default root.
  withFixture((root) => {
    rmSync(join(root, '.claude/skills/pause-work/SKILL.md'));
    rmSync(join(root, '.claude/skills/promote/SKILL.md'));
    const both = prune(root, ['.claude/skills/pause-work/SKILL.md', '.claude/skills/promote/SKILL.md']);
    assertEq(both.json, { removed: ['.claude/skills/pause-work', '.claude/skills/promote', '.claude/skills'] },
      'each path is pruned in turn, here leaving skills/ empty, so it goes too');
    assertEq(both.status, 0, 'and the run exits 0');
  });
  withFixture((root) => {
    rmSync(join(root, '.claude/solo/only.js'));
    const r = prune(root, ['.claude/solo/only.js'], { cwd: root, withRoot: false });
    assertEq([r.status, r.json], [0, { removed: ['.claude/solo'] }], 'without --root the mode works from the cwd, as the skill runs it');
  });

  // How a path may be spelled. Backslashes are separators wherever the mode
  // runs, a leading `./` and a `..` that stays inside .claude/ are accepted,
  // and the report always uses forward slashes.
  withFixture((root) => {
    rmSync(join(root, '.claude/skills/pause-work/SKILL.md'));
    const spellings = [
      'with backslashes for separators', '.claude\\skills\\pause-work\\SKILL.md',
      'with a leading ./', './.claude/skills/pause-work/SKILL.md',
      'with a .. that stays inside .claude/', '.claude/skills/promote/../pause-work/SKILL.md',
    ];
    for (let i = 0; i < spellings.length; i += 2) {
      const r = prune(root, [spellings[i + 1]]);
      assertEq([r.status, r.json], [0, { removed: i === 0 ? ['.claude/skills/pause-work'] : [] }],
        `a path ${spellings[i]} is the same path${i === 0 ? ', so its folder goes the first time' : ', so there is nothing left to remove'}`);
    }
    assertTrue(existsSync(join(root, '.claude/skills/promote/SKILL.md')), 'and the folder the `..` stepped out of is untouched');
  });

  // `.claude` itself as the path is nothing to prune: the walk starts at the
  // file's folder, and never anywhere but strictly inside .claude/.
  withFixture((root) => {
    rmSync(join(root, '.claude/solo/only.js'));
    for (const path of ['.claude', '.claude/', './.claude']) {
      const r = prune(root, [path]);
      assertEq([r.status, r.json], [0, { removed: [] }], `the path ${JSON.stringify(path)} removes nothing, though a folder under .claude/ sits empty`);
      assertTrue(existsSync(join(root, '.claude')) && existsSync(join(root, 'README.md')), `and nothing was removed for ${JSON.stringify(path)}`);
    }
  });

  // Refused paths: not under .claude/, climbing out of it, absolute, empty.
  // Nothing is removed for any of them — the emptied skill folder is left
  // for the caller to see — and the reason is on stderr, not stdout.
  withFixture((root) => {
    rmSync(join(root, '.claude/skills/pause-work/SKILL.md'));
    mkdirSync(join(root, 'outside'));
    // Each entry also names what its stderr must say: a refusal is clear
    // when it states the actual problem, not a generic one.
    const notUnder = /not under \.claude\//;
    const climbs = /climbs out of \.claude\/ with "\.\."/;
    const absolute = /refuses an absolute path/;
    const refused = [
      ['a path outside .claude/', 'README.md', notUnder],
      ['a sibling folder whose name merely starts the same way', '.claude-other/x.md', notUnder],
      ['a path that climbs out of .claude/ at once', '.claude/../README.md', climbs],
      ['a path that climbs out from deeper in', '.claude/skills/../../outside/x.md', climbs],
      ['a path that climbs out with backslashes for separators', '.claude\\..\\..\\README.md', climbs],
      ['an absolute path to a file that is under .claude/', join(root, '.claude/skills/pause-work/SKILL.md'), absolute],
      ['a Windows path from a drive letter', 'C:\\ws\\.claude\\skills\\pause-work\\SKILL.md', absolute],
      ['a Windows path from a drive letter with forward slashes', 'C:/ws/.claude/skills/pause-work/SKILL.md', absolute],
      ['a Windows path that is only drive-relative', 'C:.claude/skills/pause-work/SKILL.md', absolute],
      ['a UNC path', '\\\\server\\share\\ws\\.claude\\skills\\pause-work\\SKILL.md', absolute],
      ['an empty path', '', /refuses an empty path/],
    ];
    for (const [label, path, says] of refused) {
      const r = prune(root, [path]);
      assertEq(r.status, 1, `${label} is refused`);
      assertTrue(says.test(r.stderr), `${label}: the error names the problem (got: ${r.stderr.trim().slice(0, 160)})`);
      assertTrue(r.stderr.startsWith('classify-update:'), `${label}: the refusal is on stderr, in the script's own voice`);
      assertTrue(r.stdout === '', `${label}: nothing is printed to stdout`);
      assertTrue(existsSync(join(root, '.claude/skills/pause-work')), `${label}: no folder was removed`);
      assertTrue(existsSync(join(root, 'README.md')) && existsSync(join(root, 'outside')), `${label}: nothing outside .claude/ was touched either`);
    }
    // One refused path refuses the whole run: the good path's folder stays.
    rmSync(join(root, '.claude/skills/promote/SKILL.md'));
    const mixed = prune(root, ['.claude/skills/promote/SKILL.md', 'README.md']);
    assertEq(mixed.status, 1, 'a refused path among good ones refuses the run');
    assertTrue(existsSync(join(root, '.claude/skills/promote')) && existsSync(join(root, '.claude/skills/pause-work')),
      'and nothing was removed: every path is checked before any folder is');
  });

  // The mode needs a path, does not share a run with another mode, and
  // does not make unknown flags known.
  withFixture((root) => {
    const bare = prune(root, []);
    assertEq(bare.status, 1, '--prune-empty with no path is an error');
    assertTrue(/at least one|--prune-empty needs/.test(bare.stderr), 'and says so');
    const scripted = join(here, 'classify-update.mjs');
    const withOther = spawnSync(process.execPath, [scripted, '--root', root, '--prune-empty', '--merge-claude-md', '.claude/solo/only.js'], { cwd: tmpdir(), encoding: 'utf8' });
    assertEq(withOther.status, 1, '--prune-empty is not combined with another mode');
    const unknown = spawnSync(process.execPath, [scripted, '--root', root, '--prune-empty', '--nope', '.claude/solo/only.js'], { cwd: tmpdir(), encoding: 'utf8' });
    assertEq([unknown.status, /Unknown arg: --nope/.test(unknown.stderr)], [1, true], 'an unknown flag after --prune-empty is still an unknown flag, not a path');
    assertTrue(existsSync(join(root, '.claude/solo/only.js')), 'and none of that removed anything');
  });

  // A symbolic link inside .claude/ is not a folder of the workspace's own:
  // the walk neither removes it nor follows it out of .claude/.
  withFixture((root) => {
    const outside = mkdtempSync(join(tmpdir(), 'prune-outside-'));
    roots.push(outside);
    try {
      symlinkSync(outside, join(root, '.claude/skills', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      if (!['EPERM', 'EACCES', 'EINVAL', 'ENOSYS'].includes(err.code)) throw err;
      console.log('  (skip: symlink unavailable on this machine)');
      return;
    }
    const r = prune(root, ['.claude/skills/link/SKILL.md']);
    assertEq([r.status, r.json], [0, { removed: [] }], 'a symlinked folder is left alone');
    assertTrue(existsSync(join(root, '.claude/skills', 'link')) && existsSync(outside), 'both the link and what it points at are untouched');
  });

  // A link on the way down is the harder case: the file's folder is a real
  // directory, but it is reached through a .claude/skills that points
  // somewhere else, so its real path is not inside .claude/'s. lstat alone
  // would call it a real directory; only its real path says otherwise.
  withFixture((root) => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'prune-elsewhere-'));
    roots.push(elsewhere);
    mkdirSync(join(elsewhere, 'pause-work'));
    mkdirSync(join(elsewhere, 'promote'));
    rmSync(join(root, '.claude', 'skills'), { recursive: true });
    try {
      symlinkSync(elsewhere, join(root, '.claude', 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      if (!['EPERM', 'EACCES', 'EINVAL', 'ENOSYS'].includes(err.code)) throw err;
      console.log('  (skip: symlink unavailable on this machine)');
      return;
    }
    const r = prune(root, ['.claude/skills/pause-work/SKILL.md']);
    assertEq([r.status, r.json], [0, { removed: [] }], 'a folder reached through a link is not removed, empty as it is');
    assertTrue(existsSync(join(elsewhere, 'pause-work')) && existsSync(join(elsewhere, 'promote')), 'what the link points at is untouched');
    assertTrue(existsSync(join(root, '.claude', 'skills')) && existsSync(join(root, '.claude', 'hooks', 'other.mjs')), 'and so is everything of the workspace’s own');
  });

  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}


// 17. The move to the plugin (0.29 → 0.30). A 0.29 workspace holds the
//     machinery at the top of .claude/ — its skills directly under
//     .claude/skills/, each other part in a folder of its own — and its
//     baseline records those paths. The 0.30 payload ships the same files
//     under .claude/skills/ulysses/. To the classifier a file is the same
//     file wherever the template keeps it: each is reported in `moved`, keyed
//     by its plugin path and classified against the old one exactly as an
//     unmoved file would be — by the workspace's bytes at the old path, the
//     baseline entry for the old path, and the payload's bytes at the new
//     one. Nothing is read at the plugin path, which the workspace does not
//     have yet.
{
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const PLUGIN = '.claude/skills/ulysses';
  // A moved file's two spellings, workspace-relative. Under the plugin, a
  // skill nests in the plugin's own skills/; the other folders keep theirs.
  const legacy = (key) => `.claude/${key}`;
  const plugin = (key) => `${PLUGIN}/${key}`;

  // What 0.29 shipped, by .claude/-relative path, and what 0.30 changed.
  const SHIPPED_029 = {
    'skills/aside/SKILL.md': '# aside v1\n',
    'skills/braindump/SKILL.md': '# braindump v1\n',
    'skills/handoff/SKILL.md': '# handoff v1\n',
    'skills/promote/SKILL.md': '# promote v1\n',
    'scripts/chat-record.mjs': '// chat-record v1\n',
    'scripts/team-roster.mjs': '// team-roster v1\n',
    'hooks/session-start.mjs': '// session-start v1\n',
    'hooks/bash-output-advisory.mjs': '// bash-output-advisory v1\n',
    'hooks/repo-write-detection.mjs': '// repo-write-detection v1\n',
    'hooks/workspace-update-check.mjs': '// workspace-update-check v1\n',
    'agents/reviewer.md': '# reviewer v1\n',
    'lib/freshness.mjs': '// freshness v1\n',
    'recipes/migrate-from-notion.md': '# from notion v1\n',
  };
  const CHANGED_030 = {
    'scripts/chat-record.mjs': '// chat-record v2\n',
    'skills/handoff/SKILL.md': '# handoff v2\n',
  };

  // The command 0.29's settings.json wrote for a hook: the script's path
  // behind a shell expression, with a cygpath fork for Git Bash on Windows.
  const OLD_HOOK = (name) => 'node "$(if command -v cygpath >/dev/null 2>&1; then cygpath -u "${CLAUDE_PROJECT_DIR:-$PWD}"; else echo "${CLAUDE_PROJECT_DIR:-$PWD}"; fi)"/.claude/hooks/'
    + name + '.mjs';
  const oldHook = (name, extra = {}) => ({ type: 'command', command: OLD_HOOK(name), timeout: 5000, ...extra });
  // What 0.29 registered, as the template shipped it.
  const hooks029 = () => ({
    SessionStart: [{ hooks: [oldHook('workspace-update-check'), oldHook('session-start', { timeout: 30000 })] }],
    PreToolUse: [{ hooks: [oldHook('workspace-update-check'), oldHook('repo-write-detection'), oldHook('bash-output-advisory')] }],
  });
  const settings029 = (hooks) => ({ hooks, permissions: { allow: ['Bash(git:*)'], deny: [] } });

  const put = (base, rel, content) => {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), content);
  };
  const putJson = (base, rel, value) => put(base, rel, JSON.stringify(value, null, 2) + '\n');
  const readJson = (base, rel) => JSON.parse(readFileSync(join(base, rel), 'utf8'));

  // A 0.29 workspace with a 0.30 payload staged beside it.
  function setup029() {
    const root = mkdtempSync(join(tmpdir(), 'classify-029-'));
    const payload = join(root, '.workspace-update');
    for (const [key, content] of Object.entries(SHIPPED_029)) {
      put(root, legacy(key), content);
      put(payload, plugin(key), CHANGED_030[key] ?? content);
    }
    // A skill of the workspace's own: never shipped by the template.
    put(root, legacy('skills/my-skill/SKILL.md'), '# mine\n');
    putJson(root, '.claude/settings.json', settings029(hooks029()));
    putJson(root, 'workspace.json', { workspace: { name: 'fixture', initialized: true, templateVersion: '0.29.0' }, repos: {} });
    putJson(root, '.claude/.template-baseline.json', {
      templateVersion: '0.29.0',
      files: Object.fromEntries(Object.entries(SHIPPED_029).map(([key, content]) => [legacy(key), sha(content)])),
    });
    // What arrived with the plugin itself.
    put(payload, `${PLUGIN}/.claude-plugin/plugin.json`, '{"name":"ulysses"}\n');
    putJson(payload, `${PLUGIN}/hooks/hooks.json`, {
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs'], timeout: 30 }] }] },
    });
    // 0.30's settings.json registers no hooks of its own.
    putJson(payload, '.claude/settings.json', { permissions: { allow: ['Bash(git:*)'], deny: [] } });
    putJson(payload, '.manifest.json', { action: 'upgrade', fromVersion: '0.29.0', templateVersion: '0.30.0' });
    return { root, payload };
  }

  // The workspace's settings.json, read, changed by `edit`, and written back.
  function editSettings(root, edit) {
    const settings = readJson(root, '.claude/settings.json');
    edit(settings);
    putJson(root, '.claude/settings.json', settings);
  }
  // What the template registered, staged as the merge base.
  const stageBase = ({ payload }, edit = () => {}) => {
    const shipped = settings029(hooks029());
    edit(shipped);
    putJson(payload, '.template-base/.claude/settings.json', shipped);
  };
  // The one moved entry for a legacy file, by its old path.
  const movedFrom = (result, key) => result.moved.find((entry) => entry.from === legacy(key));
  // A list entry's path: the lists hold plain paths, or { file, … } objects.
  const pathOf = (entry) => (typeof entry === 'string' ? entry : entry.file);
  // A moved entry is in no plain list: its plugin path is not installed, and
  // its old path is accounted for by the move.
  const assertMovedInNoPlainList = (result, msg) => {
    const movedFiles = new Set(result.moved.map((entry) => entry.file));
    const movedFromPaths = new Set(result.moved.map((entry) => entry.from));
    for (const list of ['new', 'identical', 'updated', 'differs', 'localOnly', 'deletedLocally', 'removed']) {
      assertTrue(
        result[list].every((entry) => !movedFiles.has(pathOf(entry)) && !movedFromPaths.has(pathOf(entry))),
        `${msg}: no moved path is in the plain "${list}" list (${JSON.stringify(result[list])})`,
      );
    }
  };

  // The classifier's CLI, run from outside the workspace so that nothing is
  // ever derived from the current directory. Its stdout parsed as JSON, with
  // the status and stderr beside it.
  const runCli = (args) => {
    const r = spawnSync(process.execPath, [join(here, 'classify-update.mjs'), ...args], { cwd: tmpdir(), encoding: 'utf8' });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* the case reads stderr */ }
    return { status: r.status, json, stderr: r.stderr, stdout: r.stdout };
  };

  // ---- movedUnedited ----
  // A file the workspace never touched is `identical` when the template did
  // not touch it either, and `updated` when the payload changed it.
  {
    const { root } = setup029();
    const result = classifyUpdate({ root });
    assertEq(result.moved.map((entry) => entry.file),
      Object.keys(SHIPPED_029).map(plugin).sort(),
      'movedUnedited: every file the baseline records at a legacy path is one moved entry, keyed by its plugin path');
    assertEq(movedFrom(result, 'skills/aside/SKILL.md'),
      { file: plugin('skills/aside/SKILL.md'), from: legacy('skills/aside/SKILL.md'), kind: 'identical' },
      'movedUnedited: an untouched file is moved as identical');
    assertEq(movedFrom(result, 'scripts/chat-record.mjs'),
      { file: plugin('scripts/chat-record.mjs'), from: legacy('scripts/chat-record.mjs'), kind: 'updated' },
      'movedUnedited: an untouched file the payload changed is moved as updated');
    for (const key of ['hooks/session-start.mjs', 'agents/reviewer.md', 'lib/freshness.mjs', 'recipes/migrate-from-notion.md']) {
      assertEq(movedFrom(result, key)?.kind, 'identical', `movedUnedited: ${key.split('/')[0]} move like the rest`);
    }
    // The files that arrived with the plugin have no old location: new.
    assertEq(result.new, [`${PLUGIN}/.claude-plugin/plugin.json`, `${PLUGIN}/hooks/hooks.json`],
      'movedUnedited: the plugin manifest and its hook registration are new');
    // A path the move takes is never a removal.
    assertEq(result.removed, [{ file: legacy('skills/my-skill/SKILL.md'), userOwned: true }],
      'movedUnedited: no moved path is in removed — only the workspace\'s own skill is, and as its own');
    for (const list of ['identical', 'updated', 'differs', 'localOnly', 'deletedLocally']) {
      assertEq(result[list], [], `movedUnedited: the plain "${list}" list is empty — a moved file is reported in moved`);
    }
    assertTrue(existsSync(join(root, legacy('skills/aside/SKILL.md'))) && !existsSync(join(root, plugin('skills/aside/SKILL.md'))),
      'movedUnedited: classifying moves nothing');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- movedLocalEditTemplateUnchanged ----
  // A local edit to a file the template did not touch: the workspace's own
  // difference, informational, as it would be unmoved.
  {
    const { root } = setup029();
    put(root, legacy('skills/braindump/SKILL.md'), '# braindump v1\n\n## Our own step\n');
    const result = classifyUpdate({ root });
    assertEq(movedFrom(result, 'skills/braindump/SKILL.md'),
      { file: plugin('skills/braindump/SKILL.md'), from: legacy('skills/braindump/SKILL.md'), kind: 'localOnly' },
      'movedLocalEditTemplateUnchanged: a local edit to an unchanged file is moved as localOnly');
    assertMovedInNoPlainList(result, 'movedLocalEditTemplateUnchanged');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- movedEditedBothSides ----
  // Edited here and changed in the template: the one kind that needs a
  // decision. A registered reason rides along, read from the old path's key.
  {
    const { root } = setup029();
    put(root, legacy('skills/handoff/SKILL.md'), '# handoff v1\n\n## Our own step\n');
    const result = classifyUpdate({ root });
    assertEq(movedFrom(result, 'skills/handoff/SKILL.md'),
      { file: plugin('skills/handoff/SKILL.md'), from: legacy('skills/handoff/SKILL.md'), kind: 'differs' },
      'movedEditedBothSides: a file edited on both sides is moved as differs');
    assertMovedInNoPlainList(result, 'movedEditedBothSides');

    putJson(root, '.claude/template-modifications.json', { modifications: { 'skills/handoff/SKILL.md': 'our handoff flow' } });
    const withReason = classifyUpdate({ root });
    assertEq(movedFrom(withReason, 'skills/handoff/SKILL.md'),
      { file: plugin('skills/handoff/SKILL.md'), from: legacy('skills/handoff/SKILL.md'), kind: 'differs', reason: 'our handoff flow' },
      'movedEditedBothSides: the reason registered for the old path follows the file');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- movedDeletedLocally ----
  // The baseline records the file and the payload still ships it, but the
  // workspace's copy is gone.
  {
    const { root } = setup029();
    rmSync(join(root, legacy('skills/promote/SKILL.md')));
    const result = classifyUpdate({ root });
    assertEq(movedFrom(result, 'skills/promote/SKILL.md'),
      { file: plugin('skills/promote/SKILL.md'), from: legacy('skills/promote/SKILL.md'), kind: 'deletedLocally' },
      'movedDeletedLocally: a file deleted here is moved as deletedLocally');
    assertEq(result.deletedLocally, [], 'movedDeletedLocally: it is not in the plain deletedLocally list too');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- movedCrlfIsUnedited ----
  // A Windows checkout stores CRLF where the payload ships LF. That is the
  // template's own file, not an edit.
  {
    const { root } = setup029();
    put(root, legacy('scripts/team-roster.mjs'), '// team-roster v1\r\n');
    const result = classifyUpdate({ root });
    assertEq(movedFrom(result, 'scripts/team-roster.mjs')?.kind, 'identical',
      'movedCrlfIsUnedited: a CRLF checkout of an untouched file is moved as identical, never differs');
    // And with the payload's line endings kept in the baseline: CRLF against
    // a baseline written from LF bytes is still the shipped file.
    put(root, legacy('scripts/team-roster.mjs'), '// team-roster v1\r\n// a line only in v2\r\n');
    const edited = classifyUpdate({ root });
    assertEq(movedFrom(edited, 'scripts/team-roster.mjs')?.kind, 'localOnly',
      'movedCrlfIsUnedited: a real edit on top of CRLF is still seen for what it is');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- movedDiffersWithoutBase ----
  // Offline, no merge base is staged. A file edited on both sides is still
  // `differs` — the kind does not depend on the base — and nothing else
  // about the move changes.
  {
    const { root, payload } = setup029();
    put(root, legacy('skills/handoff/SKILL.md'), '# handoff v1\n\n## Our own step\n');
    assertTrue(!existsSync(join(payload, '.template-base')), 'movedDiffersWithoutBase: no base is staged');
    const result = classifyUpdate({ root });
    assertEq(movedFrom(result, 'skills/handoff/SKILL.md')?.kind, 'differs',
      'movedDiffersWithoutBase: with no base the entry is differs');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- userOwnedSkillStays ----
  // A skill of the workspace's own has no baseline record: the template
  // never shipped it, so it is nobody's to move. It stays where it is and is
  // reported as the workspace's — never moved, never offered for deletion.
  {
    const { root } = setup029();
    // Even when the payload happens to ship a skill of that name from now on.
    put(join(root, '.workspace-update'), plugin('skills/my-skill/SKILL.md'), '# theirs\n');
    const result = classifyUpdate({ root });
    assertTrue(!result.moved.some((entry) => entry.from === legacy('skills/my-skill/SKILL.md') || entry.file === plugin('skills/my-skill/SKILL.md')),
      'userOwnedSkillStays: the workspace\'s own skill is in no moved entry');
    assertEq(result.new, [`${PLUGIN}/.claude-plugin/plugin.json`, `${PLUGIN}/hooks/hooks.json`, plugin('skills/my-skill/SKILL.md')],
      'userOwnedSkillStays: a payload skill with no baseline record is simply new');
    assertEq(result.removed, [{ file: legacy('skills/my-skill/SKILL.md'), userOwned: true }],
      'userOwnedSkillStays: it is not a plain removal — it is the workspace\'s own');
    assertTrue(existsSync(join(root, legacy('skills/my-skill/SKILL.md'))) && readFileSync(join(root, legacy('skills/my-skill/SKILL.md')), 'utf8') === '# mine\n',
      'userOwnedSkillStays: and it is where it was, as it was');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- the hook registrations ----
  // A 0.29 settings.json holds the registrations its template wrote, each
  // naming a script under .claude/hooks/ that the move takes away. The
  // plugin registers those hooks itself now, so each such registration is
  // retired: left in place, it would fire twice or fail on the deleted
  // file. A registration is named by its event and its index among that
  // event's entries, counted across its matcher groups.

  // The five registrations 0.29 shipped, as the classifier reports them.
  const SHIPPED_REGISTRATIONS = [
    ['SessionStart', 0, 'workspace-update-check'],
    ['SessionStart', 1, 'session-start'],
    ['PreToolUse', 0, 'workspace-update-check'],
    ['PreToolUse', 1, 'repo-write-detection'],
    ['PreToolUse', 2, 'bash-output-advisory'],
  ];
  const asRegistrations = (list) => list.map((entry) => [entry.event, entry.index, entry.hook]);
  // A 0.29 command with the path of its script alone moved to the plugin's
  // copy: what --keep-hooks makes of a registration, everything else in it as
  // it was.
  const followed = (command) => command.replace('/.claude/hooks/', '/.claude/skills/ulysses/hooks/');
  const keptHook = (name, extra = {}) => ({ ...oldHook(name, extra), command: followed(OLD_HOOK(name)) });
  // The classifier's changed entries, as the Event/hook pairs the answers are
  // given in.
  const changedPairs = (root) => classifyUpdate({ root }).hookMigration.changed.map((entry) => `${entry.event}/${entry.hook}`);

  // ---- retireShippedHooks ----
  {
    const { root } = setup029();
    const result = classifyUpdate({ root });
    assertEq(result.hookMigration, {
      retire: SHIPPED_REGISTRATIONS.map(([event, index, hook]) => ({ event, index, hook })),
      disable: [],
      changed: [],
      keep: [],
      askAllOff: false,
    }, "retireShippedHooks: every registration of a shipped hook is retired, by event and index; nothing else moves, and the all-off question is not this workspace's");
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- retireWithoutBase ----
  // Offline, nothing is staged to compare a registration with. Retirement
  // does not depend on it: a registration that names a shipped hook goes,
  // however the workspace may have changed it.
  {
    const { root, payload } = setup029();
    assertTrue(!existsSync(join(payload, '.template-base')), 'retireWithoutBase: no base is staged');
    editSettings(root, (settings) => { settings.hooks.SessionStart[0].hooks[1].timeout = 60000; });
    const result = classifyUpdate({ root });
    assertEq(asRegistrations(result.hookMigration.retire), SHIPPED_REGISTRATIONS,
      'retireWithoutBase: every shipped registration is retired with no base to compare against');
    assertEq([result.hookMigration.changed, result.hookMigration.disable, result.hookMigration.keep], [[], [], []],
      'retireWithoutBase: nothing can be called changed, and every shipped hook is still registered');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- removedHookBecomesDisabled ----
  // A shipped registration the workspace deleted was switched off on
  // purpose. Left as it is, the plugin would start running that hook again,
  // so its name is reported as one to disable.
  {
    const { root } = setup029();
    editSettings(root, (settings) => {
      settings.hooks.PreToolUse[0].hooks = settings.hooks.PreToolUse[0].hooks.filter((hook) => !hook.command.includes('bash-output-advisory'));
    });
    const result = classifyUpdate({ root });
    assertEq(result.hookMigration.disable, ['bash-output-advisory'],
      'removedHookBecomesDisabled: a shipped hook with no registration left is reported to be disabled');
    assertEq(asRegistrations(result.hookMigration.retire), SHIPPED_REGISTRATIONS.slice(0, 4),
      'removedHookBecomesDisabled: the four registrations that remain are still retired');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- changedMatcherIsChanged ----
  // A matcher belongs to a matcher group, not to one registration: it says
  // which tool calls the group's hooks run for. With the merge base staged,
  // a group whose matcher is not what shipped was changed by the workspace,
  // and every shipped registration in it is a decision of its own — reported
  // as changed, with both sides shown, not retired unseen.
  {
    const fx = setup029();
    stageBase(fx);
    editSettings(fx.root, (settings) => { settings.hooks.PreToolUse[0].matcher = 'Write|Edit'; });
    const result = classifyUpdate({ root: fx.root });
    assertEq(result.hookMigration.changed.map((entry) => [entry.event, entry.hook]), [
      ['PreToolUse', 'workspace-update-check'],
      ['PreToolUse', 'repo-write-detection'],
      ['PreToolUse', 'bash-output-advisory'],
    ], 'changedMatcherIsChanged: a changed group matcher makes every shipped registration in the group changed');
    assertEq(result.hookMigration.changed[1], {
      event: 'PreToolUse',
      hook: 'repo-write-detection',
      workspace: oldHook('repo-write-detection'),
      base: oldHook('repo-write-detection'),
      matcher: { workspace: 'Write|Edit', base: null },
    }, 'changedMatcherIsChanged: each is reported with the workspace\'s entry, what shipped, and the matcher on each side — the entries are alike, the group around them is not');
    assertEq(result.hookMigration.changed.map((entry) => entry.matcher), [
      { workspace: 'Write|Edit', base: null },
      { workspace: 'Write|Edit', base: null },
      { workspace: 'Write|Edit', base: null },
    ], 'changedMatcherIsChanged: every changed registration of the group carries the matcher difference, so the operator can see what differs');
    assertEq(asRegistrations(result.hookMigration.retire), SHIPPED_REGISTRATIONS.slice(0, 2),
      'changedMatcherIsChanged: none of the group is retired; SessionStart\'s two still are');
    assertEq(result.hookMigration.disable, [], 'changedMatcherIsChanged: the hooks count as registered — none is disabled');

    // Answered "keep", a registration stays in its group with the group's
    // matcher, its command keeping everything but the path of its script.
    // workspace-update-check is answered "plugin": it is registered on
    // SessionStart as well, and keeping is by hook name. So SessionStart's
    // two registrations are retired with it, and the group keeps the other
    // two.
    const applied = runCli([
      '--apply-hook-migration', '--root', fx.root,
      '--plugin-hooks', 'PreToolUse/workspace-update-check', '--keep-hooks', 'repo-write-detection, bash-output-advisory',
    ]);
    assertEq(applied.status, 0, `changedMatcherIsChanged: --apply-hook-migration exits 0 (stderr: ${applied.stderr.trim().slice(0, 200)})`);
    assertEq(applied.json.kept.map((entry) => [entry.event, entry.hook]), [['PreToolUse', 'repo-write-detection'], ['PreToolUse', 'bash-output-advisory']],
      'changedMatcherIsChanged: the two kept are reported where they sit');
    assertEq(readJson(fx.root, '.claude/settings.json').hooks, {
      PreToolUse: [{ hooks: [keptHook('repo-write-detection'), keptHook('bash-output-advisory')], matcher: 'Write|Edit' }],
    }, 'changedMatcherIsChanged: they stay in their group, matcher and all, while the third and SessionStart\'s registrations are retired');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- a group matcher that matches what shipped is no change ----
  {
    const fx = setup029();
    editSettings(fx.root, (settings) => { settings.hooks.PreToolUse[0].matcher = 'Edit'; });
    stageBase(fx, (settings) => { settings.hooks.PreToolUse[0].matcher = 'Edit'; });
    const result = classifyUpdate({ root: fx.root });
    assertEq(result.hookMigration.changed, [], 'a group matcher the base also carries is what shipped: nothing is changed');
    assertEq(asRegistrations(result.hookMigration.retire), SHIPPED_REGISTRATIONS, 'and every registration is retired as usual');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- a matcher on both sides, another one on each ----
  // The base's group ran for Edit calls; the workspace widened it. Both
  // matchers are named, each on its side.
  {
    const fx = setup029();
    editSettings(fx.root, (settings) => { settings.hooks.PreToolUse[0].matcher = 'Write|Edit'; });
    stageBase(fx, (settings) => { settings.hooks.PreToolUse[0].matcher = 'Edit'; });
    const result = classifyUpdate({ root: fx.root });
    assertEq(result.hookMigration.changed.map((entry) => entry.matcher),
      [{ workspace: 'Write|Edit', base: 'Edit' }, { workspace: 'Write|Edit', base: 'Edit' }, { workspace: 'Write|Edit', base: 'Edit' }],
      'a matcher the base also carries is named on both sides of each changed entry');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- changedTimeoutIsChanged ----
  // A registration changed in its own right — its timeout here — is changed
  // on its own; the rest of its group is retired as usual.
  {
    const fx = setup029();
    stageBase(fx);
    editSettings(fx.root, (settings) => { settings.hooks.PreToolUse[0].hooks[1].timeout = 15000; });
    const result = classifyUpdate({ root: fx.root });
    const base = oldHook('repo-write-detection');
    assertEq(result.hookMigration.changed, [{
      event: 'PreToolUse',
      hook: 'repo-write-detection',
      workspace: { ...base, timeout: 15000 },
      base,
    }], 'changedTimeoutIsChanged: a registration with another timeout is reported with what the workspace holds and what shipped');
    assertEq(asRegistrations(result.hookMigration.retire),
      SHIPPED_REGISTRATIONS.filter(([, , hook]) => hook !== 'repo-write-detection'),
      'changedTimeoutIsChanged: it is not retired, and the rest of its group is');
    assertEq(result.hookMigration.disable, [], 'changedTimeoutIsChanged: it counts as registered — the hook is not disabled');
    assertTrue(!('matcher' in result.hookMigration.changed[0]),
      'changedTimeoutIsChanged: the matchers are equal, so no matcher field is added');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- partialHookRemovalIsChanged ----
  // workspace-update-check was registered on two events. The workspace
  // removed it from one and left the other: that is a change to ask about,
  // not a hook switched off.
  {
    const fx = setup029();
    stageBase(fx);
    editSettings(fx.root, (settings) => { settings.hooks.PreToolUse[0].hooks.splice(0, 1); });
    const result = classifyUpdate({ root: fx.root });
    assertEq(result.hookMigration.disable, [], 'partialHookRemovalIsChanged: a hook still registered on one event is not disabled');
    assertEq(result.hookMigration.changed, [{
      event: 'PreToolUse',
      hook: 'workspace-update-check',
      workspace: null,
      base: oldHook('workspace-update-check'),
    }], 'partialHookRemovalIsChanged: the registration that is gone is reported as changed, with what shipped');
    assertEq(asRegistrations(result.hookMigration.retire), [
      ['SessionStart', 0, 'workspace-update-check'],
      ['SessionStart', 1, 'session-start'],
      ['PreToolUse', 0, 'repo-write-detection'],
      ['PreToolUse', 1, 'bash-output-advisory'],
    ], 'partialHookRemovalIsChanged: the registration that remains is still retired, and the others with it');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- partial removal from a group that carried a matcher ----
  // The base ran the hook on that event for Edit calls only, and the
  // workspace dropped it: the entry says which matcher the missing
  // registration ran under.
  {
    const fx = setup029();
    stageBase(fx, (settings) => { settings.hooks.PreToolUse[0].matcher = 'Edit'; });
    editSettings(fx.root, (settings) => {
      settings.hooks.PreToolUse[0].matcher = 'Edit';
      settings.hooks.PreToolUse[0].hooks.splice(0, 1);
    });
    const result = classifyUpdate({ root: fx.root });
    assertEq(result.hookMigration.changed, [{
      event: 'PreToolUse',
      hook: 'workspace-update-check',
      workspace: null,
      base: oldHook('workspace-update-check'),
      matcher: { workspace: null, base: 'Edit' },
    }], 'a registration dropped from an event whose base group carried a matcher names that matcher');
    assertEq(asRegistrations(result.hookMigration.retire), [
      ['SessionStart', 0, 'workspace-update-check'],
      ['SessionStart', 1, 'session-start'],
      ['PreToolUse', 0, 'repo-write-detection'],
      ['PreToolUse', 1, 'bash-output-advisory'],
    ], 'and the two kept in the group, its matcher unchanged, are retired');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- a shipped hook on an event of the workspace's own ----
  // The workspace registered a shipped hook where the template never did.
  // Nothing shipped to compare it with: changed, with no base.
  {
    const fx = setup029();
    stageBase(fx);
    editSettings(fx.root, (settings) => { settings.hooks.PostToolUse = [{ hooks: [oldHook('session-start')] }]; });
    const result = classifyUpdate({ root: fx.root });
    assertEq(result.hookMigration.changed, [{ event: 'PostToolUse', hook: 'session-start', workspace: oldHook('session-start'), base: null }],
      'a shipped hook on an event the template never registered it on is changed, with no base');
    assertEq(asRegistrations(result.hookMigration.retire), SHIPPED_REGISTRATIONS,
      'and the registrations where the template put it are retired as before');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- userHookKept ----
  // A registration the workspace added itself names no shipped hook — or
  // names a hook file of its own. It is the workspace's: kept, and named so
  // the skill can say it was left alone.
  {
    const { root } = setup029();
    put(root, legacy('hooks/my-guard.mjs'), '// ours\n');
    editSettings(root, (settings) => {
      settings.hooks.PostToolUse = [{ hooks: [{ type: 'command', command: OLD_HOOK('my-guard') }] }];
      settings.hooks.SessionStart.push({ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }] });
    });
    const result = classifyUpdate({ root });
    assertEq(result.hookMigration.keep, [{ event: 'SessionStart', index: 2 }, { event: 'PostToolUse', index: 0 }],
      'userHookKept: the workspace\'s own registrations are kept, across matcher groups');
    assertEq(asRegistrations(result.hookMigration.retire), SHIPPED_REGISTRATIONS, 'userHookKept: the shipped ones are retired as before');
    assertTrue(result.removed.some((entry) => entry.file === legacy('hooks/my-guard.mjs') && entry.userOwned === true),
      'userHookKept: the hook file of the workspace\'s own is the workspace\'s, not a removal');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- no baseline: the payload's registration says what shipped ----
  // A workspace that predates baselines has no record of what its version
  // shipped. The payload's hooks.json still says which hooks are the
  // template's, so their registrations are retired. For a hook with no
  // registration left, the old script on disk is the evidence that the
  // workspace's version shipped it; without it, a hook added after that
  // version would be switched off for never having been on.
  {
    const { root, payload } = setup029();
    rmSync(join(root, '.claude', '.template-baseline.json'));
    // The staged hooks.json names one hook: only that one is known to ship.
    const oneKnown = classifyUpdate({ root });
    assertEq(asRegistrations(oneKnown.hookMigration.retire), [['SessionStart', 1, 'session-start']],
      'with no baseline, a registration is retired when the payload\'s hooks.json names its hook');
    assertEq(oneKnown.hookMigration.keep, [
      { event: 'SessionStart', index: 0 }, { event: 'PreToolUse', index: 0 }, { event: 'PreToolUse', index: 1 }, { event: 'PreToolUse', index: 2 },
    ], 'with no baseline, a registration naming any other hook is kept');
    assertEq(oneKnown.hookMigration.disable, [], 'with no baseline, a registered hook is not disabled');

    // The payload's registration is in exec form, naming each script through
    // the plugin root.
    const pluginHook = (name) => ({ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/hooks/' + name + '.mjs'], timeout: 5 });
    putJson(payload, `${PLUGIN}/hooks/hooks.json`, {
      hooks: {
        SessionStart: [{ hooks: [pluginHook('workspace-update-check'), pluginHook('session-start')] }],
        PreToolUse: [{ hooks: [pluginHook('workspace-update-check'), pluginHook('repo-write-detection'), pluginHook('bash-output-advisory')] }],
      },
    });
    editSettings(root, (settings) => { delete settings.hooks.PreToolUse; });
    // bash-output-advisory never reached this workspace: there is no script.
    rmSync(join(root, legacy('hooks/bash-output-advisory.mjs')));
    const allFour = classifyUpdate({ root });
    assertEq(allFour.hookMigration.retire.map((entry) => entry.hook), ['workspace-update-check', 'session-start'],
      'a payload naming all four hooks: the two still registered are retired');
    assertEq(allFour.hookMigration.disable, ['repo-write-detection'],
      'with no baseline, a hook with no registration left is disabled when its old script is on disk, and not when the workspace never had it');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- already on the plugin ----
  // A workspace that has made the move holds no old registration. Its
  // baseline may still record the old paths until the update rewrites it;
  // that record is stale and says nothing: no hook is retired and none is
  // disabled — a registration set with nothing left in it is no evidence
  // that anything was switched off. A hook the workspace switched off before
  // is its own list's business.
  {
    const { root, payload } = setup029();
    for (const key of Object.keys(SHIPPED_029)) rmSync(join(root, legacy(key)), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    cpSync(join(payload, PLUGIN), join(root, PLUGIN), { recursive: true });
    editSettings(root, (settings) => { delete settings.hooks; });
    const result = classifyUpdate({ root });
    assertEq(result.moved, [], 'a workspace already on the plugin has nothing left to move');
    assertEq(result.hookMigration, { retire: [], disable: [], changed: [], keep: [], askAllOff: false },
      'already on the plugin: a stale baseline record of the old paths retires nothing and disables nothing');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- applying the move ----
  // Both apply modes classify the workspace again as they start, so they act
  // on what is there now, and print JSON. They write only under the root
  // they are given.
  // The files under a folder of the workspace, as workspace-relative paths.
  const filesUnder = (root, rel) => {
    const dir = join(root, rel);
    if (!existsSync(dir)) return null;
    return readdirSync(dir, { withFileTypes: true })
      .flatMap((entry) => (entry.isDirectory() ? filesUnder(root, `${rel}/${entry.name}`).map((f) => `${entry.name}/${f}`) : [entry.name]))
      .sort();
  };

  // ---- applyMovesWritesAndDeletes ----
  // --apply-moves does what the batch kinds say, and only those: the
  // payload's bytes for identical and updated, the workspace's own for
  // localOnly. Then the old copy goes, and a legacy folder the move has
  // emptied goes with it. differs and deletedLocally are listed and left
  // alone, and so is everything of the workspace's own.
  {
    const { root } = setup029();
    const braindumpLocal = '# braindump v1\n\n## Our own step\n';
    const handoffLocal = '# handoff v1\n\n## Our own step\n';
    put(root, legacy('skills/braindump/SKILL.md'), braindumpLocal);
    put(root, legacy('skills/handoff/SKILL.md'), handoffLocal);
    rmSync(join(root, legacy('skills/promote/SKILL.md')));
    // A script of the workspace's own, in a folder the move would else empty.
    put(root, legacy('scripts/my-helper.mjs'), '// ours\n');

    const r = runCli(['--apply-moves', '--root', root]);
    assertEq(r.status, 0, `applyMovesWritesAndDeletes: --apply-moves exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(r.json.moved.map((entry) => [entry.file, entry.kind]), [
      [plugin('agents/reviewer.md'), 'identical'],
      [plugin('hooks/bash-output-advisory.mjs'), 'identical'],
      [plugin('hooks/repo-write-detection.mjs'), 'identical'],
      [plugin('hooks/session-start.mjs'), 'identical'],
      [plugin('hooks/workspace-update-check.mjs'), 'identical'],
      [plugin('lib/freshness.mjs'), 'identical'],
      [plugin('recipes/migrate-from-notion.md'), 'identical'],
      [plugin('scripts/chat-record.mjs'), 'updated'],
      [plugin('scripts/team-roster.mjs'), 'identical'],
      [plugin('skills/aside/SKILL.md'), 'identical'],
      [plugin('skills/braindump/SKILL.md'), 'localOnly'],
    ], 'applyMovesWritesAndDeletes: the three batch kinds are applied, and only those');
    assertEq(r.json.skipped.map((entry) => [entry.file, entry.kind]), [
      [plugin('skills/handoff/SKILL.md'), 'differs'],
      [plugin('skills/promote/SKILL.md'), 'deletedLocally'],
    ], 'applyMovesWritesAndDeletes: differs and deletedLocally are listed as skipped');

    // What landed at the plugin paths, and from which side.
    assertEq(readFileSync(join(root, plugin('skills/aside/SKILL.md')), 'utf8'), '# aside v1\n',
      'applyMovesWritesAndDeletes: an identical file lands from the payload');
    assertEq(readFileSync(join(root, plugin('scripts/chat-record.mjs')), 'utf8'), '// chat-record v2\n',
      'applyMovesWritesAndDeletes: an updated file takes the payload\'s change');
    assertEq(readFileSync(join(root, plugin('skills/braindump/SKILL.md')), 'utf8'), braindumpLocal,
      'applyMovesWritesAndDeletes: a local edit is carried over in the workspace\'s own bytes — never overwritten');

    // What was left alone.
    assertTrue(!existsSync(join(root, plugin('skills/handoff/SKILL.md')))
      && readFileSync(join(root, legacy('skills/handoff/SKILL.md')), 'utf8') === handoffLocal,
    'applyMovesWritesAndDeletes: a file that differs on both sides is not written and not moved');
    assertTrue(!existsSync(join(root, plugin('skills/promote/SKILL.md'))),
      'applyMovesWritesAndDeletes: a file deleted locally is not restored by the move');

    // The old copies are gone, and the folders the move emptied with them.
    assertEq(filesUnder(root, '.claude'), [
      '.template-baseline.json',
      'scripts/my-helper.mjs',
      'settings.json',
      'skills/handoff/SKILL.md',
      'skills/my-skill/SKILL.md',
      'skills/ulysses/agents/reviewer.md',
      'skills/ulysses/hooks/bash-output-advisory.mjs',
      'skills/ulysses/hooks/repo-write-detection.mjs',
      'skills/ulysses/hooks/session-start.mjs',
      'skills/ulysses/hooks/workspace-update-check.mjs',
      'skills/ulysses/lib/freshness.mjs',
      'skills/ulysses/recipes/migrate-from-notion.md',
      'skills/ulysses/scripts/chat-record.mjs',
      'skills/ulysses/scripts/team-roster.mjs',
      'skills/ulysses/skills/aside/SKILL.md',
      'skills/ulysses/skills/braindump/SKILL.md',
    ], 'applyMovesWritesAndDeletes: the emptied folders — hooks, agents, lib, recipes — are pruned; .claude and the folders still holding files stay');
    assertEq(readFileSync(join(root, legacy('scripts/my-helper.mjs')), 'utf8'), '// ours\n',
      'applyMovesWritesAndDeletes: a script of the workspace\'s own stays where it works');
    assertEq(readFileSync(join(root, legacy('skills/my-skill/SKILL.md')), 'utf8'), '# mine\n',
      'applyMovesWritesAndDeletes: a skill of the workspace\'s own is never moved into the plugin');

    // What is left for the operator, and nothing twice.
    const after = classifyUpdate({ root });
    assertEq(after.moved.map((entry) => [entry.file, entry.kind]), [
      [plugin('skills/handoff/SKILL.md'), 'differs'],
      [plugin('skills/promote/SKILL.md'), 'deletedLocally'],
    ], 'applyMovesWritesAndDeletes: afterwards only the two decisions are still to move');
    assertEq(after.removed, [
      { file: legacy('scripts/my-helper.mjs'), userOwned: true },
      { file: legacy('skills/my-skill/SKILL.md'), userOwned: true },
    ], 'applyMovesWritesAndDeletes: the workspace\'s own files are still reported as its own');
    const again = runCli(['--apply-moves', '--root', root]);
    assertEq([again.status, again.json.moved, again.json.skipped.map((entry) => entry.kind)], [0, [], ['differs', 'deletedLocally']],
      'applyMovesWritesAndDeletes: a second run moves nothing more');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- applyMovesRewritesRegistry ----
  // The registry's keys follow their files to the plugin paths; localFiles is
  // left as the workspace wrote it, and an entry that matched a moved path
  // is reported. Anything else in the file stays.
  {
    const { root } = setup029();
    putJson(root, '.claude/template-modifications.json', {
      localFiles: ['skills/my-skill/**', 'hooks/**'],
      modifications: {
        'scripts/chat-record.mjs': 'our title format',
        'skills/braindump/SKILL.md': 'our flow',
        'skills/my-skill/SKILL.md': 'ours',
        'rules/core.md': 'a rule',
      },
      schema: 2,
    });
    const r = runCli(['--apply-moves', '--root', root]);
    assertEq(r.status, 0, `applyMovesRewritesRegistry: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(r.json.registry, {
      rewritten: [
        ['scripts/chat-record.mjs', 'skills/ulysses/scripts/chat-record.mjs'],
        ['skills/braindump/SKILL.md', 'skills/ulysses/skills/braindump/SKILL.md'],
      ],
      localFilesHits: ['hooks/**'],
    }, 'applyMovesRewritesRegistry: the moved keys are rewritten and reported, and so is the localFiles glob that matched a moved path');
    assertEq(readJson(root, '.claude/template-modifications.json'), {
      localFiles: ['skills/my-skill/**', 'hooks/**'],
      modifications: {
        'skills/ulysses/scripts/chat-record.mjs': 'our title format',
        'skills/ulysses/skills/braindump/SKILL.md': 'our flow',
        'skills/my-skill/SKILL.md': 'ours',
        'rules/core.md': 'a rule',
      },
      schema: 2,
    }, 'applyMovesRewritesRegistry: keys of moved files name the plugin paths; the rest of the file is as it was');
    // The reason is found where the file is now. Until the update ends it is
    // the old baseline that is on disk, recording the old path, so a fresh
    // edit at the plugin path is one to ask about — with its reason.
    put(root, plugin('skills/braindump/SKILL.md'), '# braindump v1\n\n## Our own step\n');
    const after = classifyUpdate({ root });
    assertEq(after.differs, [{ file: plugin('skills/braindump/SKILL.md'), reason: 'our flow' }],
      'applyMovesRewritesRegistry: after the move the registered reason is read at the plugin path');

    // A registry that does not parse stops the move before anything is written.
    const broken = setup029();
    put(broken.root, '.claude/template-modifications.json', '{ not json\n');
    const refused = runCli(['--apply-moves', '--root', broken.root]);
    assertEq(refused.status, 1, 'applyMovesRewritesRegistry: an unparseable registry is refused with exit 1');
    assertTrue(refused.stderr.includes('template-modifications.json'), 'applyMovesRewritesRegistry: the refusal names the registry');
    assertTrue(existsSync(join(broken.root, legacy('skills/aside/SKILL.md'))) && !existsSync(join(broken.root, plugin('skills/aside/SKILL.md'))),
      'applyMovesRewritesRegistry: nothing was moved');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(broken.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- applyHookMigration ----
  // --apply-hook-migration takes the retired registrations out of
  // settings.json and records the disabled hooks in workspace.json. A
  // registration of the workspace's own stays where it is, an event with
  // nothing left goes, and the list already in workspace.json is kept.
  {
    const { root } = setup029();
    editSettings(root, (settings) => {
      settings.hooks.PreToolUse[0].hooks = settings.hooks.PreToolUse[0].hooks.filter((hook) => !hook.command.includes('bash-output-advisory'));
      // A registration of the workspace's own, in a second matcher group.
      settings.hooks.SessionStart.push({ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi from us' }] });
    });
    putJson(root, 'workspace.json', {
      workspace: { name: 'fixture', initialized: true, templateVersion: '0.29.0', disabledHooks: ['subagent-start'] },
      repos: { app: {} },
    });

    const r = runCli(['--apply-hook-migration', '--root', root]);
    assertEq(r.status, 0, `applyHookMigration: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(r.json.retired, [
      { event: 'SessionStart', index: 0, hook: 'workspace-update-check' },
      { event: 'SessionStart', index: 1, hook: 'session-start' },
      { event: 'PreToolUse', index: 0, hook: 'workspace-update-check' },
      { event: 'PreToolUse', index: 1, hook: 'repo-write-detection' },
    ], 'applyHookMigration: the retired registrations are reported');
    assertEq(r.json.disabled, ['subagent-start', 'bash-output-advisory'], 'applyHookMigration: the list as it now stands, the old entry kept');
    assertEq(r.json.kept, [], 'applyHookMigration: nothing is kept');

    const settings = readJson(root, '.claude/settings.json');
    assertEq(settings.hooks, {
      SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi from us' }] }],
    }, 'applyHookMigration: the user\'s hook is kept in its own group, and an event with nothing left is dropped');
    assertTrue(!JSON.stringify(settings).includes('.claude/hooks/'), 'applyHookMigration: settings.json has no shipped-hook entry');
    assertEq(settings.permissions, { allow: ['Bash(git:*)'], deny: [] }, 'applyHookMigration: everything else in settings.json is as it was');
    assertEq(readJson(root, 'workspace.json'), {
      workspace: { name: 'fixture', initialized: true, templateVersion: '0.29.0', disabledHooks: ['subagent-start', 'bash-output-advisory'] },
      repos: { app: {} },
    }, 'applyHookMigration: disabledHooks is merged without a duplicate and with the existing entry first');

    const again = runCli(['--apply-hook-migration', '--root', root]);
    assertEq([again.status, again.json.retired, again.json.disabled], [0, [], ['subagent-start', 'bash-output-advisory']],
      'applyHookMigration: a second run retires nothing more and adds nothing twice');
    assertEq(readJson(root, '.claude/settings.json'), settings, 'applyHookMigration: and leaves settings.json as it was');

    // When every registration was shipped, the hooks key goes entirely.
    const allShipped = setup029();
    runCli(['--apply-hook-migration', '--root', allShipped.root]);
    assertEq(readJson(allShipped.root, '.claude/settings.json'), { permissions: { allow: ['Bash(git:*)'], deny: [] } },
      'applyHookMigration: a settings.json left with no registration loses its hooks key');

    // A hook to disable that cannot be recorded stops the migration before
    // settings.json is touched.
    const broken = setup029();
    editSettings(broken.root, (settings) => { delete settings.hooks.PreToolUse; });
    put(broken.root, 'workspace.json', '{ not json\n');
    const refused = runCli(['--apply-hook-migration', '--root', broken.root]);
    assertEq(refused.status, 1, 'applyHookMigration: an unparseable workspace.json is refused with exit 1');
    assertTrue(refused.stderr.includes('workspace.json'), 'applyHookMigration: the refusal names workspace.json');
    assertEq(readJson(broken.root, '.claude/settings.json').hooks.SessionStart[0].hooks.length, 2,
      'applyHookMigration: settings.json was not touched');
    for (const r of [root, allShipped.root, broken.root]) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- upgrade029to030 ----
  // One workspace, end to end: a 0.29 workspace with a locally edited skill
  // that the template changed too, a locally edited script, a PostToolUse
  // hook of its own, and one shipped registration removed. The update runs
  // the steps /workspace-update runs — classify, apply the moves, apply the
  // hook migration, apply the clean three-way merge, rewrite the baseline —
  // and ends on the plugin layout with every local decision kept.
  {
    const { root, payload } = setup029();
    // The edited skill: changed on both sides, in different places.
    const handoffBase = '# handoff\n\nstep one\nstep two\n';
    const handoffLocal = '# handoff\n\nstep one\nstep two\n\n## Our own step\n';
    const handoffTemplate = '# handoff\n\nStep one, reworded\nstep two\n';
    put(root, legacy('skills/handoff/SKILL.md'), handoffLocal);
    put(payload, plugin('skills/handoff/SKILL.md'), handoffTemplate);
    put(payload, `.template-base/${legacy('skills/handoff/SKILL.md')}`, handoffBase);
    // The edited script: the workspace's change alone.
    const rosterLocal = '// team-roster v1\n\n// our addition\n';
    put(root, legacy('scripts/team-roster.mjs'), rosterLocal);
    // The baseline records what 0.29 shipped: the skill as staged above.
    const baseline = readJson(root, '.claude/.template-baseline.json');
    baseline.files[legacy('skills/handoff/SKILL.md')] = sha(handoffBase);
    putJson(root, '.claude/.template-baseline.json', baseline);
    // Hooks: one of the workspace's own, and bash-output-advisory removed.
    const userHook = { type: 'command', command: 'echo "tool used"' };
    editSettings(root, (settings) => {
      settings.hooks.PreToolUse[0].hooks = settings.hooks.PreToolUse[0].hooks.filter((hook) => !hook.command.includes('bash-output-advisory'));
      settings.hooks.PostToolUse = [{ hooks: [userHook] }];
    });

    // 1. Classify.
    const first = classifyUpdate({ root });
    assertEq(first.moved.length, 13, 'upgrade029to030: every file the baseline records at a legacy path is a moved entry');
    assertEq(first.moved.filter((entry) => !['identical', 'updated'].includes(entry.kind)).map((entry) => [entry.file, entry.kind]), [
      [plugin('scripts/team-roster.mjs'), 'localOnly'],
      [plugin('skills/handoff/SKILL.md'), 'differs'],
    ], 'upgrade029to030: the two local edits are the two entries that are not plain moves');
    assertEq(asRegistrations(first.hookMigration.retire).length, 4, 'upgrade029to030: four shipped registrations are retired');
    assertEq(first.hookMigration.disable, ['bash-output-advisory'], 'upgrade029to030: the registration removed before the update is one to disable');
    assertEq(first.hookMigration.keep, [{ event: 'PostToolUse', index: 0 }], 'upgrade029to030: the workspace\'s own hook is kept');

    // 2. Apply the moves.
    const moves = runCli(['--apply-moves', '--root', root]);
    assertEq(moves.status, 0, `upgrade029to030: --apply-moves exits 0 (stderr: ${moves.stderr.trim().slice(0, 200)})`);
    assertEq([moves.json.moved.length, moves.json.skipped.map((entry) => entry.kind)], [12, ['differs']],
      'upgrade029to030: twelve files move; the skill that differs on both sides waits');
    assertEq(readFileSync(join(root, plugin('scripts/team-roster.mjs')), 'utf8'), rosterLocal,
      'upgrade029to030: the edited script moved in the workspace\'s own bytes');

    // 3. Apply the hook migration.
    const hooks = runCli(['--apply-hook-migration', '--root', root]);
    assertEq(hooks.status, 0, `upgrade029to030: --apply-hook-migration exits 0 (stderr: ${hooks.stderr.trim().slice(0, 200)})`);
    assertEq([hooks.json.retired.length, hooks.json.disabled], [4, ['bash-output-advisory']], 'upgrade029to030: four registrations retired, one hook disabled');

    // 4. Apply the clean merge, as the skill does once the operator approves
    //    it: the merged file goes to the plugin path and the old copy goes.
    const merge = mergeTemplateFiles({ root });
    assertEq(merge.merged.map((entry) => [entry.path, entry.conflicts]), [[plugin('skills/handoff/SKILL.md'), 0]],
      'upgrade029to030: the skill that differs on both sides merges cleanly');
    const mergedText = readFileSync(merge.merged[0].out, 'utf8');
    cpSync(merge.merged[0].out, join(root, plugin('skills/handoff/SKILL.md')));
    rmSync(join(root, legacy('skills/handoff/SKILL.md')));
    runCli(['--prune-empty', '--root', root, legacy('skills/handoff/SKILL.md')]);

    // What the update leaves.
    assertEq(mergedText, '# handoff\n\nStep one, reworded\nstep two\n\n## Our own step\n',
      'upgrade029to030: the merged skill keeps the template\'s change and the local edit');
    assertEq([
      readFileSync(join(root, plugin('skills/handoff/SKILL.md')), 'utf8'),
      readFileSync(join(root, plugin('scripts/team-roster.mjs')), 'utf8'),
      readFileSync(join(root, plugin('scripts/chat-record.mjs')), 'utf8'),
    ], [mergedText, rosterLocal, '// chat-record v2\n'],
    'upgrade029to030: the edits are at the plugin paths, and the template\'s change is taken where there was none');
    for (const folder of ['hooks', 'scripts', 'lib', 'agents', 'recipes']) {
      assertTrue(!existsSync(join(root, '.claude', folder)), `upgrade029to030: nothing is left under .claude/${folder}/`);
    }
    assertEq(filesUnder(root, '.claude/skills/my-skill'), ['SKILL.md'], 'upgrade029to030: the workspace\'s own skill is where it was');
    const settings = readJson(root, '.claude/settings.json');
    assertEq(settings.hooks, { PostToolUse: [{ hooks: [userHook] }] }, 'upgrade029to030: the user hook is kept');
    assertTrue(!JSON.stringify(settings).includes('.claude/hooks/'), 'upgrade029to030: settings.json has no shipped-hook entry');
    assertEq(readJson(root, 'workspace.json').workspace.disabledHooks, ['bash-output-advisory'],
      'upgrade029to030: the hook removed before the update stays off');

    // 5. The update ends by rewriting the baseline. From then on the
    //    workspace is on the plugin layout: nothing is left to move, and the
    //    two local edits are what they are — the workspace's own.
    const rewrite = runCli(['--write-baseline', '--root', root]);
    assertEq(rewrite.status, 0, 'upgrade029to030: --write-baseline exits 0');
    const after = classifyUpdate({ root });
    assertEq([after.moved, after.hookMigration], [[], { retire: [], disable: [], changed: [], keep: [], askAllOff: false }],
      'upgrade029to030: nothing is left to move, and no registration is left to migrate');
    assertEq(after.removed, [{ file: legacy('skills/my-skill/SKILL.md'), userOwned: true }],
      'upgrade029to030: only the workspace\'s own skill is offered, and as its own');
    assertEq(after.localOnly.map(pathOf), [plugin('scripts/team-roster.mjs'), plugin('skills/handoff/SKILL.md')],
      'upgrade029to030: the two local edits are reported as local, at the plugin paths');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // A 0.29 workspace with the merge base staged and `edit` applied to its
  // settings.json: what a changed registration needs to be told from one that
  // shipped as it is.
  const staged = (edit) => {
    const fx = setup029();
    stageBase(fx);
    editSettings(fx.root, edit);
    return fx;
  };
  // Everything in a workspace outside the payload, by path and bytes.
  const snapshot = (root) => {
    const walk = (dir, rel) => readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((entry) => {
        const path = join(dir, entry.name);
        const name = rel ? `${rel}/${entry.name}` : entry.name;
        if (name === '.workspace-update') return [];
        return entry.isDirectory() ? walk(path, name) : [[name, readFileSync(path, 'utf8')]];
      });
    return Object.fromEntries(walk(root, ''));
  };
  const bytesOf = (root, rel) => readFileSync(join(root, rel), 'utf8');
  // A text in CRLF, as a Windows checkout holds a JSON file the engine writes
  // in LF.
  const crlf = (text) => text.replace(/\n/g, '\r\n');
  const isCrlf = (text) => text.includes('\r\n') && !/(?<!\r)\n/.test(text);

  // The nine hooks 0.29 really shipped, registered in ten places, with the
  // merge base staged and session-end's timeout edited here: one changed
  // registration beside nine to retire, and eight of the nine hooks among
  // them. The shape the answers to a changed registration are given in.
  function nineHooked() {
    const { root, payload } = setup029();
    const rest = ['version-freshness-check', 'subagent-start', 'pre-compact', 'post-compact', 'session-end'];
    const baseline = readJson(root, '.claude/.template-baseline.json');
    for (const name of rest) {
      put(root, legacy(`hooks/${name}.mjs`), `// ${name} v1\n`);
      put(payload, plugin(`hooks/${name}.mjs`), `// ${name} v1\n`);
      baseline.files[legacy(`hooks/${name}.mjs`)] = sha(`// ${name} v1\n`);
    }
    putJson(root, '.claude/.template-baseline.json', baseline);
    const shipped = settings029({
      SessionStart: [{ hooks: [oldHook('workspace-update-check'), oldHook('session-start', { timeout: 30000 }), oldHook('version-freshness-check')] }],
      SubagentStart: [{ hooks: [oldHook('subagent-start')] }],
      PreCompact: [{ hooks: [oldHook('pre-compact')] }],
      PostCompact: [{ hooks: [oldHook('post-compact')] }],
      PreToolUse: [{ hooks: [oldHook('workspace-update-check'), oldHook('repo-write-detection'), oldHook('bash-output-advisory')] }],
      SessionEnd: [{ hooks: [oldHook('session-end', { timeout: 15000 })] }],
    });
    putJson(root, '.claude/settings.json', shipped);
    putJson(payload, '.template-base/.claude/settings.json', shipped);
    editSettings(root, (settings) => { settings.hooks.SessionEnd[0].hooks[0].timeout = 60000; });
    return { root, payload };
  }

  // ---- unansweredChangedRefuses ----
  // A changed registration is the operator's to decide, and the retirements
  // must not go ahead of the decision. A pass with a changed entry that
  // neither option names is refused: exit 1, the entries named on stderr, and
  // neither file written. A run that retired the others and left the changed
  // one would leave a later run unable to tell a hook it retired from one the
  // workspace switched off — and that run would disable them.
  {
    const fx = staged((settings) => {
      settings.hooks.PreToolUse[0].hooks[1].timeout = 15000; // repo-write-detection
      settings.hooks.SessionStart[0].hooks[1].timeout = 60000; // session-start
    });
    const before = [bytesOf(fx.root, '.claude/settings.json'), bytesOf(fx.root, 'workspace.json')];
    for (const [args, named, silent] of [
      [[], ['PreToolUse/repo-write-detection', 'SessionStart/session-start'], []],
      [['--plugin-hooks', 'SessionStart/session-start'], ['PreToolUse/repo-write-detection'], ['SessionStart/session-start']],
      [['--keep-hooks', 'session-start'], ['PreToolUse/repo-write-detection'], ['SessionStart/session-start']],
    ]) {
      const r = runCli(['--apply-hook-migration', '--root', fx.root, ...args]);
      assertEq(r.status, 1, `unansweredChangedRefuses: exit 1 for ${JSON.stringify(args)} (stderr: ${r.stderr.trim().slice(0, 200)})`);
      assertEq(r.stdout, '', 'unansweredChangedRefuses: nothing is printed to stdout');
      assertTrue(r.stderr.includes('classify-update:') && named.every((pair) => r.stderr.includes(pair)),
        `unansweredChangedRefuses: the refusal names each unanswered entry, ${named.join(', ')} (${r.stderr.trim().slice(0, 200)})`);
      assertTrue(silent.every((pair) => !r.stderr.includes(pair)), 'unansweredChangedRefuses: an entry that was answered is not named');
      assertTrue(!r.stderr.includes('SessionStart/workspace-update-check'), 'unansweredChangedRefuses: nor is a registration on the retire list');
      assertEq([bytesOf(fx.root, '.claude/settings.json'), bytesOf(fx.root, 'workspace.json')], before,
        'unansweredChangedRefuses: settings.json and workspace.json are byte-identical — nothing was retired, disabled or rewritten');
    }
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- answeredAfterRefusalDisablesNothingWrongly ----
  // The nine-hook workspace, refused once for want of an answer and then run
  // with every entry answered. Nothing the refused run would have retired is
  // disabled afterwards: disabledHooks holds the kept hook alone, or is not
  // written at all when the plugin's registration is taken.
  {
    // The plugin's registration is taken: all ten go, and no hook is disabled.
    const taken = nineHooked();
    assertEq(runCli(['--apply-hook-migration', '--root', taken.root]).status, 1, 'answeredAfterRefusalDisablesNothingWrongly: the run with no answer is refused');
    const r = runCli(['--apply-hook-migration', '--root', taken.root, '--plugin-hooks', 'SessionEnd/session-end']);
    assertEq([r.status, r.json.retired.length, r.json.kept, r.json.disabled], [0, 10, [], []],
      'answeredAfterRefusalDisablesNothingWrongly: the answered run retires all ten registrations, the changed one among them, and disables nothing');
    assertEq([readJson(taken.root, 'workspace.json').workspace.disabledHooks, readJson(taken.root, '.claude/settings.json').hooks], [[], undefined],
      'answeredAfterRefusalDisablesNothingWrongly: disabledHooks is written empty — the eight hooks a refused run would have retired are not disabled — and no registration is left');

    // The workspace's own registration is kept: it is the only hook disabled.
    const { root } = nineHooked();
    const refused = runCli(['--apply-hook-migration', '--root', root]);
    assertEq(refused.status, 1, 'answeredAfterRefusalDisablesNothingWrongly: the run with no answer is refused here too');
    const kept = runCli(['--apply-hook-migration', '--root', root, '--keep-hooks', 'session-end']);
    assertEq([kept.status, kept.json.retired.length, kept.json.kept.map((entry) => entry.hook), kept.json.disabled],
      [0, 9, ['session-end'], ['session-end']],
      'answeredAfterRefusalDisablesNothingWrongly: the answered run retires nine, keeps session-end, and disables that hook alone');
    assertEq(readJson(root, 'workspace.json').workspace.disabledHooks, ['session-end'],
      'answeredAfterRefusalDisablesNothingWrongly: disabledHooks contains only the kept hook');
    for (const fx of [taken, { root }]) rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- rerunAfterChangedDoesNotDisable ----
  // The first run resolves the changed registration in the same run it
  // retires the rest, by whichever answer the operator gives. The second run
  // then finds nothing to retire and nothing changed, and must not take the
  // hooks the first run retired for ones the workspace switched off.
  {
    // The plugin's registration is taken: session-end is retired with the rest.
    {
      const { root } = nineHooked();
      const first = runCli(['--apply-hook-migration', '--root', root, '--plugin-hooks', 'SessionEnd/session-end']);
      assertEq([first.status, first.json.retired.length, first.json.kept, first.json.disabled], [0, 10, [], []],
        'rerunAfterChangedDoesNotDisable: the first run retires all ten registrations, the changed one among them, and disables nothing');
      assertEq(readJson(root, 'workspace.json').workspace.disabledHooks, [], 'the list is written empty: nothing is disabled');
      assertEq(readJson(root, '.claude/settings.json').hooks, undefined, 'no registration is left in settings.json');
      const workspaceJsonAfterFirst = bytesOf(root, 'workspace.json');
      const settingsAfterFirst = bytesOf(root, '.claude/settings.json');
      const second = runCli(['--apply-hook-migration', '--root', root]);
      assertEq([second.status, second.json.retired, second.json.disabled], [0, [], []],
        'rerunAfterChangedDoesNotDisable: the second run returns disabled: [] — the hooks the first run retired are not switched off');
      assertEq(bytesOf(root, 'workspace.json'), workspaceJsonAfterFirst, 'and workspace.json is unchanged — the list stays empty');

      // The same command again has nothing left to answer: it is refused, and
      // writes nothing. A rerun of the update is what resumes an interrupted
      // one, by classifying again.
      const repeated = runCli(['--apply-hook-migration', '--root', root, '--plugin-hooks', 'SessionEnd/session-end']);
      assertEq([repeated.status, bytesOf(root, 'workspace.json'), bytesOf(root, '.claude/settings.json')],
        [1, workspaceJsonAfterFirst, settingsAfterFirst], 'rerunAfterChangedDoesNotDisable: the same command again is refused with exit 1 and writes nothing');
      assertTrue(repeated.stderr.includes('names no changed registration in this pass'), 'rerunAfterChangedDoesNotDisable: the refusal says why');
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }

    // The workspace's own registration is kept: it is rewritten to the
    // plugin's copy of the script, and the plugin's is disabled. Afterwards
    // the rewritten registration is the workspace's own, not a shipped one,
    // so a second run has nothing to retire and nothing changed.
    {
      const { root } = nineHooked();
      const first = runCli(['--apply-hook-migration', '--root', root, '--keep-hooks', 'session-end']);
      assertEq([first.status, first.json.retired.length, first.json.kept.map((entry) => entry.hook), first.json.disabled],
        [0, 9, ['session-end'], ['session-end']],
        'rerunAfterChangedDoesNotDisable: keeping the changed registration retires the other nine, rewrites it, and disables the plugin\'s copy of its hook');
      const workspaceJsonAfterFirst = readFileSync(join(root, 'workspace.json'), 'utf8');
      const second = runCli(['--apply-hook-migration', '--root', root]);
      assertEq([second.status, second.json.retired, second.json.kept, second.json.disabled], [0, [], [], ['session-end']],
        'rerunAfterChangedDoesNotDisable: the second run retires nothing, rewrites nothing, and leaves the list as it was');
      assertEq(readFileSync(join(root, 'workspace.json'), 'utf8'), workspaceJsonAfterFirst, 'and workspace.json is unchanged');
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  // ---- crashBetweenWritesIsSafeToRerun ----
  // The disable list is written before the retirements. A crash between the
  // two writes leaves the hooks listed and the registrations still in place:
  // a second run must retire them and add nothing twice.
  {
    const { root } = setup029();
    editSettings(root, (settings) => {
      settings.hooks.PreToolUse[0].hooks = settings.hooks.PreToolUse[0].hooks.filter((hook) => !hook.command.includes('bash-output-advisory'));
    });
    const settingsBefore = readFileSync(join(root, '.claude/settings.json'), 'utf8');
    const first = runCli(['--apply-hook-migration', '--root', root]);
    assertEq([first.status, first.json.retired.length, first.json.disabled], [0, 4, ['bash-output-advisory']],
      'crashBetweenWritesIsSafeToRerun: the first run retires four registrations and lists one hook');
    const workspaceJsonAfterFirst = readFileSync(join(root, 'workspace.json'), 'utf8');

    // The crash: the retirements never reached settings.json.
    writeFileSync(join(root, '.claude/settings.json'), settingsBefore);
    const second = runCli(['--apply-hook-migration', '--root', root]);
    assertEq([second.status, second.json.retired.length, second.json.disabled], [0, 4, ['bash-output-advisory']],
      'crashBetweenWritesIsSafeToRerun: the second run retires what the first did not reach, and reports the list as it was');
    assertEq(readFileSync(join(root, 'workspace.json'), 'utf8'), workspaceJsonAfterFirst,
      'crashBetweenWritesIsSafeToRerun: workspace.json is unchanged — the hook is listed once');
    assertEq(readJson(root, '.claude/settings.json').hooks, undefined,
      'crashBetweenWritesIsSafeToRerun: and no registration is left in settings.json');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- ownScriptKeyNotRewritten ----
  // A script of the workspace's own under .claude/scripts/ was never shipped:
  // it does not move, and the reason recorded for it stays with it.
  {
    const { root } = setup029();
    put(root, legacy('scripts/mine.mjs'), '// ours\n');
    putJson(root, '.claude/template-modifications.json', { modifications: { 'scripts/mine.mjs': 'our helper, never shipped' } });
    const r = runCli(['--apply-moves', '--root', root]);
    assertEq(r.json.registry, { rewritten: [], localFilesHits: [] }, 'ownScriptKeyNotRewritten: nothing is rewritten for it');
    assertEq(readJson(root, '.claude/template-modifications.json'), { modifications: { 'scripts/mine.mjs': 'our helper, never shipped' } },
      'ownScriptKeyNotRewritten: the key stays at the path where the file is');
    assertEq(readFileSync(join(root, legacy('scripts/mine.mjs')), 'utf8'), '// ours\n', 'ownScriptKeyNotRewritten: and the file is where it was');
    const after = classifyUpdate({ root });
    assertEq(after.removed, [
      { file: legacy('scripts/mine.mjs'), userOwned: true, reason: 'our helper, never shipped' },
      { file: legacy('skills/my-skill/SKILL.md'), userOwned: true },
    ], 'ownScriptKeyNotRewritten: the reason is still read for it, and it is still reported as the workspace\'s own');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- droppedScriptKeepsReason ----
  // A script the template shipped in 0.29 and dropped in 0.30 stays where it
  // is — it is offered as a removal — and so does the reason recorded for it.
  {
    const { root } = setup029();
    put(root, legacy('scripts/gone.mjs'), '// gone v1\n');
    const baseline = readJson(root, '.claude/.template-baseline.json');
    baseline.files[legacy('scripts/gone.mjs')] = sha('// gone v1\n');
    putJson(root, '.claude/.template-baseline.json', baseline);
    putJson(root, '.claude/template-modifications.json', { modifications: { 'scripts/gone.mjs': 'we still use it' } });

    const before = classifyUpdate({ root });
    assertTrue(!before.moved.some((entry) => entry.from === legacy('scripts/gone.mjs')),
      'droppedScriptKeepsReason: the payload no longer ships it, so it is no moved entry');
    assertEq(before.removed.find((entry) => pathOf(entry) === legacy('scripts/gone.mjs')),
      { file: legacy('scripts/gone.mjs'), reason: 'we still use it' },
      'droppedScriptKeepsReason: it is a removal, offered with its reason');

    const r = runCli(['--apply-moves', '--root', root]);
    assertEq(r.json.registry.rewritten, [], 'droppedScriptKeepsReason: its key is not rewritten');
    assertEq(readJson(root, '.claude/template-modifications.json'), { modifications: { 'scripts/gone.mjs': 'we still use it' } },
      'droppedScriptKeepsReason: the registry still names the file where it is');
    assertTrue(existsSync(join(root, legacy('scripts/gone.mjs'))),
      'droppedScriptKeepsReason: and the file stays — applying the move removes nothing but the old copies of moved files');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- noBaselineNoRewrite ----
  // With no baseline nothing can be proved to have moved, so nothing is: no
  // file, and no key.
  {
    const { root } = setup029();
    rmSync(join(root, '.claude/.template-baseline.json'));
    putJson(root, '.claude/template-modifications.json', { modifications: { 'scripts/chat-record.mjs': 'our title format' } });
    assertEq(classifyUpdate({ root }).moved, [], 'noBaselineNoRewrite: with no baseline there are no moved entries');
    const r = runCli(['--apply-moves', '--root', root]);
    assertEq([r.status, r.json.moved, r.json.registry], [0, [], { rewritten: [], localFilesHits: [] }],
      'noBaselineNoRewrite: nothing moves, and no key is rewritten while nothing moved');
    assertEq(readJson(root, '.claude/template-modifications.json'), { modifications: { 'scripts/chat-record.mjs': 'our title format' } },
      'noBaselineNoRewrite: the registry is as it was');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- the engine carries out the hook answers ----
  // A changed registration gets one of two answers, and the mode applies
  // both: `--plugin-hooks 'Event/hook,…'` retires the registration as if it
  // had shipped unchanged, and `--keep-hooks 'hook,…'` keeps every
  // registration of that hook — with the path of its script alone moved to
  // the plugin's copy — and disables the plugin's own. Every changed entry
  // needs one of the two before the command runs (unansweredChangedRefuses).
  // The exec form, as the plugin registers its own hooks.
  const execHook = (name, extra = {}) => ({ type: 'command', command: 'node', args: [`.claude/skills/ulysses/hooks/${name}.mjs`], ...extra });

  // ---- pluginAnswerRetiresChanged ----
  // The whole PreToolUse group changed, and session-start with it. Every
  // changed registration answered "plugin" goes with the retire list, each
  // found by the event it sits on; nothing is kept and nothing is disabled.
  {
    const fx = staged((settings) => {
      settings.hooks.PreToolUse[0].matcher = 'Write|Edit'; // the whole group changed
      settings.hooks.SessionStart[0].hooks[1].timeout = 60000; // session-start changed
    });
    assertEq(changedPairs(fx.root), [
      'SessionStart/session-start', 'PreToolUse/workspace-update-check', 'PreToolUse/repo-write-detection', 'PreToolUse/bash-output-advisory',
    ], 'pluginAnswerRetiresChanged: the fixture holds four changed registrations');
    const r = runCli([
      '--apply-hook-migration', '--root', fx.root,
      '--plugin-hooks', 'PreToolUse/repo-write-detection, SessionStart/session-start, PreToolUse/workspace-update-check, PreToolUse/bash-output-advisory',
    ]);
    assertEq(r.status, 0, `pluginAnswerRetiresChanged: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(r.json.retired.map((entry) => [entry.event, entry.index, entry.hook]), [
      ['SessionStart', 0, 'workspace-update-check'],
      ['SessionStart', 1, 'session-start'],
      ['PreToolUse', 0, 'workspace-update-check'],
      ['PreToolUse', 1, 'repo-write-detection'],
      ['PreToolUse', 2, 'bash-output-advisory'],
    ], 'pluginAnswerRetiresChanged: the named changed registrations are retired, with the retire list, each on its own event');
    assertEq(r.json.kept, [], 'pluginAnswerRetiresChanged: nothing is kept');
    assertEq(r.json.disabled, [], 'pluginAnswerRetiresChanged: nothing is disabled');
    assertEq(readJson(fx.root, '.claude/settings.json'), { permissions: { allow: ['Bash(git:*)'], deny: [] } },
      'pluginAnswerRetiresChanged: they are out of settings.json — both events are left with nothing and go, the hooks key with them — and the rest is as it was');
    assertEq(readJson(fx.root, 'workspace.json').workspace.disabledHooks, [],
      'pluginAnswerRetiresChanged: nothing is disabled — the list is written empty');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- keepAnswerRewritesAndDisables ----
  // The changed registration stays as the workspace's own: the 0.29 command
  // with the path of its script alone moved, the timeout and the status
  // message the operator gave it still in it. The hook removed before the
  // update and the hook kept are both disabled, the plugin's copies.
  {
    const fx = staged((settings) => {
      settings.hooks.PreToolUse[0].hooks = settings.hooks.PreToolUse[0].hooks.filter((hook) => !hook.command.includes('bash-output-advisory'));
      Object.assign(settings.hooks.SessionStart[0].hooks[1], { timeout: 60000, statusMessage: 'Syncing workspace...' });
    });
    const keptEntry = readJson(fx.root, '.claude/settings.json').hooks.SessionStart[0].hooks[1];
    const r = runCli(['--apply-hook-migration', '--root', fx.root, '--keep-hooks', 'session-start']);
    assertEq(r.status, 0, `keepAnswerRewritesAndDisables: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(r.json.retired.map((entry) => [entry.event, entry.hook]), [
      ['SessionStart', 'workspace-update-check'],
      ['PreToolUse', 'workspace-update-check'],
      ['PreToolUse', 'repo-write-detection'],
    ], 'keepAnswerRewritesAndDisables: the other registrations are retired as usual');
    assertEq(r.json.kept, [{ event: 'SessionStart', index: 0, hook: 'session-start' }],
      'keepAnswerRewritesAndDisables: the kept registration is reported where it now sits');
    assertEq(readJson(fx.root, '.claude/settings.json').hooks, {
      SessionStart: [{ hooks: [{ ...keptEntry, command: followed(keptEntry.command) }] }],
    }, 'keepAnswerRewritesAndDisables: it stays in the form it was written in — the cygpath fork and all, the path alone moved to the plugin\'s copy — with its timeout and status message');
    assertEq(readJson(fx.root, 'workspace.json').workspace.disabledHooks, ['bash-output-advisory', 'session-start'],
      'keepAnswerRewritesAndDisables: the hook removed before the update and the hook kept are both disabled, the plugin\'s copy');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- keepPreservesTrailingArgs ----
  // Arguments after the script are the operator's too. Only the path changes;
  // no args key is added to a registration that had none.
  {
    const command = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/session-start.mjs" --verbose';
    const fx = staged((settings) => { settings.hooks.SessionStart[0].hooks[1].command = command; });
    const r = runCli(['--apply-hook-migration', '--root', fx.root, '--keep-hooks', 'session-start']);
    assertEq([r.status, r.json.kept.map((entry) => entry.hook)], [0, ['session-start']], `keepPreservesTrailingArgs: exits 0 and keeps the registration (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(readJson(fx.root, '.claude/settings.json').hooks, {
      SessionStart: [{ hooks: [{ ...oldHook('session-start', { timeout: 30000 }), command: command.replace('/.claude/hooks/', '/.claude/skills/ulysses/hooks/') }] }],
    }, 'keepPreservesTrailingArgs: only the path changes — the argument after the script stays, and the registration gains no args');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- keepPreservesProjectDirPrefix ----
  // A relative path breaks when the session's working directory changes, so
  // an operator names the project directory before the script. Whatever
  // comes before the path stays: a variable, quoted or not, and a backslash
  // spelling on Windows, whose separators are kept as they were written.
  {
    const commands = {
      'session-start': 'node $CLAUDE_PROJECT_DIR/.claude/hooks/session-start.mjs',
      'repo-write-detection': 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/repo-write-detection.mjs --flag',
      'bash-output-advisory': 'node "%CLAUDE_PROJECT%\\.claude\\hooks\\bash-output-advisory.mjs"',
      'workspace-update-check': 'node $CLAUDE_PROJECT_DIR\\.claude\\hooks/workspace-update-check.mjs',
    };
    const fx = staged((settings) => {
      const [sessionStart] = settings.hooks.SessionStart[0].hooks.slice(1);
      const [repoWrite, advisory] = settings.hooks.PreToolUse[0].hooks.slice(1);
      for (const group of [settings.hooks.SessionStart[0], settings.hooks.PreToolUse[0]]) group.hooks[0].command = commands['workspace-update-check'];
      sessionStart.command = commands['session-start'];
      repoWrite.command = commands['repo-write-detection'];
      advisory.command = commands['bash-output-advisory'];
    });
    assertEq(changedPairs(fx.root).length, 5, 'keepPreservesProjectDirPrefix: every registration is changed');
    const names = Object.keys(commands);
    const r = runCli(['--apply-hook-migration', '--root', fx.root, '--keep-hooks', names.join(', ')]);
    assertEq([r.status, r.json.kept.length, r.json.retired], [0, 5, []], `keepPreservesProjectDirPrefix: all five are kept (stderr: ${r.stderr.trim().slice(0, 200)})`);
    // The path segment alone: the separator before `hooks` and the one after
    // it stay as written.
    const expected = (name, extra) => ({ ...oldHook(name, extra), command: commands[name].replace(/\.claude([\\/])hooks([\\/])/, '.claude$1skills$1ulysses$1hooks$2') });
    assertEq(readJson(fx.root, '.claude/settings.json').hooks, {
      SessionStart: [{ hooks: [expected('workspace-update-check'), expected('session-start', { timeout: 30000 })] }],
      PreToolUse: [{ hooks: [expected('workspace-update-check'), expected('repo-write-detection'), expected('bash-output-advisory')] }],
    }, 'keepPreservesProjectDirPrefix: each command keeps what came before the path, and its separators');
    assertEq([r.json.disabled, readJson(fx.root, 'workspace.json').workspace.disabledHooks], [names, names],
      'keepPreservesProjectDirPrefix: the four hooks are the ones disabled, each once');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- keepRewritesExecFormArgs ----
  // A registration written in the exec form names its script in an argument.
  // It is read as the shipped hook it runs, and kept in that form: the one
  // argument that names the script is rewritten, the others are not touched.
  {
    const fx = staged((settings) => {
      settings.hooks.SessionStart[0].hooks[1] = {
        type: 'command', command: 'node', args: ['$CLAUDE_PROJECT_DIR/.claude/hooks/session-start.mjs', '--verbose'], timeout: 30,
      };
    });
    assertEq(changedPairs(fx.root), ['SessionStart/session-start'], 'keepRewritesExecFormArgs: an exec-form registration of a shipped hook is a changed one, not the workspace\'s own');
    const r = runCli(['--apply-hook-migration', '--root', fx.root, '--keep-hooks', 'session-start']);
    assertEq([r.status, r.json.kept.map((entry) => entry.hook)], [0, ['session-start']], `keepRewritesExecFormArgs: exits 0 and keeps the registration (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(readJson(fx.root, '.claude/settings.json').hooks, {
      SessionStart: [{ hooks: [{
        type: 'command', command: 'node', args: ['$CLAUDE_PROJECT_DIR/.claude/skills/ulysses/hooks/session-start.mjs', '--verbose'], timeout: 30,
      }] }],
    }, 'keepRewritesExecFormArgs: the argument naming the script is the only thing changed');
    // With no base to compare with, such a registration is retired like any
    // other that names a shipped hook — never left on a script the move takes.
    const noBase = setup029();
    editSettings(noBase.root, (settings) => {
      settings.hooks.PreToolUse[0].hooks[2] = { type: 'command', command: 'node', args: ['.claude/hooks/bash-output-advisory.mjs'] };
    });
    assertEq(asRegistrations(classifyUpdate({ root: noBase.root }).hookMigration.retire), SHIPPED_REGISTRATIONS,
      'keepRewritesExecFormArgs: with no base an exec-form registration of a shipped hook is retired with the rest');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(noBase.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- keepRewritesEveryOccurrence ----
  // A command may name its script more than once, and so may an argument:
  // every occurrence is followed, so that none is left on the script the
  // move takes.
  {
    const fx = staged((settings) => {
      settings.hooks.SessionStart[0].hooks[1].command = 'node .claude/hooks/session-start.mjs --log .claude/hooks/session-start.mjs';
      settings.hooks.PreToolUse[0].hooks[1] = {
        type: 'command', command: 'node', args: ['.claude/hooks/repo-write-detection.mjs', '--hook', '.claude/hooks/repo-write-detection.mjs'],
      };
    });
    assertEq(changedPairs(fx.root), ['SessionStart/session-start', 'PreToolUse/repo-write-detection'], 'keepRewritesEveryOccurrence: both registrations are changed');
    const r = runCli(['--apply-hook-migration', '--root', fx.root, '--keep-hooks', 'session-start, repo-write-detection']);
    assertEq([r.status, r.json.kept.length], [0, 2], `keepRewritesEveryOccurrence: both are kept (stderr: ${r.stderr.trim().slice(0, 200)})`);
    const { SessionStart, PreToolUse } = readJson(fx.root, '.claude/settings.json').hooks;
    assertEq([SessionStart[0].hooks[0].command, PreToolUse[0].hooks[0].args], [
      'node .claude/skills/ulysses/hooks/session-start.mjs --log .claude/skills/ulysses/hooks/session-start.mjs',
      ['.claude/skills/ulysses/hooks/repo-write-detection.mjs', '--hook', '.claude/skills/ulysses/hooks/repo-write-detection.mjs'],
    ], 'keepRewritesEveryOccurrence: every path in the command, and in each argument, is followed');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- keepOnAlreadyMovedIsNoop ----
  // Once kept, the registration names the plugin's copy and is the
  // workspace's own. Saying "keep" again finds nothing to rewrite and
  // changes nothing in either file.
  {
    const fx = staged((settings) => { settings.hooks.SessionStart[0].hooks[1].timeout = 60000; });
    const first = runCli(['--apply-hook-migration', '--root', fx.root, '--keep-hooks', 'session-start']);
    assertEq([first.status, first.json.kept.length], [0, 1], 'keepOnAlreadyMovedIsNoop: the first run keeps and rewrites the registration');
    const after = [bytesOf(fx.root, '.claude/settings.json'), bytesOf(fx.root, 'workspace.json')];
    const again = runCli(['--apply-hook-migration', '--root', fx.root, '--keep-hooks', 'session-start']);
    assertEq([again.status, again.json], [0, { retired: [], kept: [], disabled: ['session-start'] }],
      `keepOnAlreadyMovedIsNoop: the second run with the same answer has nothing to rewrite (stderr: ${again.stderr.trim().slice(0, 200)})`);
    assertEq([bytesOf(fx.root, '.claude/settings.json'), bytesOf(fx.root, 'workspace.json')], after,
      'keepOnAlreadyMovedIsNoop: and both files are byte-identical');
    const bare = runCli(['--apply-hook-migration', '--root', fx.root]);
    assertEq([bare.status, bare.json.retired, bare.json.kept], [0, [], []], 'keepOnAlreadyMovedIsNoop: a run with no answer has nothing left to ask about');
    assertEq([bytesOf(fx.root, '.claude/settings.json'), bytesOf(fx.root, 'workspace.json')], after,
      'keepOnAlreadyMovedIsNoop: and still writes nothing');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- keepWinsOverPluginSameHook ----
  // One hook changed on two events, and both answers name it. Keeping works
  // by hook name and wins wherever the two meet: both registrations stay,
  // each with its own timeout, and the plugin's copy of the hook is disabled.
  {
    const fx = staged((settings) => {
      settings.hooks.SessionStart[0].hooks[0].timeout = 15000;
      settings.hooks.PreToolUse[0].hooks[0].timeout = 30000;
    });
    assertEq(changedPairs(fx.root), ['SessionStart/workspace-update-check', 'PreToolUse/workspace-update-check'],
      'keepWinsOverPluginSameHook: the hook is changed on both events');
    const r = runCli([
      '--apply-hook-migration', '--root', fx.root,
      '--plugin-hooks', 'SessionStart/workspace-update-check, PreToolUse/workspace-update-check', '--keep-hooks', 'workspace-update-check',
    ]);
    assertEq(r.status, 0, `keepWinsOverPluginSameHook: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(r.json.kept.map((entry) => [entry.event, entry.index, entry.hook]), [
      ['SessionStart', 0, 'workspace-update-check'],
      ['PreToolUse', 0, 'workspace-update-check'],
    ], 'keepWinsOverPluginSameHook: both registrations are kept');
    assertEq(r.json.retired.map((entry) => [entry.event, entry.hook]), [
      ['SessionStart', 'session-start'],
      ['PreToolUse', 'repo-write-detection'],
      ['PreToolUse', 'bash-output-advisory'],
    ], 'keepWinsOverPluginSameHook: and every other one is retired');
    assertEq(readJson(fx.root, '.claude/settings.json').hooks, {
      SessionStart: [{ hooks: [keptHook('workspace-update-check', { timeout: 15000 })] }],
      PreToolUse: [{ hooks: [keptHook('workspace-update-check', { timeout: 30000 })] }],
    }, 'keepWinsOverPluginSameHook: each kept command keeps its own timeout, and only the kept hook is left');
    assertEq(r.json.disabled, ['workspace-update-check'], 'keepWinsOverPluginSameHook: the plugin\'s copy of the hook is the one disabled');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- hookMigrationPreservesCrlf ----
  // A Windows checkout holds both files in CRLF. A run that rewrites them
  // keeps them that way: only the content changes. An LF file stays LF.
  {
    const fx = staged((settings) => {
      settings.hooks.PreToolUse[0].hooks = settings.hooks.PreToolUse[0].hooks.filter((hook) => !hook.command.includes('bash-output-advisory'));
      settings.hooks.SessionStart[0].hooks[1].timeout = 60000;
    });
    put(fx.root, '.claude/settings.json', crlf(bytesOf(fx.root, '.claude/settings.json')));
    put(fx.root, 'workspace.json', crlf(bytesOf(fx.root, 'workspace.json')));
    assertTrue(isCrlf(bytesOf(fx.root, '.claude/settings.json')) && isCrlf(bytesOf(fx.root, 'workspace.json')),
      'hookMigrationPreservesCrlf: the fixture holds both files in CRLF');
    const r = runCli(['--apply-hook-migration', '--root', fx.root, '--keep-hooks', 'session-start']);
    assertEq(r.status, 0, `hookMigrationPreservesCrlf: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(bytesOf(fx.root, 'workspace.json'), crlf(`${JSON.stringify({
      workspace: { name: 'fixture', initialized: true, templateVersion: '0.29.0', disabledHooks: ['bash-output-advisory', 'session-start'] },
      repos: {},
    }, null, 2)}\n`), 'hookMigrationPreservesCrlf: workspace.json takes its new key and is still CRLF');
    assertEq(bytesOf(fx.root, '.claude/settings.json'), crlf(`${JSON.stringify(settings029({
      SessionStart: [{ hooks: [{ ...oldHook('session-start', { timeout: 30000 }), timeout: 60000, command: followed(OLD_HOOK('session-start')) }] }],
    }), null, 2)}\n`), 'hookMigrationPreservesCrlf: settings.json loses its retired registrations and is still CRLF');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

    // An LF checkout stays LF.
    const lf = staged((settings) => { settings.hooks.SessionStart[0].hooks[1].timeout = 60000; });
    runCli(['--apply-hook-migration', '--root', lf.root, '--keep-hooks', 'session-start']);
    assertEq([bytesOf(lf.root, '.claude/settings.json').includes('\r'), bytesOf(lf.root, 'workspace.json').includes('\r')], [false, false],
      'hookMigrationPreservesCrlf: an LF checkout stays LF');
    rmSync(lf.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- keepAnswerCoversBothEvents ----
  // workspace-update-check is registered on two events; only its PreToolUse
  // registration was changed. Keeping the hook keeps both: the one on the
  // retire list too, since disabling works by hook name.
  {
    const fx = setup029();
    stageBase(fx);
    editSettings(fx.root, (settings) => { settings.hooks.PreToolUse[0].hooks[0].timeout = 15000; });
    const before = readJson(fx.root, '.claude/settings.json').hooks;
    const r = runCli(['--apply-hook-migration', '--root', fx.root, '--keep-hooks', 'workspace-update-check']);
    assertEq(r.status, 0, `keepAnswerCoversBothEvents: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(r.json.kept.map((entry) => [entry.event, entry.index, entry.hook]), [
      ['SessionStart', 0, 'workspace-update-check'],
      ['PreToolUse', 0, 'workspace-update-check'],
    ], 'keepAnswerCoversBothEvents: both registrations of the hook are kept');
    assertEq(r.json.retired.map((entry) => [entry.event, entry.hook]), [
      ['SessionStart', 'session-start'],
      ['PreToolUse', 'repo-write-detection'],
      ['PreToolUse', 'bash-output-advisory'],
    ], 'keepAnswerCoversBothEvents: and every other one is retired');
    const kept = (entry) => ({ ...entry, command: followed(entry.command) });
    assertEq(readJson(fx.root, '.claude/settings.json').hooks, {
      SessionStart: [{ hooks: [kept(before.SessionStart[0].hooks[0])] }],
      PreToolUse: [{ hooks: [kept(before.PreToolUse[0].hooks[0])] }],
    }, 'keepAnswerCoversBothEvents: both are rewritten, each keeping its own command and timeout');
    assertEq(readJson(fx.root, 'workspace.json').workspace.disabledHooks, ['workspace-update-check'],
      'keepAnswerCoversBothEvents: the hook is listed once');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- the answers are checked before anything is written ----
  // A name the pass knows nothing about is a mistake in the command — a
  // typo, or a registration that was never changed — and would quietly come
  // to nothing. It is refused: exit 1, the name in the message, and neither
  // file written.
  {
    const fx = staged((settings) => { settings.hooks.PreToolUse[0].hooks[1].timeout = 15000; });
    const before = [bytesOf(fx.root, '.claude/settings.json'), bytesOf(fx.root, 'workspace.json')];
    assertEq(changedPairs(fx.root), ['PreToolUse/repo-write-detection'], 'the fixture has one changed registration');

    // ---- keepUnknownHookRefuses ----
    // --keep-hooks takes the names of shipped hooks: one the template never
    // shipped is already the workspace's own, and one this workspace's
    // version did not ship cannot be registered here.
    for (const [names, unknown, why] of [
      ['repo-write-detection, my-guard', 'my-guard', 'a hook of the workspace\'s own'],
      ['session-end', 'session-end', 'a hook a later template ships and this one did not'],
    ]) {
      const r = runCli(['--apply-hook-migration', '--root', fx.root, '--keep-hooks', names]);
      assertEq(r.status, 1, `keepUnknownHookRefuses: exit 1 for ${why} (stderr: ${r.stderr.trim().slice(0, 200)})`);
      assertTrue(r.stderr.includes('--keep-hooks') && r.stderr.includes(unknown), `keepUnknownHookRefuses: the refusal names the option and ${why}`);
      assertEq([bytesOf(fx.root, '.claude/settings.json'), bytesOf(fx.root, 'workspace.json')], before,
        'keepUnknownHookRefuses: settings.json and workspace.json are byte-identical');
    }

    // ---- pluginUnknownPairRefuses ----
    // --plugin-hooks takes pairs from this pass's changed list: a
    // registration on the retire list retires on its own, and needs no
    // answer, so naming it says the operator is answering something else.
    for (const [pairs, unknown, why] of [
      ['SessionStart/session-start', 'SessionStart/session-start', 'a registration that shipped as it is'],
      ['PreToolUse/my-guard', 'PreToolUse/my-guard', 'a hook the template never shipped'],
      ['SessionEnd/session-start', 'SessionEnd/session-start', 'an event nothing is registered on'],
      ['PreToolUse/repo-write-detection, PreToolUse/bash-output-advisory', 'PreToolUse/bash-output-advisory', 'one good pair and one other'],
    ]) {
      const r = runCli(['--apply-hook-migration', '--root', fx.root, '--plugin-hooks', pairs]);
      assertEq(r.status, 1, `pluginUnknownPairRefuses: exit 1 for ${why} (stderr: ${r.stderr.trim().slice(0, 200)})`);
      assertTrue(r.stderr.includes('--plugin-hooks') && r.stderr.includes(unknown), `pluginUnknownPairRefuses: the refusal names the option and ${why}`);
      assertEq([bytesOf(fx.root, '.claude/settings.json'), bytesOf(fx.root, 'workspace.json')], before,
        'pluginUnknownPairRefuses: settings.json and workspace.json are byte-identical');
    }
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- the options are modes' own, and are checked before anything is written ----
  {
    const fx = setup029();
    const settingsBefore = readFileSync(join(fx.root, '.claude/settings.json'), 'utf8');
    const refused = (args, what) => {
      const r = runCli(args);
      assertEq(r.status, 1, `${what}: exit 1`);
      assertTrue(r.stderr.includes('classify-update:'), `${what}: the refusal names the problem (${r.stderr.trim().slice(0, 160)})`);
    };
    refused(['--root', fx.root, '--plugin-hooks', 'SessionStart/session-start'], '--plugin-hooks without --apply-hook-migration');
    refused(['--root', fx.root, '--keep-hooks', 'session-start'], '--keep-hooks without --apply-hook-migration');
    refused(['--root', fx.root, '--shadow', 'aside'], '--shadow without --apply-moves');
    refused(['--root', fx.root, '--apply-hook-migration', '--plugin-hooks', 'session-start'], 'a --plugin-hooks item without its event');
    refused(['--root', fx.root, '--apply-hook-migration', '--plugin-hooks', 'PreToolUse/../session-start'], 'a --plugin-hooks item that is no hook name');
    refused(['--root', fx.root, '--apply-hook-migration', '--keep-hooks', 'hooks/session-start'], 'a --keep-hooks item that is no hook name');
    refused(['--root', fx.root, '--apply-moves', '--shadow', '../aside'], 'a --shadow item that is no skill name');
    refused(['--root', fx.root, '--apply-moves', '--shadow', 'never-moving'], '--shadow naming a skill that is not moving');
    assertEq(readFileSync(join(fx.root, '.claude/settings.json'), 'utf8'), settingsBefore, 'and a refusal writes nothing');
    assertTrue(existsSync(join(fx.root, legacy('skills/aside/SKILL.md'))) && !existsSync(join(fx.root, plugin('skills/aside/SKILL.md'))),
      'and moves nothing');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- askAllOff ----
  // A workspace that registers none of the shipped hooks, before the move:
  // the plugin would run all nine again. The classifier says so, once, and
  // stops saying it once the legacy hook scripts are gone.
  {
    const { root } = setup029();
    editSettings(root, (settings) => {
      delete settings.hooks.PreToolUse;
      settings.hooks.SessionStart = [{ hooks: [{ type: 'command', command: 'echo "tool used"' }] }];
    });
    const before = classifyUpdate({ root });
    assertEq(before.hookMigration, { retire: [], disable: [], changed: [], keep: [{ event: 'SessionStart', index: 0 }], askAllOff: true },
      'askAllOffBeforeMove: nothing to retire, nothing changed, no shipped hook registered, and the legacy scripts still installed');
    const moved = runCli(['--apply-moves', '--root', root]);
    assertEq(moved.status, 0, 'the move runs');
    const after = classifyUpdate({ root });
    assertEq(after.hookMigration, { retire: [], disable: [], changed: [], keep: [{ event: 'SessionStart', index: 0 }], askAllOff: false },
      'askAllOffAfterMove: once the legacy hook scripts are gone, there is nothing the plugin would take over from');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- askAllOffStillTrueBeforeMigration ----
  // The question is for a workspace that registers none of the shipped hooks
  // while their scripts are installed and has not been through the hook
  // migration: nothing in workspace.json says it has. What says so is a list;
  // a value of another kind is none.
  {
    const { root } = setup029();
    editSettings(root, (settings) => {
      delete settings.hooks.PreToolUse;
      settings.hooks.SessionStart = [{ hooks: [{ type: 'command', command: 'echo "tool used"' }] }];
    });
    assertTrue(!('disabledHooks' in readJson(root, 'workspace.json').workspace), 'askAllOffStillTrueBeforeMigration: the fixture has no disabledHooks key');
    assertEq(classifyUpdate({ root }).hookMigration, { retire: [], disable: [], changed: [], keep: [{ event: 'SessionStart', index: 0 }], askAllOff: true },
      'askAllOffStillTrueBeforeMigration: legacy scripts installed, nothing registered, no list — the question is still asked');
    const config = readJson(root, 'workspace.json');
    putJson(root, 'workspace.json', { ...config, workspace: { ...config.workspace, disabledHooks: 'none' } });
    assertEq(classifyUpdate({ root }).hookMigration.askAllOff, true, 'askAllOffStillTrueBeforeMigration: a disabledHooks that is not an array is no mark');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- askAllOffFalseAfterMigrationBeforeMove ----
  // The hook migration runs before the move, and a rerun between the two finds
  // no shipped hook registered and the legacy scripts still in place — the
  // state the all-off question is read from. Answered "off" there, it would
  // switch off every hook the plugin registers. What tells a migration
  // already applied from a workspace that never registered the hooks is the
  // list the migration leaves in workspace.json.
  {
    const { root } = setup029();
    putJson(root, '.claude/settings.json', settings029({
      SessionStart: [{ hooks: [oldHook('session-start', { timeout: 30000 })] }],
      PreToolUse: [{ hooks: [oldHook('repo-write-detection')] }],
    }));
    const first = runCli(['--apply-hook-migration', '--root', root]);
    assertEq([first.status, first.json.retired.map((entry) => entry.hook)], [0, ['session-start', 'repo-write-detection']],
      `askAllOffFalseAfterMigrationBeforeMove: the first run retires both (stderr: ${first.stderr.trim().slice(0, 200)})`);
    assertTrue(existsSync(join(root, legacy('hooks/session-start.mjs'))), 'askAllOffFalseAfterMigrationBeforeMove: the legacy scripts are still in place — the move has not run');
    assertEq(classifyUpdate({ root }).hookMigration, { retire: [], disable: [], changed: [], keep: [], askAllOff: false },
      'askAllOffFalseAfterMigrationBeforeMove: a rerun after the hook migration and before the move does not ask the all-off question');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- askAllOffFalseAfterAllKept ----
  // The changed registration answered "keep": it is the workspace's own
  // afterwards, nothing is left to retire, and the scripts are still in
  // place before the move. The list the run wrote says the migration has run.
  {
    const { root } = nineHooked();
    const r = runCli(['--apply-hook-migration', '--root', root, '--keep-hooks', 'session-end']);
    assertEq([r.status, r.json.kept.map((entry) => entry.hook), r.json.disabled], [0, ['session-end'], ['session-end']],
      `askAllOffFalseAfterAllKept: the run keeps the changed registration (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(classifyUpdate({ root }).hookMigration, { retire: [], disable: [], changed: [], keep: [{ event: 'SessionEnd', index: 0 }], askAllOff: false },
      'askAllOffFalseAfterAllKept: a rerun does not ask the all-off question');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- migrationAlwaysWritesDisabledHooksArray ----
  // Every run of the hook migration writes workspace.disabledHooks, an empty
  // list when there is nothing to disable: a run that only retires, one with
  // nothing to do, and the all-off answer. No template before the plugin
  // wrote the key, so a list there always means the migration has run. A
  // value of another kind is refused, never replaced.
  {
    // Retire only: every shipped hook registered as shipped, so none is disabled.
    const { root } = setup029();
    put(root, 'workspace.json', crlf(bytesOf(root, 'workspace.json')));
    const r = runCli(['--apply-hook-migration', '--root', root]);
    assertEq([r.status, r.json.retired.length, r.json.disabled], [0, 5, []], `migrationAlwaysWritesDisabledHooksArray: the run retires five (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(readJson(root, 'workspace.json'), {
      workspace: { name: 'fixture', initialized: true, templateVersion: '0.29.0', disabledHooks: [] },
      repos: {},
    }, 'migrationAlwaysWritesDisabledHooksArray: a run that retires only leaves an empty list, and changes nothing else');
    assertTrue(isCrlf(bytesOf(root, 'workspace.json')), 'migrationAlwaysWritesDisabledHooksArray: and the file keeps its line endings');
    const after = bytesOf(root, 'workspace.json');
    assertEq([runCli(['--apply-hook-migration', '--root', root]).status, bytesOf(root, 'workspace.json')], [0, after],
      'migrationAlwaysWritesDisabledHooksArray: a rerun leaves the list as it is');

    // Nothing to do at all — no registration, no script: the list is written all the same.
    const idle = setup029();
    editSettings(idle.root, (settings) => { delete settings.hooks; });
    rmSync(join(idle.root, '.claude/hooks'), { recursive: true });
    const idleRun = runCli(['--apply-hook-migration', '--root', idle.root]);
    assertEq([idleRun.status, readJson(idle.root, 'workspace.json').workspace.disabledHooks], [0, []],
      `migrationAlwaysWritesDisabledHooksArray: a run with nothing to do writes an empty list (stderr: ${idleRun.stderr.trim().slice(0, 200)})`);

    // The all-off answer with no hook it can name.
    const off = setup029();
    rmSync(join(off.root, '.claude/.template-baseline.json'));
    put(off.payload, `${PLUGIN}/hooks/hooks.json`, '{ not json\n');
    editSettings(off.root, (settings) => { delete settings.hooks; });
    const offRun = runCli(['--apply-hook-migration', '--root', off.root, '--all-hooks-off']);
    assertEq([offRun.status, readJson(off.root, 'workspace.json').workspace.disabledHooks], [0, []],
      `migrationAlwaysWritesDisabledHooksArray: --all-hooks-off with no hook to name writes an empty list (stderr: ${offRun.stderr.trim().slice(0, 200)})`);

    // A value of another kind: the run stops before either file is touched.
    const odd = setup029();
    putJson(odd.root, 'workspace.json', { ...readJson(odd.root, 'workspace.json'), workspace: { ...readJson(odd.root, 'workspace.json').workspace, disabledHooks: 'none' } });
    const oddBefore = snapshot(odd.root);
    const oddRun = runCli(['--apply-hook-migration', '--root', odd.root]);
    assertEq(oddRun.status, 1, `migrationAlwaysWritesDisabledHooksArray: a disabledHooks that is not an array is refused (stderr: ${oddRun.stderr.trim().slice(0, 200)})`);
    assertTrue(oddRun.stderr.includes('disabledHooks'), 'migrationAlwaysWritesDisabledHooksArray: the refusal names the key');
    assertEq(snapshot(odd.root), oddBefore, 'migrationAlwaysWritesDisabledHooksArray: the value is not replaced and nothing was retired');
    for (const dir of [root, idle.root, off.root, odd.root]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- allOffAnswerDisablesEveryHook ----
  // "Keep them all off" is one answer for nine hooks: every hook the plugin
  // registers goes into disabledHooks, each once.
  {
    const { root, payload } = setup029();
    const rest = ['version-freshness-check', 'subagent-start', 'pre-compact', 'post-compact', 'session-end'];
    for (const name of rest) put(root, legacy(`hooks/${name}.mjs`), `// ${name} v1\n`);
    putJson(payload, `${PLUGIN}/hooks/hooks.json`, {
      hooks: {
        SessionStart: [{ hooks: [execHook('workspace-update-check'), execHook('session-start'), execHook('version-freshness-check')] }],
        SubagentStart: [{ hooks: [execHook('subagent-start')] }],
        PreCompact: [{ hooks: [execHook('pre-compact')] }],
        PostCompact: [{ hooks: [execHook('post-compact')] }],
        PreToolUse: [{ hooks: [execHook('workspace-update-check'), execHook('repo-write-detection'), execHook('bash-output-advisory')] }],
        SessionEnd: [{ hooks: [execHook('session-end')] }],
      },
    });
    putJson(root, '.claude/settings.json', { hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'echo "tool used"' }] }] } });
    assertEq(classifyUpdate({ root }).hookMigration.askAllOff, true, 'the fixture is the one the question is for');

    const r = runCli(['--apply-hook-migration', '--root', root, '--all-hooks-off']);
    assertEq(r.status, 0, `allOffAnswerDisablesEveryHook: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(readJson(root, 'workspace.json').workspace.disabledHooks, [
      'bash-output-advisory', 'post-compact', 'pre-compact', 'repo-write-detection', 'session-end', 'session-start',
      'subagent-start', 'version-freshness-check', 'workspace-update-check',
    ], 'allOffAnswerDisablesEveryHook: the nine distinct hooks the plugin registers, each once, sorted');
    assertEq(r.json.disabled.length, 9, 'and the output reports the list');
    assertEq(readJson(root, '.claude/settings.json').hooks.PostToolUse[0].hooks[0].command, 'echo "tool used"',
      'the workspace\'s own registration is not touched');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- functionHooksCountAsShipped ----
  // A hook that moved into the plugin's hooks module has no command
  // registration left in hooks.json. The payload's hooks/_function-hooks.mjs
  // names it, so with no baseline it is still the template's: its old
  // settings.json registration is retired rather than kept as the workspace's
  // own, and the all-off answer still disables it. The payload carries the
  // template's own _function-hooks.mjs, so the format it is read in is pinned.
  {
    const functionHooksSource = readFileSync(join(here, '..', 'hooks', '_function-hooks.mjs'), 'utf8');
    const { FUNCTION_HOOKS } = await import('../hooks/_function-hooks.mjs');
    assertTrue(FUNCTION_HOOKS.includes('bash-output-advisory'), 'functionHooksCountAsShipped: the fixture rests on bash-output-advisory being a function hook');
    const moduleOnly = (payload, extra = {}) => {
      putJson(payload, `${PLUGIN}/hooks/hooks.json`, {
        modules: ['./register.tsx'],
        hooks: {
          SessionStart: [{ hooks: [execHook('workspace-update-check'), execHook('session-start')] }],
          PreToolUse: [{ matcher: 'Bash', hooks: [execHook('repo-write-detection')] }],
          ...extra,
        },
      });
      put(payload, `${PLUGIN}/hooks/_function-hooks.mjs`, functionHooksSource);
    };

    const { root, payload } = setup029();
    rmSync(join(root, '.claude', '.template-baseline.json'));
    moduleOnly(payload);
    const result = classifyUpdate({ root });
    assertTrue(result.hookMigration.retire.some((entry) => entry.hook === 'bash-output-advisory'),
      'functionHooksCountAsShipped: with no baseline, a function hook\'s old registration is retired');
    assertEq(result.hookMigration.keep, [], 'functionHooksCountAsShipped: no shipped hook is kept as the workspace\'s own');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

    const off = setup029();
    for (const name of ['version-freshness-check', 'subagent-start', 'pre-compact', 'post-compact', 'session-end']) {
      put(off.root, legacy(`hooks/${name}.mjs`), `// ${name} v1\n`);
    }
    moduleOnly(off.payload, {
      SessionStart: [{ hooks: [execHook('workspace-update-check'), execHook('session-start'), execHook('version-freshness-check')] }],
      SubagentStart: [{ hooks: [execHook('subagent-start')] }],
      PreCompact: [{ hooks: [execHook('pre-compact')] }],
      PostCompact: [{ hooks: [execHook('post-compact')] }],
      SessionEnd: [{ hooks: [execHook('session-end')] }],
    });
    putJson(off.root, '.claude/settings.json', { hooks: {} });
    const r = runCli(['--apply-hook-migration', '--root', off.root, '--all-hooks-off']);
    assertEq(r.status, 0, `functionHooksCountAsShipped: --all-hooks-off exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(readJson(off.root, 'workspace.json').workspace.disabledHooks, [
      'bash-output-advisory', 'gitlab-link-previews', 'post-compact', 'pre-compact', 'repo-write-detection', 'session-end',
      'session-start', 'subagent-start', 'version-freshness-check', 'workspace-update-check',
    ], 'functionHooksCountAsShipped: the all-off answer disables the function hooks too, each once');
    rmSync(off.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- allHooksOffRefusedWhenRegistered ----
  // --all-hooks-off answers the workspace that registers none of the shipped
  // hooks. Where one is still registered — as it shipped, or changed — the
  // run is refused: the registrations have their own answers, and switching
  // every hook off under them would not carry them out.
  {
    const shipped = setup029();
    const changed = staged((settings) => { settings.hooks.PreToolUse[0].hooks[1].timeout = 15000; });
    for (const fx of [shipped, changed]) {
      const before = snapshot(fx.root);
      const r = runCli(['--apply-hook-migration', '--root', fx.root, '--all-hooks-off']);
      assertEq(r.status, 1, `allHooksOffRefusedWhenRegistered: exit 1 while a shipped hook is registered (stderr: ${r.stderr.trim().slice(0, 200)})`);
      assertTrue(r.stderr.includes('--all-hooks-off') && r.stderr.includes('classify-update:'), 'allHooksOffRefusedWhenRegistered: the refusal names the option');
      assertEq(snapshot(fx.root), before, 'allHooksOffRefusedWhenRegistered: nothing was written');
      assertTrue(!('disabledHooks' in readJson(fx.root, 'workspace.json').workspace), 'allHooksOffRefusedWhenRegistered: no hook was disabled');
    }
    for (const fx of [shipped, changed]) rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- disableFilledWhenAllRegistrationsChanged ----
  // The gate on `disable` counts changed registrations too. A workspace whose
  // remaining registrations were all changed, and which had removed others
  // before the update, still has those named: there is a registration to
  // act on in this pass, and the changed ones are resolved in it. A pass
  // with nothing to retire and nothing changed names none.
  {
    const fx = setup029();
    stageBase(fx);
    editSettings(fx.root, (settings) => {
      delete settings.hooks.SessionStart; // session-start removed before the update
      settings.hooks.PreToolUse[0].matcher = 'Write|Edit'; // the rest all changed
      settings.hooks.PreToolUse[0].hooks = settings.hooks.PreToolUse[0].hooks.filter((hook) => !hook.command.includes('bash-output-advisory'));
    });
    const result = classifyUpdate({ root: fx.root });
    // Three changed entries: the two PreToolUse registrations, and the
    // SessionStart one the base had for workspace-update-check, dropped here.
    assertEq([result.hookMigration.retire, result.hookMigration.changed.length], [[], 3],
      'disableFilledWhenAllRegistrationsChanged: nothing to retire, three changed entries');
    assertEq(result.hookMigration.disable, ['bash-output-advisory', 'session-start'],
      'disableFilledWhenAllRegistrationsChanged: the hooks removed before the update are named, changed registrations being a registration to act on');
    assertEq(result.hookMigration.askAllOff, false, 'and with registrations of shipped hooks present, the all-off question is not this workspace\'s');
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- a shadow keeps the whole skill ----
  // The operator declines the merge for a moved skill and keeps theirs as a
  // project skill. --shadow writes the plugin's copies all the same, leaves
  // the legacy folder complete, rewrites the old locations in its markdown,
  // and claims the folder for the workspace.
  {
    const { root, payload } = setup029();
    // handoff has three files: SKILL.md edited here and changed in the
    // template, an unchanged reference, and a checklist the template changed.
    put(root, legacy('skills/handoff/SKILL.md'), '# handoff v1\n\n## ours\n');
    put(payload, plugin('skills/handoff/SKILL.md'), '# handoff v2\n');
    put(root, legacy('skills/handoff/reference.md'), '# reference v1\n');
    put(payload, plugin('skills/handoff/reference.md'), '# reference v1\n');
    put(root, legacy('skills/handoff/checklists/review.md'), '# review v1\n');
    put(payload, plugin('skills/handoff/checklists/review.md'), '# review v2\n');
    const baseline = readJson(root, '.claude/.template-baseline.json');
    baseline.files[legacy('skills/handoff/reference.md')] = sha('# reference v1\n');
    baseline.files[legacy('skills/handoff/checklists/review.md')] = sha('# review v1\n');
    putJson(root, '.claude/.template-baseline.json', baseline);
    const edited = readFileSync(join(root, legacy('skills/handoff/SKILL.md')), 'utf8');

    const r = runCli(['--apply-moves', '--root', root, '--shadow', 'handoff']);
    assertEq(r.status, 0, `shadowKeepsAllSiblings: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(r.json.shadows, [{
      skill: 'handoff',
      files: [
        { file: plugin('skills/handoff/SKILL.md'), from: legacy('skills/handoff/SKILL.md'), kind: 'differs' },
        { file: plugin('skills/handoff/checklists/review.md'), from: legacy('skills/handoff/checklists/review.md'), kind: 'updated' },
        { file: plugin('skills/handoff/reference.md'), from: legacy('skills/handoff/reference.md'), kind: 'identical' },
      ],
    }], 'shadowKeepsAllSiblings: the skill is reported with every file, whatever its kind');
    assertEq([
      readFileSync(join(root, plugin('skills/handoff/SKILL.md')), 'utf8'),
      readFileSync(join(root, plugin('skills/handoff/checklists/review.md')), 'utf8'),
      readFileSync(join(root, plugin('skills/handoff/reference.md')), 'utf8'),
    ], ['# handoff v2\n', '# review v2\n', '# reference v1\n'], 'the plugin gets all three, from the payload');
    assertEq(filesUnder(root, legacy('skills/handoff')), ['SKILL.md', 'checklists/review.md', 'reference.md'],
      'and the legacy folder is complete, not one file of it deleted');
    assertEq(readFileSync(join(root, legacy('skills/handoff/SKILL.md')), 'utf8'), edited, 'with the edit still in it');
    assertEq(readJson(root, '.claude/template-modifications.json'), { localFiles: ['skills/handoff/**'] },
      'and claimed for the workspace in the registry');
    assertTrue(!existsSync(join(root, '.claude/hooks')), 'everything outside the shadow moved as usual');
    assertEq(r.json.skipped, [], 'and the shadowed files are in no other list');

    // From now on the shadow is the workspace's own: not a leftover to
    // resolve, and not offered as a removal. Saying so again changes nothing.
    const after = classifyUpdate({ root });
    assertTrue(!after.removed.some((entry) => pathOf(entry).startsWith('.claude/skills/handoff/')),
      'the shadow is not reported as a removal or a leftover');
    const again = runCli(['--apply-moves', '--root', root, '--shadow', 'handoff']);
    assertEq([again.status, again.json.shadows, again.json.moved], [0, [], []], 'a second run has nothing left to do for it');
    assertEq(readJson(root, '.claude/template-modifications.json'), { localFiles: ['skills/handoff/**'] }, 'and the claim is listed once');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- shadowRewritesLegacyPaths ----
  // The shadow's text still names the machinery where it sat before the
  // plugin. Every markdown file in the legacy folder is rewritten by the
  // move's rule, files in subfolders included; the plugin's copies are left
  // as the payload has them. A script new in this payload counts: the batch
  // installs it before the move command runs.
  {
    const { root, payload } = setup029();
    put(root, legacy('skills/aside/SKILL.md'),
      '# aside\n\nRun node .claude/scripts/capture-context.mjs, then read .claude/recipes/migrate-from-notion.md.\n');
    put(root, legacy('skills/aside/checklists/review.md'),
      'Imports .claude/lib/freshness.mjs and fires .claude/hooks/session-start.mjs; .claude/rules/x.md stays.\n');
    put(payload, plugin('scripts/capture-context.mjs'), '// capture-context v1\n');
    put(payload, plugin('skills/aside/checklists/review.md'), '# the payload\'s review checklist\n');
    const baseline = readJson(root, '.claude/.template-baseline.json');
    baseline.files[legacy('skills/aside/checklists/review.md')] = sha(
      'Imports .claude/lib/freshness.mjs and fires .claude/hooks/session-start.mjs; .claude/rules/x.md stays.\n');
    putJson(root, '.claude/.template-baseline.json', baseline);

    const r = runCli(['--apply-moves', '--root', root, '--shadow', 'aside']);
    assertEq(r.status, 0, `shadowRewritesLegacyPaths: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(readFileSync(join(root, legacy('skills/aside/SKILL.md')), 'utf8'),
      '# aside\n\nRun node .claude/skills/ulysses/scripts/capture-context.mjs, then read .claude/skills/ulysses/recipes/migrate-from-notion.md.\n',
      'shadowRewritesLegacyPaths: the skill text names the machinery where it is now');
    assertEq(readFileSync(join(root, legacy('skills/aside/checklists/review.md')), 'utf8'),
      'Imports .claude/skills/ulysses/lib/freshness.mjs and fires .claude/skills/ulysses/hooks/session-start.mjs; .claude/rules/x.md stays.\n',
      'a file in a subfolder is rewritten too, and what never moved is left alone');
    assertEq(readFileSync(join(root, plugin('skills/aside/checklists/review.md')), 'utf8'), '# the payload\'s review checklist\n',
      "the plugin's copy is the payload's, as shipped");
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- shadowLeavesWorkspaceOwnReferences ----
  // The rewrite follows a reference only to a file the plugin holds. A
  // script or an agent of the workspace's own never moved — it is still at
  // the path the text names — and the reference stays as it is. A shipped
  // file that differs on both sides is held too: it lands in the plugin
  // whatever the operator decides, while at this moment it is still at its
  // old path.
  {
    const { root, payload } = setup029();
    // A script and an agent of the workspace's own, never shipped.
    put(root, legacy('scripts/my-helper.mjs'), '// ours\n');
    put(root, legacy('agents/my-agent.md'), '# ours\n');
    // A shipped script edited here and changed in the template: the move
    // leaves it for the operator.
    put(root, legacy('scripts/team-roster.mjs'), '// team-roster v1\n\n// ours\n');
    put(payload, plugin('scripts/team-roster.mjs'), '// team-roster v2\n');
    // A folder of the plugin's, new in this payload.
    put(payload, plugin('scripts/trackers/github-issues.mjs'), '// adapter\n');
    const lines = [
      '# braindump v1',
      '',
      '## Ours',
      '',
      'Runs `.claude/scripts/my-helper.mjs` and dispatches `.claude/agents/my-agent.md`.',
      'Then `node .claude/scripts/chat-record.mjs`, `.claude/scripts/team-roster.mjs`, and the adapters under `.claude/scripts/trackers/`.',
    ];
    put(root, legacy('skills/braindump/SKILL.md'), `${lines.join('\n')}\n`);
    const r = runCli(['--apply-moves', '--root', root, '--shadow', 'braindump']);
    assertEq(r.status, 0, `shadowLeavesWorkspaceOwnReferences: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq([existsSync(join(root, legacy('scripts/team-roster.mjs'))), existsSync(join(root, plugin('scripts/team-roster.mjs')))], [true, false],
      'shadowLeavesWorkspaceOwnReferences: the script that differs on both sides is still at its old path, where the move leaves it');
    lines[5] = 'Then `node .claude/skills/ulysses/scripts/chat-record.mjs`, `.claude/skills/ulysses/scripts/team-roster.mjs`, and the adapters under `.claude/skills/ulysses/scripts/trackers/`.';
    assertEq(bytesOf(root, legacy('skills/braindump/SKILL.md')), `${lines.join('\n')}\n`,
      'shadowLeavesWorkspaceOwnReferences: the references to the plugin\'s files follow, the two to the workspace\'s own stay');
    for (const rel of [legacy('scripts/my-helper.mjs'), legacy('agents/my-agent.md')]) {
      assertTrue(existsSync(join(root, rel)), `shadowLeavesWorkspaceOwnReferences: ${rel} is where the text says`);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- shadowRefusesUlysses ----
  // The plugin itself is never a shadow: it is what the move installs.
  {
    const { root } = setup029();
    const before = snapshot(root);
    for (const names of ['ulysses', 'aside, ulysses']) {
      const r = runCli(['--apply-moves', '--root', root, '--shadow', names]);
      assertEq(r.status, 1, `shadowRefusesUlysses: exit 1 for --shadow '${names}' (stderr: ${r.stderr.trim().slice(0, 200)})`);
      assertTrue(r.stderr.includes('--shadow') && r.stderr.includes('ulysses'), 'shadowRefusesUlysses: the refusal names the option and the plugin');
      assertEq(snapshot(root), before, 'shadowRefusesUlysses: nothing was written — the skill that is moving stays put too');
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- shadowRefusesNonMovingSkill ----
  // A shadow is a skill this update is moving, or one an earlier run already
  // kept, its folder claimed in the registry. Anything else in --shadow is
  // refused before anything is written: a skill of the workspace's own — it
  // sits where a shadow would keep it, and would have its text rewritten and
  // its folder claimed — or a name that is no skill here at all.
  {
    const { root } = setup029();
    const before = snapshot(root);
    for (const [names, refused] of [['my-skill', 'my-skill'], ['never-moving', 'never-moving'], ['aside, my-skill', 'my-skill']]) {
      const r = runCli(['--apply-moves', '--root', root, '--shadow', names]);
      assertEq(r.status, 1, `shadowRefusesNonMovingSkill: exit 1 for --shadow '${names}' (stderr: ${r.stderr.trim().slice(0, 200)})`);
      assertTrue(r.stderr.includes('--shadow') && r.stderr.includes(refused), `shadowRefusesNonMovingSkill: the refusal names the option and ${refused}`);
      assertEq(snapshot(root), before, 'shadowRefusesNonMovingSkill: nothing was written');
    }

    // Any kind counts as moving: a skill the workspace deleted locally is
    // one the update moves, and may be kept all the same.
    const { root: deleted } = setup029();
    rmSync(join(deleted, legacy('skills/promote/SKILL.md')));
    const r = runCli(['--apply-moves', '--root', deleted, '--shadow', 'promote']);
    assertEq([r.status, r.json.shadows.map((shadow) => [shadow.skill, shadow.files.map((entry) => entry.kind)])], [0, [['promote', ['deletedLocally']]]],
      `shadowRefusesNonMovingSkill: a skill whose only file was deleted locally is still moving (stderr: ${r.stderr.trim().slice(0, 200)})`);
    for (const dir of [root, deleted]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- shadowRerunWhenClaimedIsNoop ----
  // A second run with the same name is valid — the registry claims the
  // folder — and does nothing: no file moves, the claim is listed once, and
  // every file is as the first run left it.
  {
    const { root } = setup029();
    put(root, legacy('skills/aside/SKILL.md'), '# aside v1\n\n## Ours\n\nnode .claude/scripts/chat-record.mjs\n');
    const first = runCli(['--apply-moves', '--root', root, '--shadow', 'aside']);
    assertEq([first.status, first.json.shadows.map((shadow) => shadow.skill)], [0, ['aside']], 'shadowRerunWhenClaimedIsNoop: the first run keeps the skill');
    assertEq(readJson(root, '.claude/template-modifications.json'), { localFiles: ['skills/aside/**'] }, 'shadowRerunWhenClaimedIsNoop: and claims its folder');
    const before = snapshot(root);
    const again = runCli(['--apply-moves', '--root', root, '--shadow', 'aside']);
    assertEq([again.status, again.json], [0, { moved: [], skipped: [], shadows: [], registry: { rewritten: [], localFilesHits: [] } }],
      `shadowRerunWhenClaimedIsNoop: the second run exits 0 with nothing to do (stderr: ${again.stderr.trim().slice(0, 200)})`);
    assertEq(snapshot(root), before, 'shadowRerunWhenClaimedIsNoop: and writes nothing — the claim is listed once');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- shadowPreservesCrlf ----
  // A registry held in CRLF takes its claim and its rewritten key in CRLF,
  // and the shadow's markdown is rewritten in its own line endings.
  {
    const { root } = setup029();
    const skill = '# aside v1\r\n\r\n## Ours\r\n\r\nnode .claude/scripts/chat-record.mjs\r\n';
    put(root, legacy('skills/aside/SKILL.md'), skill);
    put(root, '.claude/template-modifications.json',
      crlf(`${JSON.stringify({ modifications: { 'scripts/chat-record.mjs': 'our title format' } }, null, 2)}\n`));
    const r = runCli(['--apply-moves', '--root', root, '--shadow', 'aside']);
    assertEq(r.status, 0, `shadowPreservesCrlf: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(bytesOf(root, '.claude/template-modifications.json'), crlf(`${JSON.stringify({
      modifications: { 'skills/ulysses/scripts/chat-record.mjs': 'our title format' },
      localFiles: ['skills/aside/**'],
    }, null, 2)}\n`), 'shadowPreservesCrlf: the registry takes its claim and its rewritten key and is still CRLF');
    assertEq(bytesOf(root, legacy('skills/aside/SKILL.md')), skill.replace('.claude/scripts/', '.claude/skills/ulysses/scripts/'),
      'shadowPreservesCrlf: the shadow\'s markdown is rewritten in its own line endings');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- registryNonArrayLocalFilesRefuses ----
  // A registry whose localFiles is not an array of strings is not a list
  // the engine can add to or carry over. A run that would rewrite the file
  // — a key to move, a claim to add — is refused rather than replacing the
  // value with a guess. A run that would not touch the file leaves it alone.
  {
    const reason = '"modifications":{"scripts/chat-record.mjs":"our title format"}';
    for (const [document, what] of [
      [`{"localFiles":"skills/custom/**",${reason}}`, 'a string where the array should be'],
      [`{"localFiles":["skills/custom/**",42],${reason}}`, 'an array holding something else than strings'],
      [`{"localFiles":null,${reason}}`, 'null'],
    ]) {
      const { root } = setup029();
      put(root, '.claude/template-modifications.json', `${document}\n`);
      const before = snapshot(root);
      const r = runCli(['--apply-moves', '--root', root]);
      assertEq(r.status, 1, `registryNonArrayLocalFilesRefuses: exit 1 for ${what} (stderr: ${r.stderr.trim().slice(0, 200)})`);
      assertTrue(r.stderr.includes('template-modifications.json') && r.stderr.includes('localFiles'), `registryNonArrayLocalFilesRefuses: the refusal names the registry and the key, for ${what}`);
      assertEq(snapshot(root), before, `registryNonArrayLocalFilesRefuses: nothing was moved and the value was not replaced, for ${what}`);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }

    // Nothing to rewrite and no claim: the registry is not written, so the
    // value stays as it is and the move goes ahead.
    const { root } = setup029();
    put(root, '.claude/template-modifications.json', '{"localFiles":"skills/custom/**"}\n');
    const untouched = runCli(['--apply-moves', '--root', root]);
    assertEq([untouched.status, untouched.json.registry, bytesOf(root, '.claude/template-modifications.json')],
      [0, { rewritten: [], localFilesHits: [] }, '{"localFiles":"skills/custom/**"}\n'],
      `registryNonArrayLocalFilesRefuses: a run that would not write the registry proceeds and leaves the value alone (stderr: ${untouched.stderr.trim().slice(0, 200)})`);
    // A shadow's claim needs the list.
    const { root: shadowed } = setup029();
    put(shadowed, '.claude/template-modifications.json', '{"localFiles":"skills/custom/**"}\n');
    const refused = runCli(['--apply-moves', '--root', shadowed, '--shadow', 'aside']);
    assertEq([refused.status, existsSync(join(shadowed, plugin('skills/aside/SKILL.md')))], [1, false],
      `registryNonArrayLocalFilesRefuses: a shadow claims the folder, so the run is refused (stderr: ${refused.stderr.trim().slice(0, 200)})`);
    for (const dir of [root, shadowed]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- leftoverLegacyCopyIsFlagged ----
  // The state a crash leaves between writing a file's plugin path and
  // deleting its old copy: both are on disk. The old copy is not a removal
  // an update may confirm in a batch — it may hold a local edit the move has
  // not carried over — so it is reported with the path it was moving to and
  // whether it was edited, instead of as a plain removal.
  {
    const { root, payload } = setup029();
    // An edited copy whose plugin path holds the template's change: the edit
    // exists nowhere else.
    put(root, legacy('scripts/chat-record.mjs'), '// chat-record v1\n\n// ours\n');
    put(root, plugin('scripts/chat-record.mjs'), '// chat-record v2\n');
    // An unedited copy of a file the template changed: the plugin path took
    // the change, the old copy is still what the baseline records.
    put(root, legacy('hooks/session-start.mjs'), '// session-start v1\n');
    put(payload, plugin('hooks/session-start.mjs'), '// session-start v2\n');
    put(root, plugin('hooks/session-start.mjs'), '// session-start v2\n');
    // An unedited copy of an unchanged file.
    put(root, legacy('lib/freshness.mjs'), '// freshness v1\n');
    put(root, plugin('lib/freshness.mjs'), '// freshness v1\n');
    // A local edit already carried over: the old copy equals the plugin's.
    const braindumpLocal = '# braindump v1\n\n## Our own step\n';
    put(root, legacy('skills/braindump/SKILL.md'), braindumpLocal);
    put(root, plugin('skills/braindump/SKILL.md'), braindumpLocal);
    putJson(root, '.claude/template-modifications.json', { modifications: { 'scripts/chat-record.mjs': 'our title format' } });

    const result = classifyUpdate({ root });
    for (const key of ['scripts/chat-record.mjs', 'hooks/session-start.mjs', 'lib/freshness.mjs', 'skills/braindump/SKILL.md']) {
      assertTrue(!result.moved.some((entry) => entry.file === plugin(key)),
        `leftoverLegacyCopyIsFlagged: ${key} has its plugin path installed, so it is no moved entry`);
    }
    assertEq(result.removed, [
      { file: legacy('hooks/session-start.mjs'), movedTo: plugin('hooks/session-start.mjs'), edited: false },
      { file: legacy('lib/freshness.mjs'), movedTo: plugin('lib/freshness.mjs'), edited: false },
      { file: legacy('scripts/chat-record.mjs'), movedTo: plugin('scripts/chat-record.mjs'), edited: true, reason: 'our title format' },
      { file: legacy('skills/braindump/SKILL.md'), movedTo: plugin('skills/braindump/SKILL.md'), edited: false },
      { file: legacy('skills/my-skill/SKILL.md'), userOwned: true },
    ], 'leftoverLegacyCopyIsFlagged: each leftover is reported with the path it was moving to, and as edited only when its bytes are nowhere else — never as a plain removal');
    assertTrue(!result.removed.some((entry) => typeof entry === 'string' && [legacy('scripts/chat-record.mjs'), legacy('hooks/session-start.mjs'), legacy('lib/freshness.mjs')].includes(entry)),
      'leftoverLegacyCopyIsFlagged: no leftover is a plain removal string');

    // Applying the move leaves the leftovers alone: they are the operator's.
    const r = runCli(['--apply-moves', '--root', root]);
    assertEq(readFileSync(join(root, legacy('scripts/chat-record.mjs')), 'utf8'), '// chat-record v1\n\n// ours\n',
      'leftoverLegacyCopyIsFlagged: --apply-moves does not delete a leftover, edited or not');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // ---- applyMovesKeepsCrlf ----
  // A Windows checkout stores CRLF where the payload ships LF. The move
  // keeps the checkout's line endings: a file written from the payload goes
  // out in CRLF when the copy it replaces was CRLF text, and in LF when that
  // copy was LF. A local edit keeps its exact bytes, as before.
  {
    const { root } = setup029();
    // An updated file, two lines, CRLF: the payload changed both lines.
    put(root, legacy('scripts/chat-record.mjs'), '// chat-record v1\r\n// second line\r\n');
    put(join(root, '.workspace-update'), plugin('scripts/chat-record.mjs'), '// chat-record v2\n// second line, changed\n');
    // An identical file, CRLF.
    put(root, legacy('hooks/session-start.mjs'), '// session-start v1\r\n');
    // A local edit in CRLF: carried over in its own bytes.
    put(root, legacy('scripts/team-roster.mjs'), '// team-roster v1\r\n// ours\r\n');
    // A binary file that happens to hold CRLF bytes: not text, never converted.
    const blob = Buffer.from([0x89, 0x0d, 0x0a, 0x00, 0x0a]);
    put(root, legacy('lib/blobs/logo.bin'), ''); // the folder
    writeFileSync(join(root, legacy('lib/blobs/logo.bin')), blob);
    mkdirSync(dirname(join(join(root, '.workspace-update'), plugin('lib/blobs/logo.bin'))), { recursive: true });
    writeFileSync(join(join(root, '.workspace-update'), plugin('lib/blobs/logo.bin')), blob);
    // What 0.29 shipped, as the fixture's files have it: the two-line
    // chat-record the workspace holds unedited, and the binary.
    const baseline = readJson(root, '.claude/.template-baseline.json');
    baseline.files[legacy('scripts/chat-record.mjs')] = sha('// chat-record v1\n// second line\n');
    baseline.files[legacy('lib/blobs/logo.bin')] = createHash('sha256').update(blob).digest('hex');
    putJson(root, '.claude/.template-baseline.json', baseline);
    assertEq(classifyUpdate({ root }).moved.find((entry) => entry.file === plugin('scripts/chat-record.mjs'))?.kind, 'updated',
      'applyMovesKeepsCrlf: the CRLF copy is the unedited shipped file, so it is an updated move');
    assertTrue(classifyUpdate({ root }).moved.find((entry) => entry.file === plugin('lib/blobs/logo.bin'))?.kind === 'identical',
      'applyMovesKeepsCrlf: the binary file is an identical move');

    const r = runCli(['--apply-moves', '--root', root]);
    assertEq(r.status, 0, `applyMovesKeepsCrlf: exits 0 (stderr: ${r.stderr.trim().slice(0, 200)})`);
    assertEq(readFileSync(join(root, plugin('scripts/chat-record.mjs')), 'utf8'), '// chat-record v2\r\n// second line, changed\r\n',
      'applyMovesKeepsCrlf: an updated file takes the template\'s change in the checkout\'s CRLF');
    assertEq(readFileSync(join(root, plugin('hooks/session-start.mjs')), 'utf8'), '// session-start v1\r\n',
      'applyMovesKeepsCrlf: an identical file is written in CRLF too, not in the payload\'s LF');
    assertEq(readFileSync(join(root, plugin('scripts/team-roster.mjs')), 'utf8'), '// team-roster v1\r\n// ours\r\n',
      'applyMovesKeepsCrlf: a local edit keeps its exact bytes');
    assertEq(readFileSync(join(root, plugin('agents/reviewer.md')), 'utf8'), '# reviewer v1\n',
      'applyMovesKeepsCrlf: an LF checkout stays LF');
    assertTrue(readFileSync(join(root, plugin('lib/blobs/logo.bin'))).equals(blob),
      'applyMovesKeepsCrlf: a binary file is written byte for byte');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

console.log('');
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
