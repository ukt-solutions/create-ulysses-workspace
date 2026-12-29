#!/usr/bin/env node
// Tests for the checks in audit-tarball.mjs that need no tarball: what
// template/CLAUDE.md.tmpl must and must not import, the files the tarball may
// not ship (gh:315), and how many hooks the plugin ships.
// Run: node scripts/audit-tarball.test.mjs
//
// The checks read a repository root, a hooks directory or the tarball's file
// list, so every case builds only what they read: a known-good tree first,
// then one thing broken in it, and the case asserts exactly which violations
// that produces. The last block runs the checks against the template this repo
// actually ships. Importing audit-tarball.mjs runs no audit: it needs npm
// pack, and is run by `npm run audit:tarball`. scripts/ is not part of the
// published package.

import { checkCLAUDEMdTmpl, checkForbiddenFiles, countShippedHooks } from './audit-tarball.mjs';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// The template's rules as the file list spells them: forward slashes.
const RULES = 'template/_claude/rules';

let failed = 0;
let passed = 0;
function check(label, ok, extra = '') {
  if (ok) passed++;
  else { failed++; console.error(`  FAIL: ${label}${extra ? `\n    ${extra}` : ''}`); }
}

const write = (root, rel, content) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
};

// CLAUDE.md.tmpl with nothing wrong with it.
const GOOD_TMPL = [
  '## Workspace: {{project-name}}',
  '',
  '## Quick Reference',
  '- `/start-work` to start a task',
  '',
  '## Team Knowledge',
  '@workspace-context/index.md',
  '',
].join('\n');

// A repository root holding only a good template.
function repoWith(tmpl = GOOD_TMPL) {
  const root = mkdtempSync(join(tmpdir(), 'audit-tarball-'));
  write(root, 'template/CLAUDE.md.tmpl', tmpl);
  return root;
}
const cleanup = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

console.log('# checkCLAUDEMdTmpl');

{
  const root = repoWith();
  check('a template importing the shared index is clean', checkCLAUDEMdTmpl(root).length === 0,
    JSON.stringify(checkCLAUDEMdTmpl(root)));
  cleanup(root);
}

const CANONICAL_IMPORT = {
  kind: 'claude-md-tmpl',
  details: '"@workspace-context/canonical.md" import: canonical is generated as a rule at .claude/rules/canonical.md and loads from there, so the import would load it twice',
};
const MISSING_INDEX = { kind: 'claude-md-tmpl', details: 'missing "@workspace-context/index.md" import' };

{
  // The import the template used to carry: canonical loads as a rule now, so
  // it would load twice in a session started at the root.
  const back = repoWith(GOOD_TMPL.replace('@workspace-context/index.md', '@workspace-context/canonical.md\n@workspace-context/index.md'));
  check('the canonical import coming back is a violation', JSON.stringify(checkCLAUDEMdTmpl(back)) === JSON.stringify([CANONICAL_IMPORT]),
    JSON.stringify(checkCLAUDEMdTmpl(back)));
  cleanup(back);

  const swapped = repoWith(GOOD_TMPL.replace('@workspace-context/index.md', '@workspace-context/canonical.md'));
  check('swapped for the index, both are reported', JSON.stringify(checkCLAUDEMdTmpl(swapped)) === JSON.stringify([MISSING_INDEX, CANONICAL_IMPORT]),
    JSON.stringify(checkCLAUDEMdTmpl(swapped)));
  cleanup(swapped);
}

{
  // The index import is required.
  const none = repoWith(GOOD_TMPL.replace('@workspace-context/index.md\n', ''));
  check('a template with no index import is a violation', JSON.stringify(checkCLAUDEMdTmpl(none)) === JSON.stringify([MISSING_INDEX]),
    JSON.stringify(checkCLAUDEMdTmpl(none)));
  cleanup(none);

  const other = repoWith(GOOD_TMPL.replace('@workspace-context/index.md', '@CODEBASE.md'));
  check('another import in its place does not count', JSON.stringify(checkCLAUDEMdTmpl(other)) === JSON.stringify([MISSING_INDEX]),
    JSON.stringify(checkCLAUDEMdTmpl(other)));
  cleanup(other);
}

{
  // What the check asked before, unchanged: the heading, and the size
  // measured as authored, so a CRLF checkout is not read over the ceiling.
  const noHeading = repoWith(GOOD_TMPL.replace('## Quick Reference', '## Shortcuts'));
  check('a missing Quick Reference heading is a violation', JSON.stringify(checkCLAUDEMdTmpl(noHeading)) === JSON.stringify([
    { kind: 'claude-md-tmpl', details: 'missing "## Quick Reference" heading' },
  ]), JSON.stringify(checkCLAUDEMdTmpl(noHeading)));
  cleanup(noHeading);

  const big = repoWith(`${GOOD_TMPL}${'x'.repeat(3000)}\n`);
  const bigBytes = Buffer.byteLength(`${GOOD_TMPL}${'x'.repeat(3000)}\n`, 'utf8');
  check('a template at or over 3000 bytes is a violation naming its size',
    JSON.stringify(checkCLAUDEMdTmpl(big)) === JSON.stringify([{ kind: 'claude-md-tmpl', details: `CLAUDE.md.tmpl is ${bigBytes} bytes (ceiling 3000)` }]),
    JSON.stringify(checkCLAUDEMdTmpl(big)));
  cleanup(big);

  const crlf = repoWith(GOOD_TMPL.replace(/\n/g, '\r\n'));
  check('a CRLF copy of a template under the ceiling is measured as authored', checkCLAUDEMdTmpl(crlf).length === 0,
    JSON.stringify(checkCLAUDEMdTmpl(crlf)));
  cleanup(crlf);
}

console.log('# checkForbiddenFiles');

const packed = (...paths) => paths.map((path) => ({ path }));
const CANONICAL_RULE = { kind: 'forbidden-file', details: `${RULES}/canonical.md [generated canonical rule]` };

{
  const shipped = packed(
    'bin/create.mjs',
    `${RULES}/git-conventions.md`,
    `${RULES}/token-economics.md.skip`,
    'template/CLAUDE.md.tmpl',
    'template/_claude/skills/ulysses/skills/maintenance/SKILL.md',
  );
  check('the files a template may ship are clean', checkForbiddenFiles(shipped).length === 0,
    JSON.stringify(checkForbiddenFiles(shipped)));

  const rule = packed(`${RULES}/canonical.md`);
  check('a canonical rule in the template is forbidden', JSON.stringify(checkForbiddenFiles(rule)) === JSON.stringify([CANONICAL_RULE]),
    JSON.stringify(checkForbiddenFiles(rule)));
  const skip = packed(`${RULES}/canonical.md.skip`);
  check('and so is its .skip', JSON.stringify(checkForbiddenFiles(skip)) === JSON.stringify([
    { kind: 'forbidden-file', details: `${RULES}/canonical.md.skip [generated canonical rule]` },
  ]), JSON.stringify(checkForbiddenFiles(skip)));

  // Only that path. A canonical.md elsewhere is another file, and so is a
  // name that merely starts the same way.
  const alike = packed(
    'template/_claude/skills/ulysses/skills/promote/canonical.md',
    `${RULES}/canonical-conventions.md`,
    `${RULES}/canonical.md.bak`,
    'workspace-context/shared/locked/canonical.md',
  );
  check('a canonical.md anywhere else, or under a longer name, is no violation', checkForbiddenFiles(alike).length === 0,
    JSON.stringify(checkForbiddenFiles(alike)));

  // One list can hold both, and each is reported once, in its own right.
  const both = [...shipped, ...rule, ...skip];
  check('a list with both forbidden copies reports both', JSON.stringify(checkForbiddenFiles(both)) === JSON.stringify([
    CANONICAL_RULE,
    { kind: 'forbidden-file', details: `${RULES}/canonical.md.skip [generated canonical rule]` },
  ]), JSON.stringify(checkForbiddenFiles(both)));
}

{
  // No test file ships: template/.npmignore keeps them out of the tarball,
  // and this check catches one that slips past it, in any of the languages
  // the template's tests are written in.
  const P = 'template/_claude/skills/ulysses';
  for (const path of [`${P}/hooks/register.test.tsx`, `${P}/hooks/register.test.ts`, `${P}/scripts/x.test.mjs`]) {
    const violations = checkForbiddenFiles([{ path }]);
    check(`${path} is a forbidden file`, violations.length === 1 && violations[0].kind === 'forbidden-file', JSON.stringify(violations));
  }
  const fine = checkForbiddenFiles([{ path: `${P}/hooks/register.tsx` }, { path: `${P}/hooks/_function-hooks.mjs` }]);
  check('a hooks module and its name list are not forbidden', fine.length === 0, JSON.stringify(fine));
}

console.log('# countShippedHooks');

{
  const dir = mkdtempSync(join(tmpdir(), 'audit-tarball-'));
  for (const name of ['session-start.mjs', 'workspace-update-check.mjs', '_utils.mjs', 'session-start.test.mjs']) {
    writeFileSync(join(dir, name), '// hook\n');
  }
  check('only non-test, non-underscore .mjs files count', await countShippedHooks(dir) === 2, String(await countShippedHooks(dir)));

  writeFileSync(join(dir, '_function-hooks.mjs'), "export const FUNCTION_HOOKS = Object.freeze(['bash-output-advisory', 'workspace-update-check']);\n");
  check('a name that is both a .mjs hook and a function hook counts once', await countShippedHooks(dir) === 3, String(await countShippedHooks(dir)));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  const empty = mkdtempSync(join(tmpdir(), 'audit-tarball-'));
  mkdirSync(join(empty, 'hooks'));
  check('a hooks dir with nothing in it counts 0', await countShippedHooks(join(empty, 'hooks')) === 0);
  rmSync(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log('# the template this repo ships');

{
  const tmpl = checkCLAUDEMdTmpl();
  check('template/CLAUDE.md.tmpl is clean', tmpl.length === 0, JSON.stringify(tmpl));

  // The rules the template holds, as `npm pack --dry-run` would list them.
  const rulesDir = join(REPO_ROOT, ...RULES.split('/'));
  const listed = readdirSync(rulesDir).map((name) => ({ path: `${RULES}/${name}` }));
  check('the template ships rules', listed.length > 0);
  const forbidden = checkForbiddenFiles(listed);
  check('none of them is the generated canonical rule, or its .skip', forbidden.length === 0, JSON.stringify(forbidden));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
