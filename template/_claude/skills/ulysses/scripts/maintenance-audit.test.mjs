#!/usr/bin/env node
// Unit tests for maintenance-audit.mjs
// Run: node template/_claude/skills/ulysses/scripts/maintenance-audit.test.mjs
//
// Every test builds its own fixture workspace under mkdtempSync(os.tmpdir())
// and points runAudit at it. Freshness never touches the network — unit
// tests either pass --offline or inject a fetchFn, and CLI tests always pass
// --offline.

import { runAudit, renderReport, parseArgs } from './maintenance-audit.mjs';
import { regenerateAll } from './build-workspace-context.mjs';
import { run as runRoster } from './team-roster.mjs';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
  utimesSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, win32 } from 'node:path';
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

// git and the audit spell a path the way the filesystem does — a resolved
// /private/var on macOS where tmpdir says /var, the long name of a Windows
// 8.3 short path — so an expected path is resolved the same way (the native
// realpath, which expands short names) before it is compared. The fixture
// root itself keeps the spelling tmpdir gave it, so the audit has to do
// that resolving itself.
const real = (p) => realpathSync.native(p);

/**
 * A mostly-clean fixture workspace. `mutate(root)` applies the per-test
 * breakage after the baseline is committed. `opts.git` false skips the repo
 * entirely (audit must not assume one).
 */
function makeWorkspace(opts = {}, mutate = null) {
  const root = mkdtempSync(join(tmpdir(), 'audit-test-'));
  mkdirSync(join(root, '.claude', 'skills', 'demo'), { recursive: true });
  mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(root, '.claude', 'scripts'), { recursive: true });
  mkdirSync(join(root, 'workspace-context', 'shared', 'locked'), { recursive: true });
  writeFileSync(join(root, '.claude', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo skill.\n---\n# Demo\n');
  writeFileSync(join(root, '.claude', 'rules', 'keep.md'), 'Be tidy.\n');
  writeFileSync(
    join(root, 'workspace-context', 'shared', 'locked', 'truth.md'),
    '---\ndescription: A locked truth.\npriority: critical\n---\nTruths are true.\n',
  );
  // CLAUDE.md as the template writes it: no canonical include, because
  // canonical is a rule and loads on its own (gh:315).
  writeFileSync(
    join(root, 'CLAUDE.md'),
    '## Workspace: fixture\n\n'
      + '## Skills\n'
      + '- `/demo` — demonstrate\n\n'
      + '## Config\n'
      + '@workspace.json\n'
      + '@workspace-context/index.md\n',
  );
  writeFileSync(
    join(root, 'workspace.json'),
    JSON.stringify({
      workspace: { name: 'fixture', templateVersion: '0.1.0', alwaysLoadedBudgetBytes: 65536 },
      repos: {},
    }, null, 2) + '\n',
  );
  writeCatalogs(root);
  if (mutate) mutate(root);
  if (opts.git !== false) {
    git(root, ['init', '-b', 'main']);
    git(root, ['config', 'user.email', 'fixture@example.com']);
    git(root, ['config', 'user.name', 'Fixture']);
    git(root, ['add', '-A']);
    git(root, ['commit', '-m', 'init']);
  }
  return root;
}

/** Regenerate the catalogs the way --write does — the shared index, the canonical rule, each per-user index — so section 5 is clean. */
function writeCatalogs(root) {
  for (const a of regenerateAll(root)) {
    mkdirSync(dirname(a.path), { recursive: true });
    writeFileSync(a.path, a.content);
  }
}

// Where the builder writes canonical (gh:315), and where it wrote it before.
const RULE = '.claude/rules/canonical.md';
const OLD_CANONICAL = 'workspace-context/canonical.md';
const rulePath = (root) => join(root, ...RULE.split('/'));
const oldCanonicalPath = (root) => join(root, ...OLD_CANONICAL.split('/'));

/** Edit the generated rule in place: it keeps its header, so it reads as stale, not as the workspace's own. */
function staleCanonical(root) {
  writeFileSync(rulePath(root), `${readFileSync(rulePath(root), 'utf8')}A hand edit.\n`);
}

// The old canonical, as the builder wrote it before it was a rule.
const EARLY_CANONICAL = [
  '---', 'type: canonical', '---', '',
  '# workspace-context — canonical truths', '',
  '> Auto-generated concatenation of `shared/locked/*.md`. Hand edits will be overwritten — update source files instead.', '',
  '## truth', '', 'Truths are true.', '',
].join('\n');

function cleanup(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

const CURRENT = async () => ({ ok: true, json: async () => ({ latest: '0.1.0' }) });
const NOW = new Date('2026-10-01T12:00:00.000Z');

// Two readers of the machine are injected as "none read" unless a test answers
// them: hostVersionFn, the Claude Code version the workspace's newest
// transcript names, and activeLoginFn, gh's active account.
async function audit(root, opts = {}) {
  return runAudit({ root, offline: true, nowFn: () => NOW, hostVersionFn: () => null, activeLoginFn: () => null, ...opts });
}

function bySection(result, section) {
  return result.issues.filter((f) => f.section === section);
}

// A path the way findings spell one: forward slashes — however the parts were
// spelled, by this platform's path module or by Windows'.
const toPosix = (...parts) => parts.join('/').split(/[\\/]/).join('/');

console.log('# maintenance-audit');

// The helper itself, on a path Windows spelled, on every platform.
assertEq(toPosix(win32.join('.claude', 'skills', 'workspace-update')), '.claude/skills/workspace-update',
  'toPosix spells a path built with backslashes the way findings do');

// 1. clean workspace — no issues, no warnings, exit 0
{
  const root = makeWorkspace();
  const result = await audit(root, { offline: false, fetchFn: CURRENT });
  assertEq(result.summary.issues, 0, 'clean workspace has no issue findings');
  assertEq(result.summary.warnings, 0, 'clean workspace has no warnings');
  assertEq(result.summary.exitCode, 0, 'clean workspace exits 0');
  assertEq(result.summary.freshness.status, 'current', 'freshness current via injected fetch');
  assertTrue(result.summary.alwaysLoaded && result.summary.alwaysLoaded.overBudget === false, 'budget summary present and within');
  cleanup(root);
}

// 2. section 1 — skill list both directions, dangling imports, local-only info
{
  const root = makeWorkspace({}, (r) => {
    mkdirSync(join(r, '.claude', 'skills', 'hidden'), { recursive: true });
    writeFileSync(join(r, '.claude', 'skills', 'hidden', 'SKILL.md'), '---\nname: hidden\ndescription: x.\n---\n');
    writeFileSync(
      join(r, 'CLAUDE.md'),
      '## Workspace: fixture\n\n'
        + '## Skills\n'
        + '- `/demo` — demonstrate\n'
        + '- `/ghost` — does not exist\n\n'
        + '@workspace.json\n'
        + '@workspace-context/missing.md\n'
        + '@local-only-template-freshness.md\n',
    );
    // put the catalogs back so section 5 stays quiet about index/canonical
    writeCatalogs(r);
  });
  const result = await audit(root);
  const cross = bySection(result, 'cross-reference');
  assertTrue(cross.some((f) => f.severity === 'issue' && f.file === 'CLAUDE.md' && f.message.includes('/ghost')),
    'listed-but-missing skill is an issue on CLAUDE.md');
  assertTrue(cross.some((f) => f.severity === 'issue' && f.file === '.claude/skills/hidden/SKILL.md'),
    'installed-but-unlisted skill is an issue on the skill file');
  assertTrue(cross.some((f) => f.severity === 'issue' && f.message.includes('workspace-context/missing.md')),
    'dangling non-local import is an issue');
  assertTrue(cross.some((f) => f.severity === 'info' && f.message.includes('local-only-template-freshness.md')),
    'missing local-only import is info, not issue');
  assertEq(result.summary.exitCode, 1, 'cross-reference issues exit 1');
  cleanup(root);
}

// 2b. section 1 — the old canonical include (gh:315). The builder deletes
//     workspace-context/canonical.md when it writes the rule, and an update
//     drops the include only once the file is gone. So for one update the
//     line dangles: an info on CLAUDE.md, which says where canonical loads
//     from now and who drops the line. While the file is still there the
//     import resolves, and the copy is section 5's finding alone. The catalog
//     imports stay section 5's to report, the rule's path included.
{
  const withImport = (r) => {
    writeFileSync(
      join(r, 'CLAUDE.md'),
      '## Workspace: fixture\n\n'
        + '## Skills\n'
        + '- `/demo` — demonstrate\n\n'
        + '## Config\n'
        + '@workspace.json\n'
        + `@${OLD_CANONICAL}\n`
        + '@workspace-context/index.md\n',
    );
    writeCatalogs(r);
  };
  const DANGLING = `@${OLD_CANONICAL} loads nothing — canonical is generated at ${RULE} now and loads from there; the next /workspace-update offers to drop this line`;

  // Dangling: the file is gone, the line is still there.
  const root = makeWorkspace({}, withImport);
  const result = await audit(root);
  assertEq(bySection(result, 'cross-reference').map((f) => [f.severity, f.file, f.message]), [['info', 'CLAUDE.md', DANGLING]],
    'a dangling old canonical include is one info on CLAUDE.md');
  assertEq(result.summary.exitCode, 0, 'and it exits 0: nothing is broken');
  const marked = await audit(root, { changed: ['CLAUDE.md'] });
  assertEq(bySection(marked, 'cross-reference').map((f) => f.fromUpdate), [true],
    'it is marked from this update: the update that moved the file leaves the line');
  cleanup(root);

  // The old file still there: the import resolves, and section 5 owns the copy.
  const left = makeWorkspace({}, (r) => {
    withImport(r);
    writeFileSync(oldCanonicalPath(r), EARLY_CANONICAL);
  });
  const leftResult = await audit(left);
  assertEq(bySection(leftResult, 'cross-reference'), [], 'nothing in section 1 names the old include while its file is there');
  assertEq(bySection(leftResult, 'auto-files').map((f) => [f.severity, f.file]), [['issue', OLD_CANONICAL]],
    'section 5 reports the copy once');
  cleanup(left);

  // Clean: a CLAUDE.md without the line.
  const clean = makeWorkspace();
  assertEq(bySection(await audit(clean), 'cross-reference'), [], 'a CLAUDE.md without the old include reports nothing in section 1');
  cleanup(clean);

  // The catalog imports stay section 5's: a missing one is no dangling reference here.
  for (const [line, rel] of [['@workspace-context/index.md', 'workspace-context/index.md'], [`@${RULE}`, RULE]]) {
    const missing = makeWorkspace({}, (r) => {
      writeFileSync(join(r, 'CLAUDE.md'), `## Workspace: fixture\n\n## Skills\n- \`/demo\` — demonstrate\n\n${line}\n`);
      rmSync(join(r, ...rel.split('/')));
    });
    const missingResult = await audit(missing);
    assertEq(bySection(missingResult, 'cross-reference'), [], `${line} absent is no finding in section 1`);
    assertTrue(bySection(missingResult, 'auto-files').some((f) => f.file === rel && f.message.includes('missing')),
      `${line} absent is reported missing in section 5`);
    cleanup(missing);
  }
}

// 3. section 2 — frontmatter integrity across the mechanical checks
{
  const root = makeWorkspace({}, (r) => {
    mkdirSync(join(r, 'workspace-context', 'shared'), { recursive: true });
    writeFileSync(join(r, 'workspace-context', 'shared', 'broken.md'), '---\nname: never closed\n');
    writeFileSync(join(r, 'workspace-context', 'shared', 'plain.md'), 'Just prose, no frontmatter.\n');
    writeFileSync(
      join(r, 'workspace-context', 'shared', 'stale.md'),
      '---\ndescription: Stale.\nlifecycle: active\nupdated: 2026-09-01\n---\nOld.\n',
    );
    writeFileSync(
      join(r, 'workspace-context', 'shared', 'done.md'),
      '---\ndescription: Done.\nlifecycle: resolved\nupdated: 2026-09-01\n---\nDone.\n',
    );
    writeFileSync(
      join(r, 'workspace-context', 'shared', 'unsure.md'),
      '---\ndescription: Unsure.\nconfidence: maybe\n---\nHm.\n',
    );
    // A tracker left over from the session lifecycle, as broken as a tracker
    // can be: a missing name, a branch that is gone, a repo the manifest
    // does not know. Section 2 no longer walks session trackers, so none of
    // it reaches the frontmatter findings — the session is section 3's to
    // report, as one legacy-session info line.
    mkdirSync(join(r, 'work-sessions', 'demo', 'workspace'), { recursive: true });
    writeFileSync(
      join(r, 'work-sessions', 'demo', 'workspace', 'session.md'),
      '---\nstatus: active\nbranch: bugfix/gone\nrepos:\n  - ghost-repo\nupdated: 2026-09-30\n---\nWork.\n',
    );
    writeCatalogs(r);
  });
  const result = await audit(root);
  const fm = bySection(result, 'frontmatter');
  assertTrue(fm.some((f) => f.severity === 'issue' && f.file === 'workspace-context/shared/broken.md' && f.message.includes('parse')),
    'unparseable frontmatter is an issue');
  assertTrue(fm.some((f) => f.severity === 'warning' && f.file === 'workspace-context/shared/plain.md'),
    'missing frontmatter is a warning');
  assertTrue(fm.some((f) => f.severity === 'warning' && f.file === 'workspace-context/shared/stale.md' && f.message.includes('stale')),
    'active and untouched past the staleness window is a warning');
  assertTrue(fm.some((f) => f.severity === 'info' && f.message.includes('1 lifecycle resolved file(s)') && f.message.includes('done.md')),
    'resolved lifecycles collapse into one info line naming the file (gh:190)');
  assertTrue(fm.some((f) => f.severity === 'warning' && f.file === 'workspace-context/shared/unsure.md' && f.message.includes('confidence')),
    'invalid confidence value is a warning');
  assertEq(fm.filter((f) => f.file.startsWith('work-sessions/')), [], 'a leftover session tracker gets no frontmatter findings');
  assertTrue(bySection(result, 'structure').some((f) => f.severity === 'info' && f.message.includes('old session model')),
    'the leftover session is reported once, in section 3');
  assertEq(result.summary.exitCode, 1, 'frontmatter issue exits 1');
  cleanup(root);
}

// 3b. section 1 with the Ulysses plugin installed: its skills live under
//     .claude/skills/ulysses/skills/ and count as installed skills, found by
//     CLAUDE.md's list like the workspace's own. The plugin folder itself is
//     no skill, and is never reported as an unlisted one.
{
  const installPluginSkill = (r, name) => {
    mkdirSync(join(r, '.claude', 'skills', 'ulysses', '.claude-plugin'), { recursive: true });
    writeFileSync(join(r, '.claude', 'skills', 'ulysses', '.claude-plugin', 'plugin.json'), '{"name":"ulysses"}\n');
    mkdirSync(join(r, '.claude', 'skills', 'ulysses', 'skills', name), { recursive: true });
    writeFileSync(join(r, '.claude', 'skills', 'ulysses', 'skills', name, 'SKILL.md'), '---\nname: ' + name + '\n---\n');
  };
  const skillsList = (r, entries) => {
    writeFileSync(join(r, 'CLAUDE.md'), `## Workspace: fixture\n\n## Skills\n${entries.map((e) => `- \`${e}\` — x`).join('\n')}\n`);
    writeCatalogs(r);
  };

  // Listed: nothing to report.
  const listed = makeWorkspace({}, (r) => {
    installPluginSkill(r, 'start-work');
    skillsList(r, ['/demo', '/start-work']);
  });
  assertEq(bySection(await audit(listed), 'cross-reference'), [], 'a plugin skill listed in CLAUDE.md reports nothing, and the plugin folder is not an unlisted skill');
  cleanup(listed);

  // Not listed: an issue, filed against the skill where the plugin keeps it.
  const unlisted = makeWorkspace({}, (r) => installPluginSkill(r, 'start-work'));
  assertEq(bySection(await audit(unlisted), 'cross-reference').map((f) => [f.severity, f.file, f.message]), [
    ['issue', '.claude/skills/ulysses/skills/start-work/SKILL.md',
      'skill /start-work is installed but not listed in CLAUDE.md — sessions cannot discover it'],
  ], 'a plugin skill missing from the list is an issue on its file under the plugin');
  cleanup(unlisted);

  // A listed name no location has: an issue on CLAUDE.md, naming both places
  // it looked.
  const ghost = makeWorkspace({}, (r) => {
    installPluginSkill(r, 'start-work');
    skillsList(r, ['/demo', '/start-work', '/ghost']);
  });
  assertEq(bySection(await audit(ghost), 'cross-reference').map((f) => [f.severity, f.message]), [
    ['issue', "CLAUDE.md lists /ghost but no skill of that name is installed under .claude/skills/ or the Ulysses plugin's skills/"],
  ], 'a listed skill that neither the workspace nor the plugin has is an issue');
  cleanup(ghost);

  // A workspace skill and a plugin skill under one name: one skill, found
  // once, listed once.
  const shared = makeWorkspace({}, (r) => {
    installPluginSkill(r, 'deploy');
    mkdirSync(join(r, '.claude', 'skills', 'deploy'), { recursive: true });
    writeFileSync(join(r, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\n---\n');
  });
  const sharedResult = await audit(shared);
  assertEq(bySection(sharedResult, 'cross-reference').map((f) => f.file), ['.claude/skills/deploy/SKILL.md'],
    'a name both the workspace and the plugin have is reported once, on the workspace\u0027s own skill');
  cleanup(shared);
}

// 4. section 3 — workspace.json and manifest structure
{
  // The directories every workspace has under .claude/ are rules and skills.
  // A workspace with no scripts directory of its own gets no warning: the
  // scripts, hooks and agents ship inside the Ulysses plugin, under skills/.
  const pluginOnly = makeWorkspace({}, (r) => rmSync(join(r, '.claude', 'scripts'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const result = await audit(pluginOnly);
  assertEq(bySection(result, 'structure'), [], 'a workspace with no .claude/scripts/ of its own has no structure finding');
  assertEq(result.summary.warnings, 0, 'and no warning');
  cleanup(pluginOnly);

  const noRules = makeWorkspace({}, (r) => rmSync(join(r, '.claude', 'rules'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  assertTrue(bySection(await audit(noRules), 'structure').some((f) => f.file === '.claude/rules'), 'a missing rules directory still warns');
  cleanup(noRules);
}
{
  const root = makeWorkspace({}, (r) => {
    writeFileSync(join(r, 'workspace.json'), '{ not json\n');
    writeCatalogs(r);
  });
  const result = await audit(root);
  const st = bySection(result, 'structure');
  assertTrue(st.some((f) => f.severity === 'issue' && f.file === 'workspace.json' && f.message.includes('parse')),
    'unparseable workspace.json is an issue');
  assertEq(result.summary.exitCode, 1, 'structure issue exits 1');
  cleanup(root);
}
{
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.repos['my-app'] = { remote: 'x', branch: 'main' };
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeCatalogs(r);
  });
  const result = await audit(root);
  const st = bySection(result, 'structure');
  assertTrue(st.some((f) => f.severity === 'warning' && f.file === 'workspace.json' && f.message.includes('my-app')),
    'uncloned manifest repo is a warning');
  assertEq(result.summary.exitCode, 0, 'structure warning alone exits 0');
  cleanup(root);
}

// 4b. section 3 — a stale workspace-context/locked/ directory. Older
//     scaffolds created it there, but canonical.md is built from
//     shared/locked/ only, so nothing reads it. Either state is one warning:
//     empty says it is a leftover and safe to delete; files are counted,
//     named and pointed at shared/locked/. The audit only reports — nothing
//     is deleted, moved or otherwise touched.
{
  // empty — what an old scaffold leaves behind
  const root = makeWorkspace({}, (r) => {
    mkdirSync(join(r, 'workspace-context', 'locked'), { recursive: true });
  });
  const result = await audit(root);
  const stale = bySection(result, 'structure').filter((f) => f.file === 'workspace-context/locked');
  assertEq(stale.length, 1, 'an empty stale locked/ is one structure finding');
  assertEq(stale[0]?.severity, 'warning', 'and only a warning');
  assertTrue(stale[0]?.message.includes('leftover from an old scaffold'), 'an empty one is called a leftover from an old scaffold');
  assertTrue(stale[0]?.message.includes('safe to delete'), 'and safe to delete');
  assertTrue(!stale[0]?.message.includes('never load'), 'the empty case makes no claim about files');
  assertEq(result.summary.warnings, 1, 'nothing else is warned about');
  assertEq(result.summary.exitCode, 0, 'a stale empty directory alone exits 0');
  assertTrue(renderReport(result).includes(
    '   ⚠ workspace-context/locked: is empty — a leftover from an old scaffold',
  ), 'the report renders it under workspace structure');
  assertTrue(existsSync(join(root, 'workspace-context', 'locked')), 'the audit deleted nothing');
  assertTrue(existsSync(join(root, 'workspace-context', 'shared', 'locked', 'truth.md')), 'shared/locked/ is untouched');
  cleanup(root);
}
{
  // only housekeeping files — still empty in every sense that matters
  const root = makeWorkspace({}, (r) => {
    mkdirSync(join(r, 'workspace-context', 'locked'), { recursive: true });
    writeFileSync(join(r, 'workspace-context', 'locked', '.gitkeep'), '');
    writeFileSync(join(r, 'workspace-context', 'locked', '.DS_Store'), '');
  });
  const result = await audit(root);
  const stale = bySection(result, 'structure').filter((f) => f.file === 'workspace-context/locked');
  assertTrue(stale[0]?.message.includes('is empty'), 'a locked/ of only .gitkeep and .DS_Store reads as empty');
  cleanup(root);
}
{
  // a file CLAUDE.local.md imports does load, for that user
  const root = makeWorkspace({}, (r) => {
    mkdirSync(join(r, 'workspace-context', 'locked'), { recursive: true });
    writeFileSync(join(r, 'workspace-context', 'locked', 'mine.md'), '---\ndescription: Mine.\n---\nLoaded locally.\n');
    writeFileSync(join(r, 'CLAUDE.local.md'), '@workspace-context/locked/mine.md\n');
  });
  const result = await audit(root);
  const stale = bySection(result, 'structure').filter((f) => f.file === 'workspace-context/locked');
  assertEq(stale.length, 0, 'a locked/ file imported from CLAUDE.local.md is not called never-loaded');
  cleanup(root);
}
{
  // holding files — one at the top, one a directory down: both are found
  const root = makeWorkspace({}, (r) => {
    mkdirSync(join(r, 'workspace-context', 'locked', 'archive'), { recursive: true });
    writeFileSync(join(r, 'workspace-context', 'locked', 'conventions.md'), '---\ndescription: Conventions.\n---\nNever loaded.\n');
    writeFileSync(join(r, 'workspace-context', 'locked', 'archive', 'old-notes.md'), '---\ndescription: Old notes.\n---\nNever loaded either.\n');
  });
  const result = await audit(root);
  const stale = bySection(result, 'structure').filter((f) => f.file === 'workspace-context/locked');
  assertEq(stale.length, 1, 'a stale locked/ holding files is one structure finding');
  assertEq(stale[0]?.severity, 'warning', 'files do not raise the severity');
  assertTrue(stale[0]?.message.includes('holds 2 file(s) that never load'), 'the count reaches files nested below the top level');
  assertTrue(stale[0]?.message.includes('conventions.md') && stale[0]?.message.includes('archive/old-notes.md'),
    'the files are named, nested ones by their path');
  assertTrue(stale[0]?.message.includes('workspace-context/shared/locked/'), 'the message points at the directory that is read');
  assertTrue(!stale[0]?.message.includes('safe to delete'), 'a directory with files is never called safe to delete');
  assertEq(result.summary.warnings, 1, 'nothing else is warned about');
  assertEq(result.summary.exitCode, 0, 'a stale directory with files alone exits 0');
  assertTrue(existsSync(join(root, 'workspace-context', 'locked', 'conventions.md'))
    && existsSync(join(root, 'workspace-context', 'locked', 'archive', 'old-notes.md')), 'nothing was moved or deleted');
  assertTrue(!existsSync(join(root, 'workspace-context', 'shared', 'locked', 'conventions.md')), 'nothing was moved into shared/locked/');
  cleanup(root);
}
{
  // many files — the list is capped at five names so the line stays readable
  const root = makeWorkspace({}, (r) => {
    mkdirSync(join(r, 'workspace-context', 'locked'), { recursive: true });
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) {
      writeFileSync(join(r, 'workspace-context', 'locked', `stale-${name}.md`), `---\ndescription: Stale ${name}.\n---\nNever loaded.\n`);
    }
  });
  const result = await audit(root);
  const stale = bySection(result, 'structure').filter((f) => f.file === 'workspace-context/locked');
  assertEq(stale.length, 1, 'seven files are still one finding');
  assertTrue(stale[0]?.message.includes('holds 7 file(s) that never load'), 'the count is complete');
  assertTrue(stale[0]?.message.includes('stale-a.md, stale-b.md, stale-c.md, stale-d.md, stale-e.md, …'), 'the first five are listed, then an ellipsis');
  assertTrue(!stale[0]?.message.includes('stale-f.md') && !stale[0]?.message.includes('stale-g.md'), 'the rest are not listed');
  cleanup(root);
}
{
  // workspaceContextDir is honored: the stale path is looked up under the
  // configured directory, and the advice points into it
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.workspace.workspaceContextDir = 'team-context';
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    mkdirSync(join(r, 'team-context', 'locked'), { recursive: true });
    writeFileSync(join(r, 'team-context', 'locked', 'note.md'), '---\ndescription: Note.\n---\nNever loaded.\n');
    // not the configured directory, so not what the check judges
    mkdirSync(join(r, 'workspace-context', 'locked'), { recursive: true });
  });
  const result = await audit(root);
  const stale = bySection(result, 'structure').filter((f) => f.message.includes('that never load'));
  assertEq(stale.map((f) => f.file), ['team-context/locked'], "only the configured directory's locked/ is reported");
  assertTrue(stale[0]?.message.includes('team-context/shared/locked/'), 'the advice points into the configured directory');
  assertEq(result.summary.warnings, 1, 'a custom workspace-context directory warns about nothing else');
  assertEq(result.summary.exitCode, 0, 'and exits 0');
  cleanup(root);
}
{
  // a regular file named locked is not a directory to judge
  const root = makeWorkspace({}, (r) => {
    writeFileSync(join(r, 'workspace-context', 'locked'), 'not a directory\n');
  });
  const result = await audit(root);
  assertTrue(!bySection(result, 'structure').some((f) => f.file === 'workspace-context/locked'), 'a file named locked raises no stale-directory finding');
  assertEq(result.summary.exitCode, 0, 'and the audit completes');
  cleanup(root);
}
{
  // a symlink is not a leftover — it may be a deliberate alias of
  // shared/locked/, whose files do load. Creating a directory symlink needs
  // elevated rights on Windows, so the case runs only elsewhere.
  if (process.platform !== 'win32') {
    const root = makeWorkspace({}, (r) => {
      symlinkSync(join(r, 'workspace-context', 'shared', 'locked'), join(r, 'workspace-context', 'locked'), 'dir');
    });
    const result = await audit(root);
    assertTrue(!bySection(result, 'structure').some((f) => f.file === 'workspace-context/locked'), 'a symlinked locked/ is not reported as stale');
    assertEq(result.summary.warnings, 0, 'and raises nothing else');
    assertTrue(existsSync(join(root, 'workspace-context', 'locked', 'truth.md')), 'the link still resolves afterwards');
    cleanup(root);
  }
}
{
  // a directory CLAUDE.md's import graph reaches is in use, not dead: its
  // files load through the import, so "never load" would be false and the
  // advice destructive. Nothing is reported, whether the import names the
  // directory or one file in it.
  for (const line of ['@workspace-context/locked/', '@workspace-context/locked/legacy.md']) {
    const root = makeWorkspace({}, (r) => {
      mkdirSync(join(r, 'workspace-context', 'locked'), { recursive: true });
      writeFileSync(join(r, 'workspace-context', 'locked', 'legacy.md'), '---\ndescription: Legacy.\n---\nLoaded by import.\n');
      writeFileSync(join(r, 'CLAUDE.md'), `## Skills\n- \`/demo\` — demonstrate\n\n${line}\n`);
    });
    const result = await audit(root);
    assertTrue(!bySection(result, 'structure').some((f) => f.file === 'workspace-context/locked'),
      `a locked/ that CLAUDE.md imports (${line}) is not reported`);
    assertEq(result.summary.exitCode, 0, `and the import is not dangling (${line})`);
    assertTrue(existsSync(join(root, 'workspace-context', 'locked', 'legacy.md')), 'its file is left where it is');
    cleanup(root);
  }
}

// 4c. section 3 — a malformed writeIdentity is an issue naming the problem
//     (gh:254); a well-formed one — a list of operations, or "all" — or none
//     says nothing.
{
  const withIdentity = (forge) => (r) => {
    const p = join(r, 'workspace.json');
    const cfg = JSON.parse(readFileSync(p, 'utf8'));
    cfg.workspace.forge = forge;
    writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n');
  };
  const bad = makeWorkspace({}, withIdentity({ type: 'github', writeIdentity: { tokenCommand: 'node mint.mjs' } }));
  const badFindings = bySection(await audit(bad), 'structure').filter((f) => f.message.includes('writeIdentity'));
  assertTrue(badFindings.length === 1 && badFindings[0].severity === 'issue'
    && badFindings[0].message.includes('every forge operation refuses'), 'a string tokenCommand is an issue');
  cleanup(bad);
  const good = makeWorkspace({}, withIdentity({ type: 'github', writeIdentity: { tokenCommand: ['node', 'mint.mjs'] } }));
  assertEq(bySection(await audit(good), 'structure').filter((f) => f.message.includes('writeIdentity')).length, 0,
    'a well-formed writeIdentity is quiet');
  cleanup(good);
  const all = makeWorkspace({}, withIdentity({ type: 'github', writeIdentity: { tokenCommand: ['node', 'mint.mjs'], operations: 'all' } }));
  assertEq(bySection(await audit(all), 'structure').filter((f) => f.message.includes('writeIdentity')).length, 0,
    'operations "all" is well-formed, so the audit says nothing about it');
  cleanup(all);
}

// 4d. section 3 — `account` names the gh account a workspace runs as
//     (gh:278). It is read where writeIdentity is, so what refuses at an
//     adapter is an issue here, naming the field. And because gh keeps one
//     active account per machine, it is compared with that one: a warning
//     when they differ, and one when the forge runs as an account while a
//     github-issues tracker has no identity of its own and so still runs as
//     the active account. gh's answer is injected (activeLoginFn).
{
  const setWorkspace = (workspace) => (r) => {
    const p = join(r, 'workspace.json');
    const cfg = JSON.parse(readFileSync(p, 'utf8'));
    Object.assign(cfg.workspace, workspace);
    writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n');
  };
  const structure = (result) => bySection(result, 'structure');
  const warnings = (result) => structure(result).filter((f) => f.severity === 'warning');
  const mismatch = (f) => f.message.startsWith("gh's active account is");

  for (const [workspace, wanted] of [
    [{ forge: { type: 'github', account: 'octo-work', writeIdentity: { tokenCommand: ['node', 'mint.mjs'] } } }, 'every forge operation refuses'],
    [{ forge: { type: 'github', account: '-x' } }, 'workspace.forge.account'],
    [{ tracker: { type: 'github-issues', account: 'octo-work', writeIdentity: { tokenCommand: ['node', 'mint.mjs'] } } }, 'every tracker operation refuses'],
    [{ forge: { type: 'gitlab', account: 'octo-work' } }, 'GitHub-only'],
    [{ tracker: { type: 'gitlab-issues', account: 'octo-work' } }, 'GitHub-only'],
  ]) {
    const root = makeWorkspace({}, setWorkspace(workspace));
    const result = await audit(root);
    const issues = structure(result).filter((f) => f.severity === 'issue' && f.message.includes('account'));
    assertTrue(issues.length === 1 && issues[0].file === 'workspace.json' && issues[0].message.includes(wanted),
      `an account that refuses is one issue on workspace.json: ${JSON.stringify(workspace)} → ${JSON.stringify(issues.map((f) => f.message))}`);
    assertEq(result.summary.exitCode, 1, 'and it fails the audit');
    cleanup(root);
  }

  // A block that refuses gets its issue and nothing else about accounts: its
  // account is no account the workspace runs as, so it is left out of the
  // comparison with gh's active account, and gh is not asked for it.
  for (const [why, workspace] of [
    ['an account on a GitLab forge', { forge: { type: 'gitlab', account: 'octo-work' } }],
    ['an account beside a writeIdentity, on the forge', { forge: { type: 'github', account: 'octo-work', writeIdentity: { tokenCommand: ['node', 'mint.mjs'] } } }],
    ['an account beside a writeIdentity, on the tracker', { tracker: { type: 'github-issues', account: 'octo-work', writeIdentity: { tokenCommand: ['node', 'mint.mjs'] } } }],
    ['an account on a GitLab forge, over a bare GitHub tracker', { forge: { type: 'gitlab', account: 'octo-work' }, tracker: { type: 'github-issues', repo: 'acme/tracker' } }],
  ]) {
    let asked = 0;
    const root = makeWorkspace({}, setWorkspace(workspace));
    const result = await audit(root, { activeLoginFn: () => { asked++; return 'octo-personal'; } });
    assertEq(structure(result).filter((f) => f.message.includes('account')).map((f) => f.severity), ['issue'],
      `${why}: the refusal is the one finding about accounts, with no warning beside it`);
    assertEq(warnings(result), [], `${why}: no mismatch and no tracker warning on top of it`);
    assertEq(asked, 0, `${why}: gh is not asked`);
    cleanup(root);
  }
  {
    let asked = 0;
    const root = makeWorkspace({}, setWorkspace({
      forge: { type: 'gitlab', account: 'octo-work' }, tracker: { type: 'github-issues', repo: 'acme/tracker', account: 'octo-bot' },
    }));
    const result = await audit(root, { activeLoginFn: () => { asked++; return 'octo-personal'; } });
    assertEq(warnings(result).map((f) => f.message), [
      "gh's active account is octo-personal; this workspace runs as octo-bot. "
        + "Ulysses uses octo-bot's token for its own calls and pushes, but a bare gh command here acts as octo-personal.",
    ], 'with one block refused, the sound one is compared on its own: the refused account is not named as one the workspace runs as');
    assertEq(asked, 1, 'gh is asked for the sound block');
    assertEq(result.summary.exitCode, 1, 'and the refusal still fails the audit');
    cleanup(root);
  }

  // Mismatch: gh's active account is none of the workspace's.
  {
    let asked = 0;
    const root = makeWorkspace({}, setWorkspace({
      forge: { type: 'github', account: 'octo-work' }, tracker: { type: 'github-issues', repo: 'acme/tracker', account: 'Octo-Bot' },
    }));
    const result = await audit(root, { activeLoginFn: () => { asked++; return 'octo-personal'; } });
    assertEq(warnings(result).map((f) => [f.file, f.message, f.fromUpdate]), [[
      'workspace.json',
      "gh's active account is octo-personal; this workspace runs as octo-work for its forge and as Octo-Bot for its tracker. "
        + "Ulysses uses their tokens for its own calls and pushes, but a bare gh command here acts as octo-personal.",
      undefined,
    ]], 'a mismatch is one warning on workspace.json naming every login');
    assertEq(asked, 1, "gh's active account is read once");
    assertEq(result.summary.exitCode, 0, 'a warning does not fail the audit');
    assertTrue(renderReport(result).includes('3. Workspace structure\n   ⚠ workspace.json: gh\'s active account is octo-personal;'),
      'the human report carries it under workspace structure');
    cleanup(root);
  }
  for (const [why, workspace, active] of [
    ['the active account is the workspace\'s, in another case', { forge: { type: 'github', account: 'octo-work' } }, () => 'Octo-Work'],
    ['the active account is one of the workspace\'s', { forge: { account: 'octo-work' }, tracker: { type: 'github-issues', account: 'octo-bot' } }, () => 'octo-bot'],
    ['no login can be read', { forge: { type: 'github', account: 'octo-work' } }, () => null],
  ]) {
    const root = makeWorkspace({}, setWorkspace(workspace));
    assertEq(warnings(await audit(root, { activeLoginFn: active })).filter(mismatch), [], `${why}: no mismatch`);
    cleanup(root);
  }
  {
    let asked = 0;
    const root = makeWorkspace();
    const result = await audit(root, { activeLoginFn: () => { asked++; return 'octo-personal'; } });
    assertEq(structure(result).filter((f) => f.message.includes('account')), [], 'no account set: nothing is said about one');
    assertEq(asked, 0, 'and gh is not asked');
    cleanup(root);
  }
  {
    const root = makeWorkspace({}, setWorkspace({ forge: { type: 'github', account: 'octo-work' } }));
    const result = await audit(root, { activeLoginFn: () => 'octo-personal', changed: ['workspace.json'] });
    assertEq(warnings(result).filter(mismatch).map((f) => f.fromUpdate), [undefined],
      'the mismatch is a fact about this machine, so it is never marked "(from this update)"');
    cleanup(root);
  }

  // Forge-only: the forge runs as an account, and a github-issues tracker
  // with no identity of its own still runs as the active account.
  {
    const root = makeWorkspace({}, setWorkspace({
      forge: { type: 'github', account: 'octo-work' }, tracker: { type: 'github-issues', repo: 'acme/tracker' },
    }));
    const result = await audit(root);
    assertEq(warnings(result).map((f) => [f.file, f.message]), [[
      'workspace.json',
      'workspace.forge.account is "octo-work" but the tracker has neither account nor writeIdentity, '
        + 'so its issue operations still run as gh\'s active account — set workspace.tracker.account '
        + 'to the account the tracker repo belongs to ("octo-work" when it is the same one)',
    ]], 'a forge account over a bare GitHub tracker is a warning carrying the fix');
    assertEq(result.summary.exitCode, 0, 'a warning does not fail the audit');
    cleanup(root);
  }
  for (const [why, tracker] of [
    ['the tracker has an account', { type: 'github-issues', repo: 'acme/tracker', account: 'octo-bot' }],
    ['the tracker has a writeIdentity', { type: 'github-issues', repo: 'acme/tracker', writeIdentity: { tokenCommand: ['node', 'mint.mjs'] } }],
    ['the tracker is GitLab\'s', { type: 'gitlab-issues', repo: 'acme/tracker' }],
    ['there is no tracker', null],
  ]) {
    const root = makeWorkspace({}, setWorkspace({ forge: { type: 'github', account: 'octo-work' }, tracker }));
    assertEq(warnings(await audit(root)), [], `${why}: quiet`);
    cleanup(root);
  }
  {
    const root = makeWorkspace({}, setWorkspace({ tracker: { type: 'github-issues', repo: 'acme/tracker' } }));
    assertEq(warnings(await audit(root)), [], 'no forge account: quiet');
    cleanup(root);
  }
}

// 4e. the roster hint (gh:278), reported under team identity: with no
//     account anywhere, a workspace.user whose roster entry holds a forge
//     login that is not gh's active account is told about
//     workspace.forge.account. It is info — one person may keep work and
//     everything else on two accounts, each right where it is — and it stays
//     silent whenever it has nothing to go on.
{
  const withTeam = (team, user, workspace = {}) => {
    const root = makeWorkspace({}, (r) => {
      const cfg = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
      Object.assign(cfg.workspace, { team, ...workspace });
      writeFileSync(join(r, 'workspace.json'), JSON.stringify(cfg, null, 2) + '\n');
      writeCatalogs(r);
    });
    // Machine-local, never committed.
    if (user !== null) writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ workspace: { user } }));
    return root;
  };
  const hints = (result) => result.issues.filter((f) => f.message.includes('workspace.forge.account'));
  const ALEX = { alex: { forge: 'alex-work', aliases: ['alexw'] } };

  {
    let asked = 0;
    const root = withTeam(ALEX, 'alexw');
    const result = await audit(root, { activeLoginFn: () => { asked++; return 'octo-personal'; } });
    assertEq(hints(result).map((f) => [f.section, f.severity, f.file, f.fromUpdate]), [['team', 'info', 'workspace.json', undefined]],
      'the hint is one info on workspace.json under team identity, never marked "(from this update)"');
    assertEq(hints(result).map((f) => f.message), [
      "gh's active account is octo-personal here, but the roster gives alex the forge login alex-work — "
        + 'when this workspace\'s repos belong to alex-work, set workspace.forge.account to "alex-work", '
        + 'so that its forge calls run as that account',
    ], 'it names the user\'s roster entry — reached through an alias — both logins, and the setting, for the forge alone with no GitHub tracker');
    assertEq(asked, 1, "gh's active account is read once");
    assertEq(result.summary.exitCode, 0, 'an info does not fail the audit');
    cleanup(root);
  }
  // The tracker sets its own identity, so with a github-issues tracker the
  // hint names its setting too — for a GitLab tracker, which takes no
  // account, it does not.
  {
    const root = withTeam(ALEX, 'alex', { tracker: { type: 'github-issues', repo: 'acme/tracker' } });
    const result = await audit(root, { activeLoginFn: () => 'octo-personal' });
    assertEq(hints(result).map((f) => f.message), [
      "gh's active account is octo-personal here, but the roster gives alex the forge login alex-work — "
        + 'when this workspace\'s repos belong to alex-work, set workspace.forge.account to "alex-work", '
        + 'and workspace.tracker.account to "alex-work" too when the tracker repo belongs to alex-work, '
        + 'so that its forge and issue calls run as that account',
    ], 'with a github-issues tracker the hint names workspace.tracker.account beside workspace.forge.account');
    cleanup(root);
  }
  {
    const root = withTeam({ alex: { forge: ['alex-work', 'alex-alt'] } }, 'alex', { tracker: { type: 'github-issues', repo: 'acme/tracker' } });
    const result = await audit(root, { activeLoginFn: () => 'octo-personal' });
    assertEq(hints(result).map((f) => f.message), [
      "gh's active account is octo-personal here, but the roster gives alex the forge logins alex-work, alex-alt — "
        + 'when this workspace\'s repos belong to one of them, set workspace.forge.account to it, '
        + 'and workspace.tracker.account to it too when the tracker repo belongs to one of them, '
        + 'so that its forge and issue calls run as that account',
    ], 'with several logins on the entry the hint offers the choice for both settings');
    cleanup(root);
  }
  {
    const root = withTeam(ALEX, 'alex', { tracker: { type: 'gitlab-issues', repo: 'acme/tracker' } });
    const hintsFound = (await audit(root, { activeLoginFn: () => 'octo-personal' })).issues.filter((f) => f.message.includes('workspace.forge.account'));
    assertEq(hintsFound.map((f) => f.message.includes('workspace.tracker.account')), [false],
      'a GitLab tracker takes no account, so its setting is not named');
    cleanup(root);
  }
  // identityFindings warns when the forge login belongs to another member.
  // The hint would say the same thing a second time, so when that warning is
  // reported the hint is not added.
  {
    const root = withTeam({ alex: { forge: 'alex-work' }, sam: { forge: 'sam-work' } }, 'alex');
    const result = await audit(root, {
      offline: false, fetchFn: CURRENT, forgeLoginFn: () => 'sam-work', activeLoginFn: () => 'sam-work',
    });
    assertTrue(bySection(result, 'team').some((f) => f.severity === 'warning' && f.message.includes('signed in to the forge as "sam-work"')),
      'this machine is reported as signed in as another member');
    assertEq(hints(result), [], 'so the roster hint, the same fact over again, is left out');
    cleanup(root);
  }
  {
    const root = withTeam({ alex: { forge: 'alex-work' }, sam: { forge: 'sam-work' } }, 'alex');
    const result = await audit(root, {
      offline: false, fetchFn: CURRENT, forgeLoginFn: () => 'octo-personal', activeLoginFn: () => 'octo-personal',
    });
    assertTrue(!bySection(result, 'team').some((f) => f.message.includes('signed in to the forge')),
      'control: a forge login that is nobody\'s on the roster is no other member\'s, and is not reported as one');
    assertEq(hints(result).map((f) => f.severity), ['info'], 'and then the hint is given');
    cleanup(root);
  }
  {
    // --offline does not read the forge login, so no warning says the
    // machine is signed in as another member: nothing has been reported that
    // the hint would repeat, and it stands on its own.
    const root = withTeam({ alex: { forge: 'alex-work' }, sam: { forge: 'sam-work' } }, 'alex');
    const result = await audit(root, { activeLoginFn: () => 'sam-work' });
    assertTrue(!bySection(result, 'team').some((f) => f.message.includes('signed in to the forge')),
      'offline, the other-member warning is not reported');
    assertEq(hints(result).map((f) => f.severity), ['info'], 'so the hint is not held back for repeating it');
    cleanup(root);
  }
  // Each quiet case with the logins it needs: gh is asked only where there
  // is something to compare its answer with — a workspace with an account
  // (the mismatch check), or a roster entry that holds a login.
  for (const [why, build] of [
    ['an account is set on the forge', () => [withTeam(ALEX, 'alex', { forge: { type: 'github', account: 'alex-work' } }), () => 'octo-personal', 1]],
    ['an account is set on the tracker alone', () => [withTeam(ALEX, 'alex', { tracker: { type: 'github-issues', repo: 'acme/tracker', account: 'alex-work' } }), () => 'octo-personal', 1]],
    ['there is no roster', () => [withTeam(undefined, 'alex'), () => 'octo-personal', 0]],
    ['workspace.user is not set', () => [withTeam(ALEX, null), () => 'octo-personal', 0]],
    ['workspace.user is not in the roster', () => [withTeam(ALEX, 'sam'), () => 'octo-personal', 0]],
    ['the roster entry holds no forge login', () => [withTeam({ alex: { gitEmails: ['alex@example.com'] } }, 'alex'), () => 'octo-personal', 0]],
    ['the roster login is the active account, in another case', () => [withTeam(ALEX, 'alex'), () => 'Alex-Work', 1]],
    ['the roster lists the active account among its logins', () => [withTeam({ alex: { forge: ['alex-work', 'octo-personal'] } }, 'alex'), () => 'octo-personal', 1]],
    ['no login can be read', () => [withTeam(ALEX, 'alex'), () => null, 1]],
    ['the forge has a writeIdentity', () => [withTeam(ALEX, 'alex', { forge: { type: 'github', writeIdentity: { tokenCommand: ['node', 'mint.mjs'], operations: 'all' } } }), () => 'octo-personal', 0]],
    ['the tracker has a writeIdentity', () => [withTeam(ALEX, 'alex', { tracker: { type: 'github-issues', repo: 'acme/tracker', writeIdentity: { tokenCommand: ['node', 'mint.mjs'] } } }), () => 'octo-personal', 0]],
    ['the forge is switched off', () => [withTeam(ALEX, 'alex', { forge: false }), () => 'octo-personal', 0]],
    ['the forge is GitLab\'s', () => [withTeam(ALEX, 'alex', { forge: { type: 'gitlab', host: 'gitlab.example.com' } }), () => 'octo-personal', 0]],
    ['the forge names a self-managed GitLab host and no type', () => [withTeam(ALEX, 'alex', { forge: { host: 'gitlab.example.com' } }), () => 'octo-personal', 0]],
  ]) {
    const [root, answer, wantedAsks] = build();
    let asked = 0;
    const result = await audit(root, { activeLoginFn: () => { asked++; return answer(); } });
    assertEq(hints(result), [], `${why}: no roster hint`);
    assertEq(asked, wantedAsks, `${why}: gh is asked ${wantedAsks} time(s)`);
    cleanup(root);
  }
  // A GitHub forge with no type — the common shape — still gets the hint
  // over a GitLab tracker: only the forge's own setting is GitHub's.
  {
    const root = withTeam(ALEX, 'alex', { forge: {}, tracker: { type: 'gitlab-issues', repo: 'acme/tracker' } });
    let asked = 0;
    const result = await audit(root, { activeLoginFn: () => { asked++; return 'octo-personal'; } });
    assertEq(hints(result).map((f) => f.severity), ['info'], 'an untyped forge block is not a GitLab host');
    assertEq(asked, 1, 'and gh is asked');
    cleanup(root);
  }
}

// 5. section 4 — git state
{
  const root = makeWorkspace({ git: false });
  const result = await audit(root);
  const g = bySection(result, 'git');
  assertTrue(g.some((f) => f.severity === 'info' && f.message.includes('not a git repository')),
    'non-repo workspace reports info and skips git checks');
  assertEq(result.summary.exitCode, 0, 'non-repo workspace still exits 0 when otherwise clean');
  cleanup(root);
}
{
  const root = makeWorkspace();
  git(root, ['checkout', '-b', 'feature/detour']);
  writeFileSync(join(root, '.claude', 'rules', 'keep.md'), 'Be tidy. (edited)\n');
  writeFileSync(join(root, 'stray.txt'), 'untracked\n');
  const result = await audit(root);
  const g = bySection(result, 'git');
  assertTrue(g.some((f) => f.severity === 'warning' && f.message.includes("on branch 'feature/detour'")),
    'launcher off its default branch is a warning');
  assertTrue(g.some((f) => f.severity === 'warning' && f.message.includes('uncommitted') && f.message.includes('.claude/rules/keep.md')),
    'modified tracked file is a warning naming the file');
  assertTrue(g.some((f) => f.severity === 'info' && f.message.includes('untracked')),
    'untracked path is info');
  assertEq(result.summary.exitCode, 0, 'git findings are warnings/infos, exit 0');
  cleanup(root);
}

// 5b. section 4 — repos.{repo}.branch against the clone's origin/HEAD (gh:255)
{
  const root = makeWorkspace();
  const bare = mkdtempSync(join(tmpdir(), 'audit-origin-'));
  const app = join(root, 'repos', 'app');
  mkdirSync(app, { recursive: true });
  git(bare, ['init', '-q', '--bare', '-b', 'trunk']);
  git(app, ['init', '-q', '-b', 'trunk']);
  git(app, ['config', 'user.email', 'fixture@example.com']);
  git(app, ['config', 'user.name', 'Fixture']);
  writeFileSync(join(app, 'README.md'), '# app\n');
  git(app, ['add', '-A']);
  git(app, ['commit', '-q', '-m', 'init']);
  git(app, ['remote', 'add', 'origin', bare]);
  git(app, ['push', '-q', 'origin', 'trunk']);
  git(app, ['remote', 'set-head', 'origin', 'trunk']);
  const setRepos = (repos) => writeFileSync(join(root, 'workspace.json'), JSON.stringify({
    workspace: { name: 'fixture', templateVersion: '0.1.0', alwaysLoadedBudgetBytes: 65536 },
    repos,
  }, null, 2) + '\n');
  const drift = async () => bySection(await audit(root), 'git')
    .filter((f) => f.message.startsWith('repos.app.branch'));

  setRepos({ app: { branch: 'main' } });
  const stale = await drift();
  assertEq(stale.length, 1, 'a configured branch that differs from origin HEAD is reported');
  assertTrue(stale[0].severity === 'info' && stale[0].file === 'workspace.json'
    && stale[0].message.includes("'main'") && stale[0].message.includes("'trunk'"),
    'the finding is info (an integration branch can be deliberate), names both branches and points at workspace.json');

  setRepos({ app: { branch: 'trunk' } });
  assertEq((await drift()).length, 0, 'a configured branch equal to origin HEAD is quiet');
  setRepos({ app: {} });
  assertEq((await drift()).length, 0, 'an unset branch follows origin HEAD and is quiet');
  setRepos({ app: { branch: 'main' } });
  git(app, ['remote', 'set-head', 'origin', '-d']);
  assertEq((await drift()).length, 0, 'no origin HEAD means nothing to compare against');
  cleanup(root);
  cleanup(bare);
}

// 6. section 5 — auto-file drift. Canonical is the rule at
//    .claude/rules/canonical.md (gh:315): one edited by hand keeps its
//    header, so it is stale, as the file under workspace-context/ once was.
{
  const root = makeWorkspace({}, (r) => {
    staleCanonical(r);
    rmSync(join(r, 'workspace-context', 'index.md'));
  });
  const result = await audit(root);
  const af = bySection(result, 'auto-files');
  assertTrue(af.some((f) => f.severity === 'issue' && f.file === RULE && f.message.includes('stale')),
    'stale canonical.md is an issue, on the rule');
  assertTrue(af.some((f) => f.severity === 'issue' && f.file === 'workspace-context/index.md' && f.message.includes('missing')),
    'missing index.md is an issue');
  assertEq(result.summary.exitCode, 1, 'auto-file drift exits 1');
  cleanup(root);
}
{
  // A gitignored per-user index is regenerable per machine: absent is info.
  const root = makeWorkspace({}, (r) => {
    mkdirSync(join(r, 'workspace-context', 'team-member', 'alice'), { recursive: true });
    writeFileSync(
      join(r, 'workspace-context', 'team-member', 'alice', 'research_x.md'),
      '---\ndescription: Alice research.\ntype: research\nauthor: alice\nupdated: 2026-09-30\n---\nNotes.\n',
    );
    writeFileSync(join(r, '.gitignore'), 'workspace-context/team-member/alice/index.md\n');
    writeCatalogs(r);
    rmSync(join(r, 'workspace-context', 'team-member', 'alice', 'index.md'));
  });
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'alice']);
  const result = await audit(root);
  const af = bySection(result, 'auto-files');
  assertTrue(af.some((f) => f.severity === 'info' && f.file === 'workspace-context/team-member/alice/index.md'),
    'missing gitignored per-user index is info, not issue');
  assertEq(result.summary.exitCode, 0, 'regenerable absence exits 0');
  cleanup(root);
}
{
  // Over-budget canonical after regeneration: warning with the excess named.
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.workspace.canonicalBudgetBytes = 64;
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeFileSync(
      join(r, 'workspace-context', 'shared', 'locked', 'truth.md'),
      '---\ndescription: A locked truth.\npriority: critical\n---\n' + 'truth '.repeat(100) + '\n',
    );
    writeCatalogs(r);
  });
  const result = await audit(root);
  const af = bySection(result, 'auto-files');
  assertTrue(af.some((f) => f.severity === 'warning' && f.file === RULE && f.message.includes('exceeds')),
    'over-budget canonical is a warning, on the rule');
  assertEq(result.summary.canonical.status, 'over-budget', 'summary carries the canonical status');
  assertEq(result.summary.exitCode, 0, 'over-budget canonical alone exits 0');
  cleanup(root);
}

// 6b. section 5 — where canonical stands (gh:315). The builder writes
//     canonical as a rule and deletes the copy it once left under
//     workspace-context/. A generated copy still there is an issue: the rule
//     is what loads canonical now, so the copy is a second loading wherever
//     CLAUDE.md still imports it. A file of the workspace's own at either
//     path is an issue on its own path, and is never also reported missing or
//     stale. Each has its clean counterpart.
{
  // A generated copy at the old path: the finding says where canonical is
  // generated now, what the copy costs, and what moves it on.
  const root = makeWorkspace({}, (r) => {
    writeFileSync(oldCanonicalPath(r), EARLY_CANONICAL);
  });
  const result = await audit(root);
  const leftover = bySection(result, 'auto-files').filter((f) => f.file === OLD_CANONICAL);
  assertEq(leftover.length, 1, 'one finding on the old path');
  assertEq(leftover.map((f) => f.severity), ['issue'], 'and an issue: canonical would load twice');
  const leftoverText = leftover.map((f) => f.message).join('\n');
  for (const part of [RULE, 'loads a second time', 'build-workspace-context.mjs --write']) {
    assertTrue(leftoverText.includes(part), `the finding says "${part}"`);
  }
  assertEq(result.summary.exitCode, 1, 'a leftover copy exits 1');
  cleanup(root);

  // Clean: no copy at the old path, nothing in the way, the rule current.
  const clean = makeWorkspace();
  assertEq(bySection(await audit(clean), 'auto-files'), [], 'a workspace on the rule alone has nothing to report in section 5');
  cleanup(clean);

  // A rule of the workspace's own at the rule's path.
  const ours = makeWorkspace({}, (r) => {
    writeFileSync(rulePath(r), '# Canonical\n\nOur own rules, by hand.\n');
  });
  const oursResult = await audit(ours);
  const inTheWay = bySection(oursResult, 'auto-files');
  assertEq(inTheWay.map((f) => [f.severity, f.file]), [['issue', RULE]],
    'one issue on the rule path — and nothing calls the rule missing or stale');
  const inTheWayText = inTheWay.map((f) => f.message).join('\n');
  for (const part of ['the workspace\u0027s own file', 'rename it', 'build-workspace-context.mjs --write']) {
    assertTrue(inTheWayText.includes(part), `the finding says "${part}"`);
  }
  assertEq(oursResult.summary.exitCode, 1, 'a file in the way exits 1');
  cleanup(ours);

  // The same rule with the generated copy still at the old path, where the
  // builder leaves it: that copy is what loads canonical, so it is not
  // reported as a second loading, nor --write offered as its cure.
  const oursAndOld = makeWorkspace({}, (r) => {
    writeFileSync(rulePath(r), '# Canonical\n\nOur own rules, by hand.\n');
    writeFileSync(oldCanonicalPath(r), EARLY_CANONICAL);
  });
  assertEq(bySection(await audit(oursAndOld), 'auto-files').map((f) => [f.severity, f.file]), [['issue', RULE]],
    'only the rule in the way is reported while the old copy still loads canonical');
  cleanup(oursAndOld);

  // A hand-written file at the old path.
  const written = makeWorkspace({}, (r) => {
    writeFileSync(oldCanonicalPath(r), 'Our own notes on what is canonical here.\n');
  });
  const writtenResult = await audit(written);
  const handWritten = bySection(writtenResult, 'auto-files');
  assertEq(handWritten.map((f) => [f.severity, f.file]), [['issue', OLD_CANONICAL]],
    'one issue on the old path; the current rule is left out of it');
  const handWrittenText = handWritten.map((f) => f.message).join('\n');
  for (const part of ['hand-written file', 'move it, or delete it', 'build-workspace-context.mjs --write']) {
    assertTrue(handWrittenText.includes(part), `the finding says "${part}"`);
  }
  assertEq(writtenResult.summary.exitCode, 1, 'and it exits 1');
  cleanup(written);
}

// 6c. The budget findings name the rule (gh:315), each with a clean
//     counterpart: the info when canonical fits its budget only by trimming
//     or stubbing reference files, and nothing at all when the budget is off
//     or met in full.
{
  const withBudget = async (budgetBytes, files) => {
    const root = makeWorkspace({}, (r) => {
      const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
      config.workspace.canonicalBudgetBytes = budgetBytes;
      writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
      for (const [name, text] of Object.entries(files)) {
        writeFileSync(join(r, 'workspace-context', 'shared', 'locked', name), text);
      }
      writeCatalogs(r);
    });
    const result = await audit(root);
    cleanup(root);
    return result;
  };
  const TRIMMABLE = [
    '---', 'description: A reference.', 'priority: reference', '---', '',
    'Keep this summary.', '',
    '<!-- canonical:trim -->', 'X'.repeat(2000), '<!-- canonical:end-trim -->', '',
  ].join('\n');

  const trimmed = await withBudget(1000, { 'reference.md': TRIMMABLE });
  assertEq(trimmed.summary.canonical.status, 'trimmed', 'the fixture fits its budget by trimming');
  assertEq(bySection(trimmed, 'auto-files').map((f) => [f.severity, f.file, f.message]), [[
    'info', RULE, 'canonical fits its budget with 1 trimmed and 0 stubbed reference file(s)',
  ]], 'one info on the rule says how canonical fits');
  assertEq(trimmed.summary.exitCode, 0, 'and it exits 0');

  for (const budget of [null, 40960]) {
    const met = await withBudget(budget, { 'reference.md': TRIMMABLE });
    assertEq(met.summary.canonical.status, 'ok', `budget ${budget}: canonical ships in full`);
    assertEq(bySection(met, 'auto-files'), [], `budget ${budget}: no budget finding`);
  }
}

// 7. section 6 — always-loaded budget
{
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.workspace.alwaysLoadedBudgetBytes = 10;
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeCatalogs(r);
  });
  const result = await audit(root);
  const b = bySection(result, 'budget');
  assertTrue(b.some((f) => f.severity === 'warning' && f.message.includes('always-loaded') && f.message.includes('contributors')),
    'over-budget context is a warning naming contributors');
  assertTrue(result.summary.alwaysLoaded.overBudget, 'summary flags overBudget');
  assertEq(result.summary.exitCode, 0, 'budget warning alone exits 0');
  cleanup(root);
}

// 8. section 7 — freshness outcomes
{
  const neverFetch = async () => { throw new Error('network must not be touched'); };
  const root = makeWorkspace();
  const result = await audit(root, { offline: true, fetchFn: neverFetch });
  assertEq(bySection(result, 'freshness'), [], '--offline emits no freshness finding');
  assertEq(result.summary.freshness, { status: 'skipped', reason: 'offline' }, 'summary records the skip');
  cleanup(root);
}
{
  const root = makeWorkspace();
  const result = await audit(root, {
    offline: false,
    fetchFn: async () => ({ ok: true, json: async () => ({ latest: '0.9.0' }) }),
  });
  assertTrue(bySection(result, 'freshness').some((f) => f.severity === 'warning' && f.message.includes('0.9.0')),
    'outdated template is a warning naming the version');
  assertTrue(bySection(result, 'freshness').some((f) => f.severity === 'warning' && f.message.includes('npx @ulysses-ai/create-workspace@0.9.0 --upgrade')),
    'outdated warning pins the command to the version it named');
  assertTrue(existsSync(join(root, 'local-only-template-freshness.md')), 'outdated result writes the banner, as /maintenance always has');
  assertTrue(readFileSync(join(root, 'local-only-template-freshness.md'), 'utf8').includes('npx @ulysses-ai/create-workspace@0.9.0 --upgrade'),
    'the banner the audit writes carries the same pinned command');
  cleanup(root);
}
{
  const root = makeWorkspace();
  const result = await audit(root, {
    offline: false,
    fetchFn: async () => { throw new Error('offline'); },
  });
  assertTrue(bySection(result, 'freshness').some((f) => f.severity === 'warning' && f.message.includes('npm registry')),
    'unreachable registry is a warning');
  assertEq(result.summary.freshness.status, 'unknown', 'summary records unknown');
  cleanup(root);
}
{
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.workspace.templateVersion = '0.0.0';
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeCatalogs(r);
  });
  const result = await audit(root, { offline: false, fetchFn: async () => { throw new Error('must not fetch'); } });
  assertTrue(bySection(result, 'freshness').some((f) => f.severity === 'info' && f.message.includes('not initialized')),
    'uninitialized workspace freshness is info');
  cleanup(root);
}
// A workspace on the newest beta with 1.0.0 in release candidate: current, the
// rc offered as info, the banner left alone
{
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.workspace.templateVersion = '0.26.0-beta.0';
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeCatalogs(r);
  });
  const result = await audit(root, {
    offline: false,
    fetchFn: async () => ({ ok: true, json: async () => ({ latest: '0.25.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.0' }) }),
  });
  const found = bySection(result, 'freshness');
  assertEq(found.length, 1, 'a release candidate is the section\'s one finding');
  assertTrue(found[0].severity === 'info', 'a release candidate is info, not a warning');
  assertTrue(found[0].message.includes('is up to date'), 'the finding says the template is current, standing in for the ✓ line');
  assertTrue(found[0].message.includes('release candidate v1.0.0-rc.0 is available'), 'the finding calls the rc a release candidate');
  assertTrue(found[0].message.includes('npx @ulysses-ai/create-workspace@1.0.0-rc.0 --upgrade'),
    'the command is pinned to the release candidate');
  assertTrue(!found[0].message.includes('create-workspace --upgrade'), 'the command is not the bare npx that installs latest');
  assertEq(result.summary.warnings, 0, 'a current workspace raises no warning');
  assertEq(result.summary.exitCode, 0, 'info alone exits 0');
  assertEq(result.summary.freshness.status, 'current', 'summary records the workspace as current');
  assertEq(result.summary.freshness.prerelease, '1.0.0-rc.0', 'summary carries the release candidate');
  assertTrue(!existsSync(join(root, 'local-only-template-freshness.md')), 'no banner for a current workspace');
  const report = renderReport(result);
  assertTrue(report.includes('release candidate v1.0.0-rc.0 is available'), 'the report carries the offer');
  assertTrue(!report.includes('Template is up to date (v'), 'the info line takes the place of the ✓ line');
  cleanup(root);
}
// The same current workspace: the offer is never "(from this update)", which
// workspace.json lands on the changed list of every update
{
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.workspace.templateVersion = '0.26.0-beta.0';
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeCatalogs(r);
  });
  const result = await audit(root, {
    offline: false,
    changed: ['workspace.json'],
    fetchFn: async () => ({ ok: true, json: async () => ({ latest: '0.25.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.0' }) }),
  });
  const found = bySection(result, 'freshness');
  assertEq(found.length, 1, 'still the section\'s one finding');
  assertTrue(found[0].fromUpdate === undefined, 'a release candidate is not attributed to the update');
  assertTrue(!renderReport(result).includes('(from this update)'), 'the report does not tag the offer with the update');
  cleanup(root);
}
// A stable workspace with a newer beta: the beta is offered the same way, as a
// pre-release
{
  const root = makeWorkspace();
  const result = await audit(root, {
    offline: false,
    fetchFn: async () => ({ ok: true, json: async () => ({ latest: '0.1.0', beta: '0.2.0-beta.1' }) }),
  });
  const found = bySection(result, 'freshness');
  assertEq(found.length, 1, 'a newer beta is the section\'s one finding');
  assertTrue(found[0].severity === 'info', 'a newer beta is info, not a warning');
  assertTrue(found[0].message.includes('pre-release v0.2.0-beta.1 is available'), 'the finding calls the beta a pre-release');
  assertTrue(found[0].message.includes('npx @ulysses-ai/create-workspace@0.2.0-beta.1 --upgrade'),
    'the command is pinned to the beta');
  assertEq(result.summary.freshness.status, 'current', 'a newer beta leaves a stable workspace current');
  cleanup(root);
}
// A stale rc tag, below the beta tag the workspace is on: nothing offered
{
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.workspace.templateVersion = '0.26.0-beta.0';
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeCatalogs(r);
  });
  const result = await audit(root, {
    offline: false,
    fetchFn: async () => ({ ok: true, json: async () => ({ latest: '0.25.0-beta.0', beta: '0.26.0-beta.0', rc: '0.25.0-rc.0' }) }),
  });
  assertEq(bySection(result, 'freshness'), [], 'an rc below the beta tag raises no finding');
  assertEq(result.summary.freshness.prerelease, null, 'summary records no prerelease');
  assertTrue(renderReport(result).includes('Template is up to date (v0.26.0-beta.0)'), 'the ✓ line stands as before');
  cleanup(root);
}
// A workspace behind the beta tag while an rc is out: the warning names the
// beta tag, and the rc is not offered beside it
{
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.workspace.templateVersion = '0.25.0-beta.0';
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeCatalogs(r);
  });
  const result = await audit(root, {
    offline: false,
    fetchFn: async () => ({ ok: true, json: async () => ({ latest: '0.25.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.0' }) }),
  });
  const found = bySection(result, 'freshness');
  assertEq(found.length, 1, 'the outdated warning is the section\'s one finding');
  assertTrue(found[0].severity === 'warning' && found[0].message.includes('npx @ulysses-ai/create-workspace@0.26.0-beta.0 --upgrade'),
    'the warning is pinned to the beta tag, not to the rc');
  assertEq(result.summary.freshness.status, 'outdated', 'summary records the workspace as outdated against beta');
  cleanup(root);
}

// 9. --changed marking (unit level)
{
  const root = makeWorkspace({}, (r) => {
    writeFileSync(
      join(r, 'CLAUDE.md'),
      '## Skills\n- `/demo` — demonstrate\n\n@workspace.json\n@workspace-context/gone.md\n',
    );
    writeCatalogs(r);
  });
  const marked = await audit(root, { changed: ['CLAUDE.md', '/abs/elsewhere'] });
  const dangling = marked.issues.find((f) => f.message.includes('workspace-context/gone.md'));
  assertTrue(dangling && dangling.fromUpdate === true, 'finding on a changed file is marked fromUpdate');
  const unmarked = await audit(root);
  const dangling2 = unmarked.issues.find((f) => f.message.includes('workspace-context/gone.md'));
  assertTrue(dangling2 && dangling2.fromUpdate === undefined, 'without --changed nothing is marked');
  cleanup(root);
}

// 9b. gh:190 audit-noise rules: a missing @local-only-* import stays ambient
//     info even when CLAUDE.md is on the --changed list (machine-local files
//     never materialize inside an update worktree), and many resolved
//     lifecycles collapse into one info line, not one per file.
{
  const root = makeWorkspace({}, (r) => {
    writeFileSync(
      join(r, 'CLAUDE.md'),
      '## Skills\n- `/demo` — demonstrate\n\n@workspace.json\n@local-only-template-freshness.md\n',
    );
    for (const name of ['a', 'b', 'c']) {
      writeFileSync(
        join(r, 'workspace-context', 'shared', `done-${name}.md`),
        '---\ndescription: Done.\nlifecycle: resolved\nupdated: 2026-09-01\n---\nDone.\n',
      );
    }
    writeCatalogs(r);
  });
  const result = await audit(root, { changed: ['CLAUDE.md'] });
  const localOnly = result.issues.find((f) => f.message.includes('local-only-template-freshness.md'));
  assertTrue(localOnly && localOnly.severity === 'info', 'missing local-only import is info');
  assertTrue(localOnly && localOnly.fromUpdate === undefined, 'missing local-only import is never "(from this update)"');
  const resolved = bySection(result, 'frontmatter').filter((f) => f.message.includes('lifecycle resolved'));
  assertEq(resolved.length, 1, 'three resolved files yield one collapsed info finding');
  assertTrue(resolved[0].message.includes('3 lifecycle resolved file(s)'), 'the collapsed info carries the count');
  assertEq(result.summary.infos > 0, true, 'summary still counts infos');
  cleanup(root);
}

// 10. renderReport — fromUpdate marker and clean budget line
{
  const root = makeWorkspace();
  const result = await audit(root, { changed: ['.claude/rules/keep.md'] });
  const text = renderReport(result);
  assertTrue(text.includes('Workspace audit —'), 'report has a header');
  assertTrue(text.includes('✓ Always-loaded context:'), 'clean run renders a budget OK line');
  assertTrue(text.endsWith('exit 0'), 'report ends with the exit summary');
  cleanup(root);
}
{
  const root = makeWorkspace({}, (r) => {
    staleCanonical(r);
  });
  const result = await audit(root, { changed: [RULE] });
  const text = renderReport(result);
  assertTrue(text.includes('is stale'), 'report renders the stale finding');
  assertTrue(text.includes('(from this update)'), 'report marks fromUpdate findings');
  cleanup(root);
}

// 11. CLI — exit codes, --json shape, --changed as list file and repeated flag
{
  const root = makeWorkspace();
  const r = spawnSync(process.execPath, [join(here, 'maintenance-audit.mjs'), '--root', root, '--offline'], { encoding: 'utf8' });
  assertEq(r.status, 0, `CLI exits 0 on a clean workspace (stderr: ${r.stderr.slice(0, 200)})`);
  assertTrue(r.stdout.includes('Workspace audit —'), 'CLI prints the human report by default');
  cleanup(root);
}
{
  const root = makeWorkspace({}, (r) => {
    staleCanonical(r);
  });
  const listFile = join(root, 'changed.txt');
  writeFileSync(listFile, `${RULE}\nCLAUDE.md\n`);
  const r = spawnSync(
    process.execPath,
    [join(here, 'maintenance-audit.mjs'), '--root', root, '--offline', '--json', '--changed', listFile],
    { encoding: 'utf8' },
  );
  assertEq(r.status, 1, 'CLI exits 1 when an issue-severity finding exists');
  const parsed = JSON.parse(r.stdout);
  assertTrue(Array.isArray(parsed.issues) && parsed.issues.length > 0, '--json has a non-empty issues array');
  assertTrue(parsed.issues.every((f) => 'section' in f && 'severity' in f && 'file' in f && 'message' in f),
    'each --json finding carries section/severity/file/message');
  const stale = parsed.issues.find((f) => f.message.includes('stale'));
  assertTrue(stale && stale.fromUpdate === true, '--changed list file marks matching findings');
  assertTrue(parsed.summary.exitCode === 1 && typeof parsed.summary.issues === 'number', 'summary carries counts and exit code');
  cleanup(root);
}
{
  const root = makeWorkspace({}, (r) => {
    mkdirSync(join(r, '.claude', 'skills', 'hidden'), { recursive: true });
    writeFileSync(join(r, '.claude', 'skills', 'hidden', 'SKILL.md'), '---\nname: hidden\ndescription: x.\n---\n');
    writeFileSync(
      join(r, 'CLAUDE.md'),
      '## Skills\n- `/demo` — demonstrate\n\n@workspace.json\n@workspace-context/gone.md\n',
    );
    writeCatalogs(r);
  });
  const r = spawnSync(
    process.execPath,
    [
      join(here, 'maintenance-audit.mjs'), '--root', root, '--offline', '--json',
      '--changed', 'CLAUDE.md', '--changed', 'workspace.json',
    ],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(r.stdout);
  const dangling = parsed.issues.find((f) => f.message.includes('workspace-context/gone.md'));
  assertTrue(dangling && dangling.fromUpdate === true, 'repeated --changed flags mark findings');
  const unlisted = parsed.issues.find((f) => f.file === '.claude/skills/hidden/SKILL.md');
  assertTrue(unlisted && unlisted.fromUpdate === undefined, 'non-changed findings stay unmarked');
  cleanup(root);
}
{
  const root = makeWorkspace();
  const r = spawnSync(
    process.execPath,
    [join(here, 'maintenance-audit.mjs'), '--root', root, '--offline', '--changed', 'no/such/path.md'],
    { encoding: 'utf8' },
  );
  assertEq(r.status, 0, 'a --changed value that is not a file is treated as one path, not an error');
  cleanup(root);
}

// 11b. CLI — an account on the real script, so gh's active account is read
//      through the default reader, under --offline too: `gh config get` is
//      no network read. gh's config directory is a fixture and no token is
//      in the environment, so the answer is the same on any machine that has
//      a gh: with an empty directory gh knows of no account, and there is no
//      mismatch to report — the tracker finding reads workspace.json alone,
//      and is. With another account in the directory it is reported; where
//      no gh reads the fixture, that half is skipped, not failed.
{
  const root = makeWorkspace({}, (r) => {
    const cfg = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    cfg.workspace.forge = { type: 'github', account: 'octo-work' };
    cfg.workspace.tracker = { type: 'github-issues', repo: 'acme/tracker' };
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(cfg, null, 2) + '\n');
  });
  const ghConfig = mkdtempSync(join(tmpdir(), 'audit-gh-config-'));
  const env = { ...process.env, GH_CONFIG_DIR: ghConfig };
  delete env.GH_TOKEN;
  delete env.GH_ENTERPRISE_TOKEN;
  const cli = () => {
    const r = spawnSync(process.execPath, [join(here, 'maintenance-audit.mjs'), '--root', root, '--offline', '--json'], { encoding: 'utf8', env });
    return { status: r.status, parsed: JSON.parse(r.stdout), stderr: r.stderr };
  };
  const mismatches = (parsed) => parsed.issues.filter((f) => f.message.startsWith("gh's active account is"));
  try {
    const signedOut = cli();
    assertEq(signedOut.status, 0, `CLI exits 0 on a workspace with an account (stderr: ${signedOut.stderr.slice(0, 200)})`);
    assertEq(mismatches(signedOut.parsed), [], 'gh names no account, so none is compared');
    assertTrue(signedOut.parsed.issues.some((f) => f.section === 'structure' && f.severity === 'warning' && f.message.includes('workspace.tracker.account')),
      'the tracker finding needs no gh, and is reported');

    writeFileSync(join(ghConfig, 'config.yml'), [
      'git_protocol: https',
      'hosts:',
      '    github.com:',
      '        git_protocol: https',
      '        user: octo-personal',
      '',
    ].join('\n'));
    const probe = spawnSync('gh', ['config', 'get', '-h', 'github.com', 'user'], { encoding: 'utf8', env, timeout: 5000 });
    if (probe.error || probe.status !== 0 || probe.stdout.trim() !== 'octo-personal') {
      console.log('  (skip: no gh here names octo-personal as github.com\'s active account from the fixture config)');
    } else {
      const signedIn = cli();
      assertEq(signedIn.status, 0, `CLI exits 0 on a mismatch — a warning (stderr: ${signedIn.stderr.slice(0, 200)})`);
      assertEq(mismatches(signedIn.parsed).map((f) => [f.section, f.severity, f.file, f.message]), [[
        'structure', 'warning', 'workspace.json',
        "gh's active account is octo-personal; this workspace runs as octo-work. "
          + "Ulysses uses octo-work's token for its own calls and pushes, but a bare gh command here acts as octo-personal.",
      ]], 'and gh naming another account is reported');
    }
  } finally {
    cleanup(root);
    rmSync(ghConfig, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 12. CLI from a payload-like nested location honors --root and never audits
//     its own directory. The payload carries the sibling scripts, lib/ helpers
//     and hooks/_utils.mjs the audit imports, so copy those alongside it.
{
  const root = makeWorkspace({}, (r) => {
    staleCanonical(r);
  });
  const payloadClaude = join(root, '.workspace-update', '.claude');
  const nestedScripts = join(payloadClaude, 'scripts');
  mkdirSync(nestedScripts, { recursive: true });
  // plugin-move.mjs comes along for template-baseline.mjs, which imports it.
  for (const f of ['maintenance-audit.mjs', 'context-footprint.mjs', 'build-workspace-context.mjs', 'template-baseline.mjs', 'template-modifications.mjs', 'plugin-move.mjs', 'write-identity.mjs', 'workspace-diagnostics.mjs']) {
    writeFileSync(join(nestedScripts, f), readFileSync(join(here, f), 'utf8'));
  }
  mkdirSync(join(payloadClaude, 'lib'), { recursive: true });
  for (const f of ['canonical-rule.mjs', 'freshness.mjs', 'registry-check.mjs', 'require-node.mjs', 'session-frontmatter.mjs', 'team-roster.mjs', 'usage.mjs']) {
    writeFileSync(join(payloadClaude, 'lib', f), readFileSync(join(here, '..', 'lib', f), 'utf8'));
  }
  mkdirSync(join(payloadClaude, 'hooks'), { recursive: true });
  for (const f of ['_utils.mjs', '_function-hooks.mjs']) {
    writeFileSync(join(payloadClaude, 'hooks', f), readFileSync(join(here, '..', 'hooks', f), 'utf8'));
  }
  const r = spawnSync(
    process.execPath,
    [join(nestedScripts, 'maintenance-audit.mjs'), '--root', root, '--offline'],
    { cwd: tmpdir(), encoding: 'utf8' },
  );
  assertEq(r.status, 1, `nested payload copy exits on the --root workspace's findings (stderr: ${r.stderr.slice(0, 200)})`);
  assertTrue(r.stdout.includes('canonical.md is stale'), 'nested copy audits the workspace, not the payload');
  cleanup(root);
}

// 13. parseArgs rejects unknown flags
{
  let threw = null;
  try { parseArgs(['node', 'x', '--wat']); } catch (e) { threw = e; }
  assertTrue(threw !== null && threw.message.includes('--wat'), 'unknown argument throws');
}

// 14. a tracker-shaped file inside workspace-context is audited once, as the
//     context file it is. Section 2 has one walk root now — it no longer
//     appends session trackers — so a sessions dir nested in the context
//     tree is reached by the context walk alone.
{
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.workspace.workSessionsDir = 'workspace-context/work-sessions';
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    mkdirSync(join(r, 'workspace-context', 'work-sessions', 'demo', 'workspace'), { recursive: true });
    writeFileSync(
      join(r, 'workspace-context', 'work-sessions', 'demo', 'workspace', 'session.md'),
      '---\nname: demo\nstatus: active\nbranch: bugfix/gone\nupdated: 2026-09-30\n---\nWork.\n',
    );
    writeCatalogs(r);
  });
  const result = await audit(root);
  const dup = result.issues.filter(
    (f) => f.section === 'frontmatter' && f.message.includes('bugfix/gone'),
  );
  assertEq(dup.length, 1, 'the file is audited once: neither skipped as a tracker nor reported twice');
  assertEq(dup[0]?.file, 'workspace-context/work-sessions/demo/workspace/session.md', 'and reported under its path in the context tree');
  cleanup(root);
}

// 15. historical material is not audited: .indexignore-excluded paths and
//     archive/ directories hold release history whose branches are gone by
//     design; live files keep their findings.
{
  const root = makeWorkspace({}, (r) => {
    writeFileSync(join(r, 'workspace-context', '.indexignore'), 'scaffolder-release-history/\nrelease-notes/\n');
    const hist = (p) => {
      mkdirSync(join(r, dirname(p)), { recursive: true });
      writeFileSync(
        join(r, p),
        '---\ndescription: History.\nlifecycle: active\nbranch: bugfix/gone\nupdated: 2026-09-01\n---\nOld.\n',
      );
    };
    hist('workspace-context/scaffolder-release-history/archive/v0.1.0/notes-abc.md');
    hist('workspace-context/shared/archive/old-notes.md');
    // A frontmatter-less file inside another ignored path.
    mkdirSync(join(r, 'workspace-context', 'release-notes', 'v0.2.0'), { recursive: true });
    writeFileSync(join(r, 'workspace-context', 'release-notes', 'v0.2.0', 'notes-def.md'), 'no frontmatter at all\n');
    // A live file still flags the same branch and staleness.
    writeFileSync(
      join(r, 'workspace-context', 'shared', 'live.md'),
      '---\ndescription: Live.\nlifecycle: active\nbranch: bugfix/gone\nupdated: 2026-09-01\n---\nNow.\n',
    );
    writeCatalogs(r);
  });
  const result = await audit(root);
  const fm = bySection(result, 'frontmatter');
  assertEq(
    fm.filter((f) => f.message.includes('bugfix/gone')).map((f) => f.file),
    ['workspace-context/shared/live.md'],
    'branch-gone flags only the live file; .indexignore and archive/ paths are skipped',
  );
  assertTrue(
    !fm.some((f) => f.file.includes('release-notes')),
    'a frontmatter-less file inside an ignored path raises no warning',
  );
  assertTrue(
    fm.some((f) => f.file === 'workspace-context/shared/live.md' && f.message.includes('stale')),
    'live stale candidates are still flagged',
  );
  cleanup(root);
}

// 15b. closed-out lifecycles skip the branch check (the branch was deleted
//      at completion) but keep the resolved info; unlabeled files stay live.
{
  const root = makeWorkspace({}, (r) => {
    writeFileSync(
      join(r, 'workspace-context', 'shared', 'done.md'),
      '---\ndescription: Done.\nlifecycle: resolved\nbranch: bugfix/gone\nupdated: 2026-09-01\n---\nDone.\n',
    );
    writeCatalogs(r);
  });
  const result = await audit(root);
  const fm = bySection(result, 'frontmatter');
  assertTrue(
    !fm.some((f) => f.file === 'workspace-context/shared/done.md' && f.message.includes('no longer exists')),
    'resolved lifecycle does not flag its (deleted) branch',
  );
  assertTrue(
    fm.some((f) => f.severity === 'info' && f.message.includes('1 lifecycle resolved file(s)')),
    'resolved lifecycle still reports its one collapsed info',
  );
  cleanup(root);
}

// 16. cross-reference: only list entries are skill references — a `/name`
//     inside prose (the /goal-driven-work line mentioning the built-in
//     /goal) is not a claim, and built-ins never count even as entries.
{
  const root = makeWorkspace({}, (r) => {
    writeFileSync(
      join(r, 'CLAUDE.md'),
      '## Skills\n'
        + '- `/demo [audit|cleanup]` — arg hints inside the backticks still list the skill\n'
        + '- `/goal-driven-work` — run multi-phase work under `/goal` (built-in)\n'
        + '- `/rename` — label chats (also a built-in, listed as an entry)\n'
        + '- `/ghost` — does not exist\n'
        + '\n@workspace.json\n',
    );
    writeCatalogs(r);
  });
  const result = await audit(root);
  const cross = bySection(result, 'cross-reference');
  assertTrue(
    cross.some((f) => f.severity === 'issue' && f.message.includes('/ghost')),
    'a genuine list entry with no installed skill is still flagged',
  );
  assertTrue(
    !cross.some((f) => f.message.includes('lists /goal but')),
    'prose mentions of built-ins (/goal) are not skill references',
  );
  assertTrue(
    !cross.some((f) => f.message.includes('/rename')),
    'a built-in listed as an entry (/rename) is exempt too',
  );
  assertTrue(
    !cross.some((f) => f.file === '.claude/skills/demo/SKILL.md'),
    'an installed skill listed with argument hints is fine',
  );
  cleanup(root);
}

// 17. renderReport collapses a severity group past 5 findings into one
//     summary line with the count, first 3 files, and a --json pointer.
{
  const root = makeWorkspace({}, (r) => {
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) {
      writeFileSync(
        join(r, 'workspace-context', 'shared', `old-${name}.md`),
        `---\ndescription: Old ${name}.\nlifecycle: active\nupdated: 2026-09-01\n---\nOld.\n`,
      );
    }
    writeCatalogs(r);
  });
  const result = await audit(root);
  const text = renderReport(result);
  const collapsed = text.split('\n').find((l) => l.includes('warning(s) —'));
  assertTrue(collapsed !== undefined, 'a 7-finding warning group renders one summary line');
  assertTrue(collapsed.includes('7 warning(s)'), 'summary line carries the count');
  assertTrue(collapsed.includes('old-a.md') && collapsed.includes('old-c.md'), 'summary line names the first 3 files');
  assertTrue(collapsed.includes('--json'), 'summary line points at --json');
  assertTrue(!text.includes('old-f.md:'), 'individual findings past the cap are not printed');
  assertEq(result.summary.warnings, 7, 'counts stay complete even when the report collapses');
  cleanup(root);
}

// 18. auditing from a linked worktree (a task worktree of the workspace repo):
//     launcher-level checks — manifest repos cloned, the launcher's branch,
//     the launcher's dirty tracked tree — resolve against the launcher; the
//     worktree's own feature branch and dirty tree are in-flight work,
//     reported as info, never false warnings (gh:183). The mid-update state
//     --upgrade leaves in the launcher — .claude/skills/workspace-update/
//     replaced with the staged payload's copy — is expected bootstrap, info
//     rather than a dirty-tree warning, unless it diverges from the payload
//     (gh:190). Uses a real repo with a real worktree.
{
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.repos['my-app'] = { remote: 'x', branch: 'main' };
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    // cloned at the launcher only — the worktree will not carry it
    mkdirSync(join(r, 'repos', 'my-app'), { recursive: true });
    // a real file so the directory materializes in the worktree checkout
    // (git does not track empty directories)
    writeFileSync(join(r, '.claude', 'scripts', 'noop.mjs'), '// noop\n');
    // the installed workspace-update skill the upgrade replaces
    mkdirSync(join(r, '.claude', 'skills', 'workspace-update'), { recursive: true });
    writeFileSync(join(r, '.claude', 'skills', 'workspace-update', 'SKILL.md'), '# v0.15 skill\n');
    writeFileSync(
      join(r, 'CLAUDE.md'),
      '## Workspace: fixture\n\n## Skills\n- `/demo` — demonstrate\n- `/workspace-update` — apply updates\n',
    );
    writeCatalogs(r);
  });
  const wt = join(root, 'wt-update');
  const added = git(root, ['worktree', 'add', '-b', 'chore/template-update-0.21.0', wt]);
  assertEq(added.status, 0, `worktree created (stderr: ${added.stderr.trim().slice(0, 200)})`);
  // mid-update worktree: a modified tracked file and an untracked path
  writeFileSync(join(wt, '.claude', 'rules', 'keep.md'), 'Be tidy. (updating)\n');
  writeFileSync(join(wt, 'untracked.txt'), 'x\n');
  // mid-update launcher: --upgrade staged the payload and replaced its copy
  // of the skill with the payload's. The workspace has no plugin yet, so its
  // copy is the project skill beside where the plugin will go; the payload's
  // copy sits inside the plugin tree it carries.
  const payloadSkill = join(root, '.workspace-update', '.claude', 'skills', 'ulysses', 'skills', 'workspace-update', 'SKILL.md');
  mkdirSync(dirname(payloadSkill), { recursive: true });
  writeFileSync(payloadSkill, '# v0.23 skill\n');
  writeFileSync(join(root, '.claude', 'skills', 'workspace-update', 'SKILL.md'), '# v0.23 skill\n');

  const result = await audit(wt);
  const g = bySection(result, 'git');
  const st = bySection(result, 'structure');
  assertTrue(g.some((f) => f.severity === 'info' && f.message.includes('worktree')),
    'an info names the worktree context');
  assertTrue(g.some((f) => f.severity === 'info' && f.message.includes('uncommitted-changes check skipped')),
    'the skipped dirty check is reported as info');
  assertTrue(
    g.some((f) => f.severity === 'info' && f.message.includes('workspace-update') && f.message.includes('--upgrade')),
    'the bootstrap skill replacement matching the payload is info',
  );
  assertTrue(
    !g.some((f) => f.message.includes('uncommitted changes:')),
    'a dirty worktree raises no uncommitted-changes warning',
  );
  assertTrue(
    !g.some((f) => f.message.includes("on branch 'chore/template-update-0.21.0'")),
    'the worktree feature branch is not a launcher-branch warning',
  );
  assertTrue(!st.some((f) => f.message.includes('my-app')), 'a repo cloned at the launcher is not reported missing');
  assertEq(result.summary.warnings, 0, 'a healthy launcher audited through a worktree has no warnings');

  // a launcher skill copy that diverges from the payload is real drift again
  writeFileSync(join(root, '.claude', 'skills', 'workspace-update', 'SKILL.md'), '# locally edited\n');
  const result1b = await audit(wt);
  assertTrue(
    bySection(result1b, 'git').some(
      (f) => f.severity === 'warning' && f.message.includes('workspace-update/SKILL.md'),
    ),
    'a skill modification that differs from the payload stays a dirty warning',
  );
  // back to the bootstrap state for the launcher checks below
  writeFileSync(join(root, '.claude', 'skills', 'workspace-update', 'SKILL.md'), '# v0.23 skill\n');
  assertTrue(
    bySection(await audit(wt), 'git').some(
      (f) => f.severity === 'info'
        && f.message === "launcher's .claude/skills/workspace-update replaced by --upgrade (matches the staged payload) — expected until the update merges",
    ),
    'the info line names the project-skill location that was replaced',
  );

  // an unhealthy launcher still warns from inside the worktree
  git(root, ['checkout', '-b', 'feature/oops']);
  const result2 = await audit(wt);
  assertTrue(
    bySection(result2, 'git').some((f) => f.severity === 'warning' && f.message.includes("launcher is on branch 'feature/oops'")),
    'a launcher off its default branch warns even when audited from a worktree',
  );

  // a dirty launcher tracked tree warns too — the worktree's own dirty files
  // above raised nothing, the launcher's are drift
  writeFileSync(join(root, 'CLAUDE.md'), '## Workspace: fixture (uncommitted edit)\n');
  const result2b = await audit(wt);
  assertTrue(
    bySection(result2b, 'git').some(
      (f) => f.severity === 'warning' && f.message.includes('launcher has 1 tracked file(s) with uncommitted changes: CLAUDE.md'),
    ),
    'a dirty launcher tree warns even when audited from a worktree',
  );

  // a repo missing at the launcher still warns too
  const wsPath = join(wt, 'workspace.json');
  const config = JSON.parse(readFileSync(wsPath, 'utf8'));
  config.repos['ghost'] = { remote: 'x', branch: 'main' };
  writeFileSync(wsPath, JSON.stringify(config, null, 2) + '\n');
  const result3 = await audit(wt);
  assertTrue(
    bySection(result3, 'structure').some((f) => f.message.includes('ghost')),
    'a repo missing at the launcher warns from a worktree',
  );
  cleanup(root);
}

// 18b. The same mid-update state on a workspace that has the Ulysses plugin:
//      --upgrade replaces the skill inside it, where the payload's copy has
//      the same path. It is the same expected bootstrap, and the info line
//      names that location — both locations, when the workspace also carries
//      the project-skill copy an earlier upgrade left and both match. A copy
//      that diverges from the payload is drift again, wherever it sits.
{
  const PLUGIN_SKILL = join('.claude', 'skills', 'ulysses', 'skills', 'workspace-update');
  const PROJECT_SKILL = join('.claude', 'skills', 'workspace-update');
  const root = makeWorkspace({}, (r) => {
    mkdirSync(join(r, '.claude', 'skills', 'ulysses', '.claude-plugin'), { recursive: true });
    writeFileSync(join(r, '.claude', 'skills', 'ulysses', '.claude-plugin', 'plugin.json'), '{"name":"ulysses"}\n');
    for (const [dir, text] of [[PLUGIN_SKILL, '# v0.28 skill\n'], [PROJECT_SKILL, '# v0.23 skill\n']]) {
      mkdirSync(join(r, dir), { recursive: true });
      writeFileSync(join(r, dir, 'SKILL.md'), text);
    }
    writeFileSync(
      join(r, 'CLAUDE.md'),
      '## Workspace: fixture\n\n## Skills\n- `/demo` — demonstrate\n- `/workspace-update` — apply updates\n',
    );
    writeCatalogs(r);
  });
  const wt = join(root, 'wt-update-plugin');
  const added = git(root, ['worktree', 'add', '-b', 'chore/template-update-0.29.0', wt]);
  assertEq(added.status, 0, `worktree created (stderr: ${added.stderr.trim().slice(0, 200)})`);
  const inPayload = join(root, '.workspace-update', PLUGIN_SKILL, 'SKILL.md');
  mkdirSync(dirname(inPayload), { recursive: true });
  writeFileSync(inPayload, '# v0.29 skill\n');
  const bootstrapLines = (result) => bySection(result, 'git').filter((f) => f.message.includes('replaced by --upgrade'));
  const INFO = "replaced by --upgrade (matches the staged payload) — expected until the update merges";

  // Only the plugin's copy replaced: one info, and the project-skill copy is
  // still the committed content, so the launcher is otherwise clean.
  writeFileSync(join(root, PLUGIN_SKILL, 'SKILL.md'), '# v0.29 skill\n');
  const pluginOnly = await audit(wt);
  assertEq(bootstrapLines(pluginOnly).map((f) => [f.severity, f.message]),
    [['info', `launcher's ${toPosix(PLUGIN_SKILL)} ${INFO}`]], 'the replaced skill inside the plugin is the expected bootstrap, and the info names that location');
  assertEq(pluginOnly.summary.warnings, 0, 'a healthy launcher audited through a worktree has no warnings');

  // Both copies replaced: one info naming both.
  writeFileSync(join(root, PROJECT_SKILL, 'SKILL.md'), '# v0.29 skill\n');
  const both = await audit(wt);
  assertEq(bootstrapLines(both).map((f) => f.message),
    [`launcher's ${toPosix(PLUGIN_SKILL)} and ${toPosix(PROJECT_SKILL)} ${INFO}`], 'with both locations replaced, one info line names both');
  assertEq(both.summary.warnings, 0, 'and nothing is a warning');

  // A copy that diverges from the payload is drift again, in either location.
  writeFileSync(join(root, PROJECT_SKILL, 'SKILL.md'), '# v0.29 skill\n');
  writeFileSync(join(root, PLUGIN_SKILL, 'SKILL.md'), '# locally edited\n');
  const pluginDrift = await audit(wt);
  assertTrue(bySection(pluginDrift, 'git').some(
    (f) => f.severity === 'warning' && f.message.includes(`${toPosix(PLUGIN_SKILL)}/SKILL.md`),
  ), 'a plugin copy that differs from the payload stays a dirty warning');
  assertEq(bootstrapLines(pluginDrift).map((f) => f.message),
    [`launcher's ${toPosix(PROJECT_SKILL)} ${INFO}`], 'and the info line now covers only the project-skill copy, which still matches');
  writeFileSync(join(root, PLUGIN_SKILL, 'SKILL.md'), '# v0.29 skill\n');
  writeFileSync(join(root, PROJECT_SKILL, 'SKILL.md'), '# locally edited\n');
  const projectDrift = await audit(wt);
  assertTrue(bySection(projectDrift, 'git').some(
    (f) => f.severity === 'warning' && f.message.includes(`${toPosix(PROJECT_SKILL)}/SKILL.md`),
  ), 'a project-skill copy that differs from the payload stays a dirty warning too');
  cleanup(root);
}

// 19. template-modification registry (gh:194), reported under structure:
//     legacy workspace.json keys, keys escaping .claude/, and stale
//     registrations are info; a registration whose file still carries its
//     edit reports nothing; a registration naming a directory never reports
//     (and never crashes the staleness read); a registry that doesn't parse
//     is a warning.
{
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = makeWorkspace({}, (r) => {
    // a registration whose file is back to the baseline content: stale
    writeFileSync(join(r, '.claude', 'rules', 'reverted.md'), 'template v1\n');
    // a registration whose file still carries the local edit: live
    writeFileSync(join(r, '.claude', 'rules', 'live.md'), 'our local take\n');
    // a registration naming a directory the baseline records as a file:
    // not stale, and the staleness read must not crash on it
    mkdirSync(join(r, '.claude', 'rules', 'dir-case.md'));
    writeFileSync(join(r, '.claude', '.template-baseline.json'), JSON.stringify({
      templateVersion: '0.22.0',
      files: {
        '.claude/rules/reverted.md': sha('template v1\n'),
        '.claude/rules/live.md': sha('template v1\n'),
        '.claude/rules/dir-case.md': sha('template v1\n'),
      },
    }, null, 2) + '\n');
    writeFileSync(join(r, '.claude', 'template-modifications.json'), JSON.stringify({
      modifications: {
        'rules/reverted.md': 'took the template back during the last update',
        'rules/live.md': 'kept our stricter wording',
        'rules/dir-case.md': 'names a directory, not a file',
        '../CLAUDE.md': 'a root file the registry does not cover',
      },
    }, null, 2) + '\n');
    // legacy keys still in workspace.json, unmigrated
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.workspace.localFiles = ['skills/custom/**'];
    config.workspace.templateModifications = { 'rules/live.md': 'kept our stricter wording' };
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeCatalogs(r);
  });
  const result = await audit(root);
  const st = bySection(result, 'structure');
  assertTrue(
    st.some((f) => f.severity === 'info' && f.file === 'workspace.json' && f.message.includes('workspace.localFiles')
      && f.message.includes('workspace.templateModifications') && f.message.includes('template-modifications.json')),
    'legacy workspace.json keys are one info naming both keys and the target file',
  );
  assertTrue(
    st.some((f) => f.severity === 'info' && f.file === '.claude/template-modifications.json'
      && f.message.includes('rules/reverted.md') && f.message.includes('stale')),
    'a registration back at baseline content is a stale info',
  );
  assertTrue(
    st.some((f) => f.severity === 'info' && f.file === '.claude/template-modifications.json'
      && f.message.includes('../CLAUDE.md') && f.message.includes('ignored')),
    'a key escaping .claude/ is an ignored-key info',
  );
  assertTrue(
    !st.some((f) => f.message.includes('rules/live.md')),
    'a registration whose file still carries its edit reports nothing',
  );
  assertTrue(
    !st.some((f) => f.message.includes('rules/dir-case.md')),
    'a registration naming a directory reports nothing — the read cannot crash on it',
  );
  assertEq(result.summary.exitCode, 0, 'registry infos alone exit 0');
  cleanup(root);
}

// 19b. no baseline → staleness is undecidable, never guessed; a registry
//      that doesn't parse is a warning; nothing registered reports nothing.
{
  const root = makeWorkspace({}, (r) => {
    writeFileSync(join(r, '.claude', 'rules', 'reverted.md'), 'template v1\n');
    writeFileSync(join(r, '.claude', 'template-modifications.json'), JSON.stringify({
      modifications: { 'rules/reverted.md': 'took the template back' },
    }, null, 2) + '\n');
    writeCatalogs(r);
  });
  let result = await audit(root);
  assertTrue(
    !bySection(result, 'structure').some((f) => f.message.includes('rules/reverted.md')),
    'without a baseline a registration is never called stale',
  );

  writeFileSync(join(root, '.claude', 'template-modifications.json'), '{ not json\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'broken registry']);
  result = await audit(root);
  assertTrue(
    bySection(result, 'structure').some((f) => f.severity === 'warning' && f.file === '.claude/template-modifications.json'
      && f.message.includes('does not parse')),
    'a broken registry is a warning',
  );

  const bare = makeWorkspace();
  result = await audit(bare);
  assertTrue(
    !bySection(result, 'structure').some((f) => f.file === '.claude/template-modifications.json'),
    'a workspace with no registry reports nothing about one',
  );
  cleanup(root);
  cleanup(bare);
}

// 19c. An optional rule the workspace activated (gh:306) is registered under
//      its active name and installed there, while the baseline records it
//      under the .skip the template ships — and not under the .md. The active
//      file is compared against that entry: one back at the template's
//      content is stale, an edit that remains is live, and a rule the
//      baseline records under neither name is not judged. The baseline's
//      mark makes no difference here — the entry says what the template last
//      shipped, and a file equal to it has lost its edit either way.
for (const tracked of [true, false]) {
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const root = makeWorkspace({}, (r) => {
    writeFileSync(join(r, '.claude', 'rules', 'reverted.md'), 'template v1\n');
    writeFileSync(join(r, '.claude', 'rules', 'live.md'), 'our local take\n');
    writeFileSync(join(r, '.claude', 'rules', 'unrecorded.md'), 'template v1\n');
    writeFileSync(join(r, '.claude', '.template-baseline.json'), JSON.stringify({
      templateVersion: '0.22.0',
      ...(tracked ? { activatedRules: 'tracked' } : {}),
      files: {
        '.claude/rules/reverted.md.skip': sha('template v1\n'),
        '.claude/rules/live.md.skip': sha('template v1\n'),
      },
    }, null, 2) + '\n');
    writeFileSync(join(r, '.claude', 'template-modifications.json'), JSON.stringify({
      modifications: {
        'rules/reverted.md': 'activated and edited, then took the template back',
        'rules/live.md': 'activated and still ours',
        'rules/unrecorded.md': 'the baseline never recorded the rule',
      },
    }, null, 2) + '\n');
    writeCatalogs(r);
  });
  const result = await audit(root);
  const st = bySection(result, 'structure');
  const label = tracked ? 'a marked' : 'an unmarked';
  assertTrue(
    st.some((f) => f.severity === 'info' && f.file === '.claude/template-modifications.json'
      && f.message.includes('rules/reverted.md') && f.message.includes('stale')),
    `an activated rule back at the template's content is a stale info, read from ${label} baseline's .skip entry`,
  );
  assertTrue(
    !st.some((f) => f.message.includes('rules/live.md')),
    'an activated rule that still carries its edit reports nothing',
  );
  assertTrue(
    !st.some((f) => f.message.includes('rules/unrecorded.md')),
    'a rule the baseline records under neither name is not judged',
  );
  assertEq(result.summary.exitCode, 0, 'registry infos alone exit 0');
  cleanup(root);
}

// 20. gh:205 — leftover Claude Code agent worktrees: every worktree-agent-*
//     worktree under .claude/worktrees/agent-* (workspace repo and repos/*
//     alike) is one info finding plus one summary.agentWorktrees entry, and
//     the script decides removal: removable: true only when the worktree is
//     clean (untracked counts as dirty), holds no work of its own beyond the
//     base (nothing there, or only non-merge commits whose patch-ids all
//     landed via git cherry), is unlocked, idle for over an hour, and
//     claimed by no chat record. The fixture clock runs two hours ahead so
//     everything built in it reads as idle; task worktrees beside the agents
//     are never listed; leftovers are ambient, so the exit code stays 0.
{
  const FUTURE = () => new Date(Date.now() + 2 * 60 * 60 * 1000);
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.repos['app'] = { remote: 'x', branch: 'main' };
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeCatalogs(r);
  });
  // A project repo with a real history, built after the fixture so the
  // launcher repo exists and repos/app stays out of its commit.
  const app = join(root, 'repos', 'app');
  mkdirSync(app, { recursive: true });
  git(app, ['init', '-b', 'main']);
  git(app, ['config', 'user.email', 'fixture@example.com']);
  git(app, ['config', 'user.name', 'Fixture']);
  writeFileSync(join(app, 'README.md'), '# app\n');
  git(app, ['add', '-A']);
  git(app, ['commit', '-m', 'init']);
  const wt = (name) => join(app, '.claude', 'worktrees', name);
  const addAgent = (branch, name) => git(app, ['worktree', 'add', '-b', branch, wt(name)]);

  // clean, nothing beyond main — the plain removable case
  addAgent('worktree-agent-clean', 'agent-clean');
  // committed, then landed on main by cherry-pick: 1 commit beyond main but
  // its patch-id is there — removable, and --merged would have said no. The
  // empty advance commit first is what keeps the pick a distinct commit:
  // same parent, same second, same message would reproduce the identical
  // sha and collapse "beyond" to zero.
  addAgent('worktree-agent-picked', 'agent-picked');
  writeFileSync(join(wt('agent-picked'), 'fix.txt'), 'fixed\n');
  git(wt('agent-picked'), ['add', '-A']);
  git(wt('agent-picked'), ['commit', '-m', 'fix']);
  git(app, ['commit', '--allow-empty', '-m', 'advance']);
  git(app, ['cherry-pick', 'worktree-agent-picked']);
  // two commits squashed into one on main: the work IS there, but no branch
  // commit's patch-id matches the squashed diff — not removable, and with
  // no forge/PR clause to override the verdict.
  addAgent('worktree-agent-squashed', 'agent-squashed');
  writeFileSync(join(wt('agent-squashed'), 's1.txt'), 'one\n');
  git(wt('agent-squashed'), ['add', '-A']);
  git(wt('agent-squashed'), ['commit', '-m', 's1']);
  writeFileSync(join(wt('agent-squashed'), 's2.txt'), 'two\n');
  git(wt('agent-squashed'), ['add', '-A']);
  git(wt('agent-squashed'), ['commit', '-m', 's2']);
  git(app, ['checkout', 'worktree-agent-squashed', '--', 's1.txt', 's2.txt']);
  git(app, ['commit', '-m', 'squash both']);
  // a merge commit beyond main — patch-ids do not apply to merges at all
  addAgent('worktree-agent-mergy', 'agent-mergy');
  writeFileSync(join(wt('agent-mergy'), 'm.txt'), 'm\n');
  git(wt('agent-mergy'), ['add', '-A']);
  git(wt('agent-mergy'), ['commit', '-m', 'm']);
  git(app, ['worktree', 'add', '-b', 'tmp-side', wt('tmp-side')]);
  writeFileSync(join(wt('tmp-side'), 'side.txt'), 'side\n');
  git(wt('tmp-side'), ['add', '-A']);
  git(wt('tmp-side'), ['commit', '-m', 'side']);
  git(wt('agent-mergy'), ['merge', '--no-edit', 'tmp-side']);
  // only an untracked file — untracked counts as dirty, not clean-with-noise
  addAgent('worktree-agent-stray', 'agent-stray');
  writeFileSync(join(wt('agent-stray'), 'untracked.txt'), 'loose end\n');
  // clean and quiet, but locked — Claude Code locks a running agent's worktree
  addAgent('worktree-agent-locked', 'agent-locked');
  git(app, ['worktree', 'lock', '--reason', 'agent running', wt('agent-locked')]);
  // clean and quiet, but a chat record still claims the branch
  addAgent('worktree-agent-claimed', 'agent-claimed');
  mkdirSync(join(root, 'workspace-scratchpad', 'chats'), { recursive: true });
  writeFileSync(join(root, 'workspace-scratchpad', 'chats', 'worker.json'), JSON.stringify({
    chat: 'worker',
    sessionId: 'sid-1',
    scope: {},
    concerns: [],
    tasks: [{ workItem: 'gh:9', branch: 'worktree-agent-claimed', repo: 'app' }],
  }, null, 2) + '\n');
  // a task worktree in the agent slot's sibling path — never an agent leftover
  git(app, ['worktree', 'add', '-b', 'feature/task', wt('feature-task')]);
  // and one agent worktree in the workspace repo itself
  git(root, ['worktree', 'add', '-b', 'worktree-agent-ws', join(root, '.claude', 'worktrees', 'agent-ws')]);

  const result = await audit(root, { nowFn: FUTURE });
  const aws = result.summary.agentWorktrees;
  const byBranch = Object.fromEntries(aws.map((w) => [w.branch, w]));
  assertEq(Object.keys(byBranch).sort(),
    ['worktree-agent-claimed', 'worktree-agent-clean', 'worktree-agent-locked', 'worktree-agent-mergy',
      'worktree-agent-picked', 'worktree-agent-squashed', 'worktree-agent-stray', 'worktree-agent-ws'],
    'every agent worktree, workspace repo and project repo alike, is listed once');
  assertEq(
    byBranch['worktree-agent-clean'],
    { repo: 'app', branch: 'worktree-agent-clean', path: 'repos/app/.claude/worktrees/agent-clean',
      absolutePath: join(real(root), 'repos', 'app', '.claude', 'worktrees', 'agent-clean'),
      clean: true, commitsBeyond: 0, patchIdsOnDefault: true, locked: false, base: 'main',
      claimed: false, removable: true, reasons: [] },
    'a clean, commit-less, idle worktree is removable with no reasons');
  assertEq(
    byBranch['worktree-agent-picked'],
    { repo: 'app', branch: 'worktree-agent-picked', path: 'repos/app/.claude/worktrees/agent-picked',
      absolutePath: join(real(root), 'repos', 'app', '.claude', 'worktrees', 'agent-picked'),
      clean: true, commitsBeyond: 1, patchIdsOnDefault: true, locked: false, base: 'main',
      claimed: false, removable: true, reasons: [] },
    'a cherry-picked commit counts as beyond main yet fully landed — removable');
  assertEq(
    byBranch['worktree-agent-ws'],
    { repo: '.', branch: 'worktree-agent-ws', path: '.claude/worktrees/agent-ws',
      absolutePath: join(real(root), '.claude', 'worktrees', 'agent-ws'),
      clean: true, commitsBeyond: 0, patchIdsOnDefault: true, locked: false, base: 'main',
      claimed: false, removable: true, reasons: [] },
    'a workspace-repo agent worktree is reported against repo "." and removable');
  const squashed = byBranch['worktree-agent-squashed'];
  assertEq([squashed.repo, squashed.commitsBeyond, squashed.patchIdsOnDefault, squashed.removable],
    ['app', 2, false, false],
    'a squash-merged branch keeps unlanded patch-ids — not removable');
  assertTrue(squashed.reasons.some((r) => r.includes('not landed on it')),
    'the squash reason names the unlanded commits');
  const mergy = byBranch['worktree-agent-mergy'];
  assertEq([mergy.commitsBeyond, mergy.patchIdsOnDefault, mergy.removable],
    [3, null, false],
    'a merge commit beyond the base is not removable, patch-id verdict undefined');
  assertTrue(mergy.reasons.some((r) => r.includes('merge commit(s) beyond main')),
    'the merge reason names the merge commits');
  const stray = byBranch['worktree-agent-stray'];
  assertEq([stray.clean, stray.commitsBeyond, stray.removable], [false, 0, false],
    'an untracked file alone makes the worktree dirty and not removable');
  assertTrue(stray.reasons.includes('dirty worktree'), 'the dirty reason is exact');
  const locked = byBranch['worktree-agent-locked'];
  assertEq([locked.clean, locked.locked, locked.lockReason, locked.removable],
    [true, true, 'agent running', false],
    'a clean but locked worktree is not removable, lock reason included');
  assertTrue(locked.reasons.includes('locked (agent running)'), 'the lock reason is exact');
  const claimed = byBranch['worktree-agent-claimed'];
  assertEq([claimed.clean, claimed.claimed, claimed.removable], [true, true, false],
    'a claimed branch is not removable however clean');
  assertTrue(claimed.reasons.includes('claimed by a chat record'), 'the claim reason is exact');
  const g = bySection(result, 'git');
  assertTrue(
    g.some((f) => f.severity === 'info' && f.file === 'repos/app/.claude/worktrees/agent-clean'
      && f.message.includes('clean, no commits beyond main — removable')),
    'the info finding states the verdict for a removable worktree',
  );
  assertTrue(
    g.some((f) => f.severity === 'info' && f.file === 'repos/app/.claude/worktrees/agent-locked'
      && f.message.includes('not removable') && f.message.includes('locked (agent running)')),
    'the info finding states the verdict and reasons for a locked one',
  );
  assertTrue(
    !g.some((f) => f.message.includes('feature/task') || f.message.includes('feature-task')),
    'a task-prefixed worktree beside them is never listed as an agent leftover',
  );
  assertEq(result.summary.exitCode, 0, 'agent leftovers are info, never a failing audit');
  cleanup(root);
}

// 20b. gh:205 — the idle gate: a worktree active within the last hour is
//      not removable however clean, and the HEAD reflog — not just the
//      directory mtime — feeds that clock.
{
  const root = makeWorkspace();
  const wtPath = join(root, '.claude', 'worktrees', 'agent-young');
  git(root, ['worktree', 'add', '-b', 'worktree-agent-young', wtPath]);
  const fresh = await audit(root, { nowFn: () => new Date() });
  assertEq(fresh.summary.agentWorktrees[0].removable, false,
    'a worktree active within the last hour is not removable');
  assertTrue(
    fresh.summary.agentWorktrees[0].reasons.some((r) => r.includes('active within the last hour')),
    'the reason names the idle gate',
  );
  // Backdate the directory mtime far past the idle window: the reflog entry
  // written moments ago must still keep the worktree young — this is what
  // proves the reflog is read, not just statSync.
  const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
  utimesSync(wtPath, old, old);
  const backdated = await audit(root, { nowFn: () => new Date() });
  assertEq(backdated.summary.agentWorktrees[0].removable, false,
    'a fresh reflog entry keeps a backdated directory young');
  // The same worktree, judged two hours later, is removable.
  const later = await audit(root, { nowFn: () => new Date(Date.now() + 2 * 60 * 60 * 1000) });
  assertEq(later.summary.agentWorktrees[0].removable, true,
    'the same worktree is removable once idle for over an hour');
  cleanup(root);
}

// 20c. gh:205 — no leftovers, no noise: the summary block is an empty array
//      and a plain git worktree outside .claude/worktrees/ (even on a
//      worktree-agent-* branch) is not swept up by the branch filter alone.
{
  const root = makeWorkspace();
  const result = await audit(root);
  assertEq(result.summary.agentWorktrees, [], 'a workspace without agent worktrees reports an empty list');
  assertEq(bySection(result, 'git').filter((f) => f.message.includes('agent worktree')).length, 0,
    'no agent-worktree info findings without leftovers');

  // A worktree on a worktree-agent-* branch but outside the agent slot —
  // the path shape must exclude it.
  git(root, ['worktree', 'add', '-b', 'worktree-agent-elsewhere', join(root, 'elsewhere-wt')]);
  const result2 = await audit(root);
  assertEq(result2.summary.agentWorktrees, [], 'branch prefix alone does not list a worktree outside .claude/worktrees/');
  cleanup(root);
}

// 20d. gh:205 — no base to measure against: a repo whose configured default
//      branch resolves nowhere (neither local nor on origin) keeps its facts
//      but is never removable.
{
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.repos['app'] = { remote: 'x', branch: 'trunk' };
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeCatalogs(r);
  });
  const app = join(root, 'repos', 'app');
  mkdirSync(app, { recursive: true });
  git(app, ['init', '-b', 'main']);
  git(app, ['config', 'user.email', 'fixture@example.com']);
  git(app, ['config', 'user.name', 'Fixture']);
  writeFileSync(join(app, 'README.md'), '# app\n');
  git(app, ['add', '-A']);
  git(app, ['commit', '-m', 'init']);
  git(app, ['worktree', 'add', '-b', 'worktree-agent-orphan', join(app, '.claude', 'worktrees', 'agent-orphan')]);

  const result = await audit(root, { nowFn: () => new Date(Date.now() + 2 * 60 * 60 * 1000) });
  const w = result.summary.agentWorktrees[0];
  assertEq(w.base, undefined, 'no base ref resolves');
  assertEq(w.commitsBeyond, null, 'beyond-count is unknown without a base');
  assertEq(w.patchIdsOnDefault, null, 'patch-id verdict is unknown without a base');
  assertEq(w.removable, false, 'never removable without a base');
  assertTrue(w.reasons.some((r) => r.includes('trunk')), 'the reason names the missing ref');
  cleanup(root);
}

// 20e. gh:205 — a repos/{name}/ directory that is not a git toplevel of its
//      own is skipped entirely: without that guard, every git query run
//      inside it walks up to the launcher and lists the launcher's own
//      agent worktrees under the repo's name.
{
  const root = makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.repos['app'] = { remote: 'x', branch: 'main' };
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
    writeCatalogs(r);
  });
  // a plain directory in repos/, not a clone
  mkdirSync(join(root, 'repos', 'app'), { recursive: true });
  writeFileSync(join(root, 'repos', 'app', 'placeholder.txt'), 'not a repo\n');
  // an agent worktree in the workspace repo itself
  git(root, ['worktree', 'add', '-b', 'worktree-agent-ws', join(root, '.claude', 'worktrees', 'agent-ws')]);

  const result = await audit(root, { nowFn: () => new Date(Date.now() + 2 * 60 * 60 * 1000) });
  assertEq(result.summary.agentWorktrees.map((w) => w.repo), ['.'],
    'only the workspace repo is scanned — a non-git repos/app does not walk up to the launcher');
  cleanup(root);
}

// 20f. gh:205 — claims fail closed: a chats record that cannot be parsed
//      makes claims unknown, and no agent worktree is removable until the
//      records read again — unknown is not none.
{
  const root = makeWorkspace();
  const FUTURE = () => new Date(Date.now() + 2 * 60 * 60 * 1000);
  git(root, ['worktree', 'add', '-b', 'worktree-agent-quiet', join(root, '.claude', 'worktrees', 'agent-quiet')]);
  mkdirSync(join(root, 'workspace-scratchpad', 'chats'), { recursive: true });
  writeFileSync(join(root, 'workspace-scratchpad', 'chats', 'broken.json'), '{ not json\n');

  const result = await audit(root, { nowFn: FUTURE });
  const w = result.summary.agentWorktrees[0];
  assertEq(w.removable, false, 'claims unknown means not removable');
  assertEq(w.claimed, false, 'claimed is not asserted while records are unreadable');
  assertTrue(w.reasons.includes('chat records unreadable — claims unknown'),
    'the reason names the unreadable records');

  // The same fixture with the record readable again — the gate lifts.
  writeFileSync(join(root, 'workspace-scratchpad', 'chats', 'broken.json'), JSON.stringify({
    chat: 'ok', sessionId: 'sid-1', scope: {}, concerns: [], tasks: [],
  }, null, 2) + '\n');
  const healed = await audit(root, { nowFn: FUTURE });
  assertEq(healed.summary.agentWorktrees[0].removable, true, 'readable records restore the verdict');
  cleanup(root);
}

// 20g. gh:205 — integrity: a worktree whose .git file was deleted no longer
//      resolves (git marks the record prunable), and its git queries would
//      silently run against the owning repo (which is clean here) — the
//      integrity gate must catch it either way.
{
  const root = makeWorkspace();
  const wtPath = join(root, '.claude', 'worktrees', 'agent-broken');
  git(root, ['worktree', 'add', '-b', 'worktree-agent-broken', wtPath]);
  rmSync(join(wtPath, '.git'));

  const result = await audit(root, { nowFn: () => new Date(Date.now() + 2 * 60 * 60 * 1000) });
  const w = result.summary.agentWorktrees[0];
  assertEq(w.removable, false, 'a directory that no longer maps to its worktree record is not removable');
  assertTrue(
    w.reasons.some((r) => r.includes('prunable') || r.includes('integrity')),
    'the reason names the integrity gate',
  );
  cleanup(root);
}

// Section 8 — team identity (gh:133). The fixture is the split that
// motivated it: alex's context in alex/, more of it in alexw/ (their OS
// username), and a machine still set to alexw.
const TEAM = {
  sam: { forge: 'sam-example', gitEmails: ['fixture@example.com'] },
  alex: { forge: 'alex-example', gitEmails: ['alex@example.com'], aliases: ['alexw'] },
};

function teamWorkspace(team = TEAM) {
  const root = makeWorkspace({}, (r) => {
    const cfg = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    cfg.workspace.team = team;
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(cfg, null, 2) + '\n');
    for (const who of ['alex', 'alexw', 'stray']) {
      mkdirSync(join(r, 'workspace-context', 'team-member', who), { recursive: true });
      writeFileSync(join(r, 'workspace-context', 'team-member', who, 'note.md'), '---\ndescription: n\n---\nx\n');
    }
    writeCatalogs(r); // the per-user indexes, so section 5 stays clean
  });
  // Machine-local, never committed — written after the fixture's commit.
  writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ workspace: { user: 'alexw' } }));
  return root;
}

// 21. section 3 — sessions still under the legacy session lifecycle are one
//     info line, decided by the sessions directory alone: an entry whose name
//     does not start with a dot counts, an archive does not, a custom
//     workSessionsDir is the directory that counts, and workspace.sessionModel
//     is never consulted. The sessions live at the launcher, so an audit run
//     from a task worktree still finds them.
{
  const legacy = (result) => bySection(result, 'structure').filter((f) => f.message.includes('old session model'));
  const setWorkspace = (root, workspace) => {
    const config = JSON.parse(readFileSync(join(root, 'workspace.json'), 'utf8'));
    Object.assign(config.workspace, workspace);
    writeFileSync(join(root, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
  };

  // No sessions directory: nothing, and the exit code is untouched.
  const none = makeWorkspace();
  assertEq(legacy(await audit(none)), [], 'a workspace with no sessions directory gets no legacy-session finding');
  cleanup(none);

  // Only an archive and a dotfile under work-sessions/.
  const archived = makeWorkspace({}, (r) => {
    mkdirSync(join(r, 'work-sessions', '.archived', 'old--20260101T000000', 'workspace'), { recursive: true });
    writeFileSync(join(r, 'work-sessions', '.archived', 'old--20260101T000000', 'workspace', 'session.md'), '---\n---\n');
    writeFileSync(join(r, 'work-sessions', '.DS_Store'), '');
  });
  assertEq(legacy(await audit(archived)), [], 'an archive alone is not a legacy session');
  cleanup(archived);

  // Two real entries: one info line naming both, the count and the way out.
  const two = makeWorkspace({}, (r) => {
    for (const name of ['fix-auth', 'migrate-tool']) mkdirSync(join(r, 'work-sessions', name), { recursive: true });
  });
  const result = await audit(two);
  assertEq(legacy(result), [{
    section: 'structure',
    severity: 'info',
    file: 'work-sessions',
    message: '2 work session(s) under the old session model: fix-auth, migrate-tool — /migrate-sessions can inventory and drain them',
  }], 'two entries are one info line under structure, naming the count, the sessions and /migrate-sessions');
  assertEq(result.summary.exitCode, 0, 'a legacy session is info: it never changes the exit code');
  assertEq(result.summary.issues, 0, 'and it is never counted as an issue');
  assertTrue(renderReport(result).includes('2 work session(s) under the old session model: fix-auth, migrate-tool'),
    'the human report carries the line');
  cleanup(two);

  // A custom workSessionsDir is the directory that counts: the default name
  // does not stand in for it when it is missing, and its entries count when
  // it exists.
  const custom = makeWorkspace({}, (r) => {
    setWorkspace(r, { workSessionsDir: 'legacy-sessions' });
    mkdirSync(join(r, 'work-sessions', 'not-the-configured-directory'), { recursive: true });
  });
  assertEq(legacy(await audit(custom)), [], 'a missing custom directory is no finding, even with entries under the default name');
  mkdirSync(join(custom, 'legacy-sessions', 'alpha'), { recursive: true });
  assertEq(legacy(await audit(custom)).map((f) => [f.file, f.message]), [
    ['legacy-sessions', '1 work session(s) under the old session model: alpha — /migrate-sessions can inventory and drain them'],
  ], 'the custom directory is honoured, and the finding is filed against it');
  cleanup(custom);

  // workspace.sessionModel plays no part, in either direction.
  for (const sessionModel of ['task', 'session', '']) {
    const typed = makeWorkspace({}, (r) => {
      setWorkspace(r, { sessionModel });
      mkdirSync(join(r, 'work-sessions', 'fix-auth'), { recursive: true });
    });
    assertEq(legacy(await audit(typed)).length, 1, `sessionModel ${JSON.stringify(sessionModel)} does not hide a session that is there`);
    cleanup(typed);
  }

  // From a task worktree of the workspace repo: the launcher's sessions are
  // still found, as its cloned repos are (gh:183).
  const fromWorktree = makeWorkspace({}, (r) => {
    mkdirSync(join(r, 'work-sessions', 'fix-auth'), { recursive: true });
    // a real file so the directory materializes in the worktree checkout
    writeFileSync(join(r, '.claude', 'scripts', 'noop.mjs'), '// noop\n');
  });
  const wt = join(fromWorktree, '.claude', 'worktrees', 'chore-audit');
  mkdirSync(dirname(wt), { recursive: true });
  const added = git(fromWorktree, ['worktree', 'add', '-q', '-b', 'chore/audit', wt]);
  assertEq(added.status, 0, `worktree created (stderr: ${added.stderr.trim().slice(0, 200)})`);
  assertTrue(!existsSync(join(wt, 'work-sessions', 'fix-auth')), 'the worktree does not hold the gitignored session');
  assertEq(legacy(await audit(wt)).map((f) => f.message), [
    '1 work session(s) under the old session model: fix-auth — /migrate-sessions can inventory and drain them',
  ], 'audited from a task worktree, the launcher\'s legacy session is still reported');
  cleanup(fromWorktree);
}

// 22. section 3 — workspace.disabledHooks, the switch for the hooks the
//     Ulysses plugin registers. A name that matches a shipped hook is the
//     switch working and reports nothing; a name that matches none — a typo,
//     or a hook a later template renamed or removed — is one info line on
//     workspace.json. It switches nothing off, so nothing is broken: info,
//     and the exit code stays 0.
{
  const disabled = (result) => bySection(result, 'structure').filter((f) => f.message.includes('disabledHooks'));
  const withDisabledHooks = (disabledHooks) => makeWorkspace({}, (r) => {
    const config = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    config.workspace.disabledHooks = disabledHooks;
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
  });
  const UNKNOWN = (name) => `workspace.disabledHooks names '${name}', which matches no shipped hook — the entry switches nothing off; remove it or correct the name`;

  // unknownDisabledHookReported
  const mixed = withDisabledHooks(['session-start', 'no-such-hook', 'bash-output-advisory']);
  const result = await audit(mixed);
  assertEq(disabled(result).map((f) => [f.severity, f.file, f.message]), [
    ['info', 'workspace.json', UNKNOWN('no-such-hook')],
  ], 'unknownDisabledHookReported: each name matching no shipped hook is one info line, and shipped names report nothing');
  assertEq(result.summary.exitCode, 0, 'an unknown disabledHooks name is info — the exit code stays 0');
  assertEq(result.summary.issues, 0, 'and it is never counted as an issue');
  assertTrue(renderReport(result).includes(UNKNOWN('no-such-hook')), 'the human report carries the line');
  cleanup(mixed);

  // Several unknown names are several lines, each naming its own entry.
  const several = withDisabledHooks(['typo-hook', 'pre-compact', 'retired-hook']);
  assertEq(disabled(await audit(several)).map((f) => f.message), [UNKNOWN('typo-hook'), UNKNOWN('retired-hook')],
    'every unknown name is its own line, in the order of the list, and a shipped name among them reports nothing');
  cleanup(several);

  // An update that retires a hook leaves the workspace's entry behind, so
  // the line can be caused by an update: with workspace.json on the changed
  // list it is marked like any other such finding.
  const updated = withDisabledHooks(['retired-hook']);
  const fromUpdate = await audit(updated, { changed: ['workspace.json'] });
  assertEq(disabled(fromUpdate).map((f) => f.fromUpdate), [true], 'the finding is marked "(from this update)" when workspace.json is on the changed list');
  cleanup(updated);

  // An empty list, no list at all, a list that is not a list, and entries
  // that are not names: the hooks read none of them as a switch, and the
  // audit passes over them too — nothing to report.
  for (const hooks of [[], undefined, 'session-start', { 0: 'no-such-hook' }, null, [42, null]]) {
    const root = withDisabledHooks(hooks);
    assertEq(disabled(await audit(root)), [], `a disabledHooks of ${JSON.stringify(hooks)} reports nothing`);
    cleanup(root);
  }

  // A function hook runs in-process from the plugin's hooks module and has no
  // .mjs file of its own; hooks/_function-hooks.mjs lists it by name. A copy
  // of the audit whose hooks/ holds that list and no .mjs hook at all still
  // knows the name, and still reports the one that matches nothing.
  const fnRoot = withDisabledHooks(['some-function-hook', 'no-such-hook']);
  const copy = join(fnRoot, '.workspace-update', '.claude');
  mkdirSync(join(copy, 'scripts'), { recursive: true });
  for (const f of ['maintenance-audit.mjs', 'context-footprint.mjs', 'build-workspace-context.mjs', 'template-baseline.mjs', 'template-modifications.mjs', 'plugin-move.mjs', 'write-identity.mjs', 'workspace-diagnostics.mjs']) {
    writeFileSync(join(copy, 'scripts', f), readFileSync(join(here, f), 'utf8'));
  }
  mkdirSync(join(copy, 'lib'), { recursive: true });
  for (const f of ['canonical-rule.mjs', 'freshness.mjs', 'registry-check.mjs', 'require-node.mjs', 'session-frontmatter.mjs', 'team-roster.mjs', 'usage.mjs']) {
    writeFileSync(join(copy, 'lib', f), readFileSync(join(here, '..', 'lib', f), 'utf8'));
  }
  mkdirSync(join(copy, 'hooks'), { recursive: true });
  writeFileSync(join(copy, 'hooks', '_utils.mjs'), readFileSync(join(here, '..', 'hooks', '_utils.mjs'), 'utf8'));
  writeFileSync(join(copy, 'hooks', '_function-hooks.mjs'), "export const FUNCTION_HOOKS = Object.freeze(['some-function-hook']);\n");
  const fn = spawnSync(process.execPath, [join(copy, 'scripts', 'maintenance-audit.mjs'), '--root', fnRoot, '--offline'], { cwd: tmpdir(), encoding: 'utf8' });
  assertTrue(fn.stdout.includes(UNKNOWN('no-such-hook')), `a function hook list is read: the unknown name is still reported (stderr: ${fn.stderr.slice(0, 200)})`);
  assertTrue(!fn.stdout.includes(UNKNOWN('some-function-hook')), 'a disabledHooks entry naming a function hook is not reported');
  cleanup(fnRoot);
}

// 22b. section 3 — a rule the workspace holds under both names, its .md
//     active and a .skip beside it (gh:309): activated by a copy instead of
//     a rename, or left so by an earlier update. The .md is the rule that
//     loads and the .skip does nothing, so nothing is broken — one info line
//     per pair, on the .skip, and the exit code stays 0. Either file alone is
//     what it always was, an active rule or an optional one, and reports
//     nothing.
{
  const pairs = (result) => bySection(result, 'structure').filter((f) => f.message.includes('sits beside the active'));
  const STRAY = (name) => `sits beside the active rules/${name}.md — the .md is the rule that loads and this .skip does nothing; delete it if it is not wanted`;
  const withRules = (names) => makeWorkspace({}, (r) => {
    for (const name of names) writeFileSync(join(r, '.claude', 'rules', name), 'A rule.\n');
  });

  // One pair, beside a .skip nobody activated.
  const one = withRules(['paired.md', 'paired.md.skip', 'dormant.md.skip']);
  const result = await audit(one);
  assertEq(pairs(result).map((f) => [f.section, f.severity, f.file, f.message]), [
    ['structure', 'info', '.claude/rules/paired.md.skip', STRAY('paired')],
  ], 'rulePairReported: a rule under both names is one info line on the .skip, and a .skip with no active rule reports nothing');
  assertEq(result.summary.exitCode, 0, 'a pair is info — the exit code stays 0');
  assertEq(result.summary.issues, 0, 'and it is never counted as an issue');
  assertTrue(renderReport(result).includes(STRAY('paired')), 'the human report carries the line');
  cleanup(one);

  // Several pairs are several lines, by rule name.
  const several = withRules(['zeta.md', 'zeta.md.skip', 'alpha.md', 'alpha.md.skip']);
  assertEq(pairs(await audit(several)).map((f) => f.file), ['.claude/rules/alpha.md.skip', '.claude/rules/zeta.md.skip'],
    'every pair is its own line, in name order');
  cleanup(several);

  // Either alone: an active rule (the fixture's keep.md is one), a .skip
  // nobody activated, and names that are no pair at all.
  for (const names of [[], ['dormant.md.skip'], ['standalone.md'], ['notes.md', 'notes.md.skip.txt'], ['other.md.skip.txt']]) {
    const root = withRules(names);
    assertEq(pairs(await audit(root)), [], `rules ${JSON.stringify(names)} report no pair`);
    cleanup(root);
  }

  // A .md.skip outside the rules folder has no active twin: under skills/
  // it is a file of the skill's, not a rule waiting beside one.
  const elsewhere = makeWorkspace({}, (r) => {
    writeFileSync(join(r, '.claude', 'skills', 'demo', 'notes.md'), 'notes\n');
    writeFileSync(join(r, '.claude', 'skills', 'demo', 'notes.md.skip'), 'notes\n');
  });
  assertEq(pairs(await audit(elsewhere)), [], 'a .md beside a .md.skip under skills/ is no pair');
  cleanup(elsewhere);
}

// 8a. no roster → no findings, one ✓ line that says the checks are off
{
  const root = makeWorkspace();
  const result = await audit(root);
  assertEq(bySection(result, 'team'), [], 'no roster → no team findings');
  assertEq(result.summary.team.present, false, 'summary records the roster as absent');
  assertTrue(renderReport(result).includes('8. Team identity\n   ✓ no team roster'), 'report says the checks are off');
  cleanup(root);
}

// 8b. the split: alias folder, orphan folder, alias user, someone else's email
{
  const root = teamWorkspace();
  let asked = 0;
  const result = await audit(root, {
    offline: false,
    fetchFn: CURRENT,
    forgeLoginFn: () => { asked++; return 'alex-example'; },
  });
  const team = bySection(result, 'team');
  const files = team.map((f) => `${f.severity} ${f.file}`).sort();
  assertEq(files, [
    'warning .claude/settings.local.json',
    'warning .claude/settings.local.json',
    'warning workspace-context/team-member/alexw/',
    'warning workspace-context/team-member/stray/',
  ], 'alias folder, orphan folder, alias user and email mismatch reported');
  assertTrue(team.some((f) => f.message.includes("--merge-alias alexw")), 'alias folder names the merge command');
  assertTrue(team.some((f) => f.message.includes("--set-user alex --root .")), 'alias user names the switch command');
  assertTrue(team.some((f) => f.message.includes('fixture@example.com') && f.message.includes('sam')),
    'email mismatch names the owner');
  assertTrue(!team.some((f) => f.message.includes('alex-example')), 'the forge login matches the alias owner — no mismatch');
  assertEq(asked, 1, 'the forge is asked once');
  assertEq(result.summary.exitCode, 0, 'team warnings do not fail the audit');
  cleanup(root);
}

// 8c. --offline never asks the forge
{
  const root = teamWorkspace();
  let asked = 0;
  await audit(root, { forgeLoginFn: () => { asked++; return 'x'; } });
  assertEq(asked, 0, '--offline skips the forge login lookup');
  cleanup(root);
}

// 8d. a roster that contradicts itself is an issue
{
  const root = teamWorkspace({ a: { forge: 'same' }, b: { forge: 'SAME' } });
  const result = await audit(root);
  assertTrue(bySection(result, 'team').some((f) => f.severity === 'issue' && f.file === 'workspace.json'),
    'a login given to two members is an issue on workspace.json');
  assertEq(result.summary.exitCode, 1, 'and fails the audit');
  cleanup(root);
}

// 8e. from a task worktree, workspace.user is read at the launcher
{
  const root = teamWorkspace();
  const wtPath = join(root, '.claude', 'worktrees', 'feature-x');
  git(root, ['worktree', 'add', '-q', '-b', 'feature/x', wtPath]);
  const result = await audit(wtPath);
  assertTrue(bySection(result, 'team').some((f) => f.message.includes("--set-user alex --root .")),
    'the launcher’s settings.local.json is checked from a worktree');
  cleanup(root);
}

// 8f. the split from gh:133, built synthetically and repaired end to end.
// One person's context is spread over their own folder (alex/) and an alias
// folder (alexw/, the OS username their machine offered), with tracked files
// in both, `author: alexw` frontmatter in moved and owner-folder files, a
// local-only draft, and a machine still set to the alias. The audit must
// flag it; --merge-alias must plan without touching anything, refuse a
// path present in both folders, then move with history; and once the
// machine is repointed the audit must read clean.
{
  const TM = 'workspace-context/team-member';
  const put = (root, rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const doc = (author, what) =>
    `---\ndescription: ${what}.\nauthor: ${author}\n---\n# ${what}\n\n`
    + 'Several lines of real content, so that git still sees the moved file as a rename\n'
    + 'after its author line changes in the same commit: one line of five is not\n'
    + 'enough of a difference to break the similarity check.\n';
  const root = makeWorkspace({}, (r) => {
    const cfg = JSON.parse(readFileSync(join(r, 'workspace.json'), 'utf8'));
    cfg.workspace.team = {
      alex: { name: 'Alex Example', forge: 'alex-example', gitEmails: ['alex@example.com'], aliases: ['alexw'] },
      sam: { name: 'Sam Example', forge: 'sam-example', gitEmails: ['fixture@example.com'] },
    };
    writeFileSync(join(r, 'workspace.json'), JSON.stringify(cfg, null, 2) + '\n');
    writeFileSync(join(r, '.gitignore'), 'local-only-*\n.claude/settings.local.json\nCLAUDE.local.md\n');
    put(r, `${TM}/alex/research_owner.md`, doc('alex', 'Owner research'));
    put(r, `${TM}/sam/braindump_sam.md`, doc('sam', 'Sam braindump'));
  });
  // Later work from the alias machine, committed: into the alias folder, and
  // one file that landed in the owner's folder but still names the alias.
  git(root, ['config', 'user.email', 'alex@example.com']);
  put(root, `${TM}/alexw/braindump_split.md`, doc('alexw', 'Written from the alias machine'));
  put(root, `${TM}/alexw/sub/handoff_deep.md`, doc('"alexw"', 'Nested handoff'));
  put(root, `${TM}/alex/design_misfiled.md`, doc('alexw', 'Right folder, alias author'));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'work from the alias machine']);
  const splitCommit = git(root, ['rev-parse', 'HEAD']).stdout.trim();
  put(root, `${TM}/alexw/local-only-draft.md`, 'an unfinished draft\n');
  writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ workspace: { user: 'alexw' } }));
  const cli = (...args) => runRoster([...args, '--root', root, '--offline'], { spawnFn: spawnSync });
  const status = () => git(root, ['status', '--porcelain', '--ignored']).stdout;

  // Before: the split is flagged, with the commands that repair it.
  const before = bySection(await audit(root), 'team');
  assertEq(before.map((f) => `${f.severity} ${f.file}`).sort(), [
    'warning .claude/settings.local.json',
    `warning ${TM}/alexw/`,
  ], '8f: the audit flags the alias folder and the alias user');
  assertTrue(before.some((f) => f.message.includes("--merge-alias alexw")), '8f: the folder finding names the merge');

  // Dry run by default: a plan, and nothing on disk or in the index changes.
  const statusBefore = status();
  const dry = cli('--merge-alias', 'alexw');
  assertEq([dry.code, dry.out.dryRun, dry.out.owner], [0, true, 'alex'], '8f: --merge-alias is a dry run by default');
  assertEq(dry.out.moves.map((m) => [m.to, m.tracked]), [
    [`${TM}/alex/braindump_split.md`, true],
    [`${TM}/alex/local-only-draft.md`, false],
    [`${TM}/alex/sub/handoff_deep.md`, true],
  ], '8f: tracked files and the local-only draft are planned');
  assertEq(dry.out.retag, [`${TM}/alex/design_misfiled.md`], '8f: the owner-folder file naming the alias is planned');
  assertEq(status(), statusBefore, '8f: the dry run changed nothing');

  // A path in both folders stops the merge before anything moves.
  put(root, `${TM}/alex/sub/handoff_deep.md`, 'a second copy\n');
  const clash = cli('--merge-alias', 'alexw');
  assertEq([clash.code, clash.out.conflicts.map((c) => c.to)], [1, [`${TM}/alex/sub/handoff_deep.md`]],
    '8f: the dry run reports the conflict and exits 1');
  const statusClash = status();
  let refused = null;
  try { cli('--merge-alias', 'alexw', '--apply'); } catch (err) { refused = err; }
  assertTrue(refused && /already exist/.test(refused.message), '8f: --apply refuses on a conflict');
  assertEq(status(), statusClash, '8f: the refusal moved nothing');
  assertTrue(existsSync(join(root, TM, 'alexw', 'braindump_split.md')), '8f: the alias folder is untouched');
  rmSync(join(root, TM, 'alex', 'sub'), { recursive: true });

  // --apply: git renames, history followable, authors fixed, folder gone.
  const applied = cli('--merge-alias', 'alexw', '--apply').out.result;
  assertEq([applied.moved, applied.tracked, applied.authorsRewritten, applied.folderRemoved], [3, 2, 3, true],
    '8f: three moves (two tracked), three authors fixed, alias folder removed');
  const staged = git(root, ['diff', '--cached', '--name-status', '-M']).stdout;
  assertTrue(/^R\d+\t.*alexw\/braindump_split\.md\t.*alex\/braindump_split\.md$/m.test(staged)
    && /^R\d+\t.*alexw\/sub\/handoff_deep\.md\t.*alex\/sub\/handoff_deep\.md$/m.test(staged),
    '8f: git stages the tracked moves as renames');
  git(root, ['commit', '-q', '-m', 'chore: merge alexw into alex']);
  for (const rel of ['braindump_split.md', 'sub/handoff_deep.md']) {
    const log = git(root, ['log', '--follow', '--format=%H', '--', `${TM}/alex/${rel}`]).stdout.split('\n');
    assertTrue(log.includes(splitCommit), `8f: git log --follow on alex/${rel} reaches the original commit`);
  }
  for (const rel of ['braindump_split.md', 'sub/handoff_deep.md', 'design_misfiled.md']) {
    const text = readFileSync(join(root, TM, 'alex', rel), 'utf8');
    assertTrue(/^author: "?alex"?$/m.test(text) && !text.includes('alexw'), `8f: alex/${rel} is authored by alex`);
  }
  assertTrue(!existsSync(join(root, TM, 'alexw')), '8f: the alias folder is gone');
  assertTrue(existsSync(join(root, TM, 'alex', 'local-only-draft.md')), '8f: the local-only draft moved with it');

  // After: repoint the machine, and the team section reads clean.
  assertEq(cli('--set-user', 'alex').out.user, 'alex', '8f: the machine is repointed at the owner');
  const after = await audit(root);
  assertEq(bySection(after, 'team'), [], '8f: after the merge the team section is clean');
  assertEq(after.summary.team.present, true, '8f: with the roster still on');
  cleanup(root);
}

// 8g. a finding that offers a choice of fixes keeps them on separate lines
// in the report, indented under the finding: one line is one command to copy
{
  const root = teamWorkspace();
  git(root, ['config', 'user.email', 'laptop@example.com']);
  writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ workspace: { user: 'sam' } }));
  const text = renderReport(await audit(root));
  assertTrue(text.includes(
    "   ⚠ .claude/settings.local.json: git commits here as laptop@example.com, which isn't one of sam's emails "
      + '(fixture@example.com).\n'
      + "    If that's a mistake: git config user.email fixture@example.com\n"
      + "    If it's a new address of yours: node .claude/skills/ulysses/scripts/team-roster.mjs --add sam --email laptop@example.com --root .",
  ), 'the unknown-email finding renders its two fixes on their own lines');
  cleanup(root);
}

// Section 3: a host below the plugin's engines floor (gh:199). Claude Code
// takes the whole plugin off there, skills and hooks alike, so the audit says
// so, from the version the workspace's newest transcript names. A version it
// cannot learn, or a floor it does not read, says nothing.
{
  const withFloor = (engines) => (r) => {
    mkdirSync(join(r, '.claude', 'skills', 'ulysses', '.claude-plugin'), { recursive: true });
    writeFileSync(join(r, '.claude', 'skills', 'ulysses', '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'ulysses', ...(engines === undefined ? {} : { engines: { 'claude-code': engines } }) }) + '\n');
  };
  const floorFindings = (result) => bySection(result, 'structure').filter((f) => f.file === '.claude/skills/ulysses/.claude-plugin/plugin.json');

  const root = makeWorkspace({}, withFloor('>=2.1.331'));
  const below = floorFindings(await audit(root, { hostVersionFn: () => '2.1.330' }));
  assertEq(below.map((f) => f.severity), ['warning'], 'a host below the engines floor is a warning');
  assertTrue(below[0]?.message.includes('2.1.330') && below[0]?.message.includes('2.1.331'), 'which names the host version and the floor');
  assertEq(floorFindings(await audit(root, { hostVersionFn: () => '2.1.331' })), [], 'a host at the floor is fine');
  assertEq(floorFindings(await audit(root, { hostVersionFn: () => '2.2.0' })), [], 'and one above it');
  assertEq(floorFindings(await audit(root, { hostVersionFn: () => null })), [], 'an unknown host version says nothing');
  cleanup(root);

  for (const [what, engines] of [['no engines field', undefined], ['a range it does not read', '^2.1.0']]) {
    const r = makeWorkspace({}, withFloor(engines));
    assertEq(floorFindings(await audit(r, { hostVersionFn: () => '1.0.0' })), [], `${what}: nothing is claimed`);
    cleanup(r);
  }
}

console.log('');
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
