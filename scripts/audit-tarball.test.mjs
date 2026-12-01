#!/usr/bin/env node
// Tests for the pure checks in audit-tarball.mjs: which packed paths are
// forbidden, and how many hooks the plugin ships. The full audit runs from
// `npm test` against the real tarball; these cases pin the rules themselves.
// Run: node scripts/audit-tarball.test.mjs

import { checkForbiddenFiles, countShippedHooks } from './audit-tarball.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = 0;
let passed = 0;
function check(label, ok, extra = '') {
  if (ok) passed++;
  else { failed++; console.error(`  FAIL: ${label}${extra ? `\n    ${extra}` : ''}`); }
}

console.log('# checkForbiddenFiles');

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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
