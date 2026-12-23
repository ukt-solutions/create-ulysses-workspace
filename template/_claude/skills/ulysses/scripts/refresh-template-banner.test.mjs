#!/usr/bin/env node
// Unit tests for refresh-template-banner.mjs
// Run: node template/_claude/skills/ulysses/scripts/refresh-template-banner.test.mjs
//
// Every test builds its own workspace under mkdtempSync(os.tmpdir()) and
// runs the CLI against it in a child process. No test reaches the registry:
// a workspace either carries a version cache written a moment ago, which the
// check answers from, or has no template version to check, which stops the
// check before it asks.

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';

const SCRIPT = fileURLToPath(new URL('./refresh-template-banner.mjs', import.meta.url));
const BANNER = 'local-only-template-freshness.md';
// What the update installed, and what the banner it left behind still names.
const INSTALLED = '1.0.0-rc.5';
const PREVIOUS = '1.0.0-rc.4';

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
  if (cond) { passed++; } else { failed++; console.error(`  FAIL: ${msg}`); }
}

// The banner an outdated check wrote before the update, still offering it.
function writeBanner(root, version) {
  writeFileSync(
    join(root, BANNER),
    `## Template update available\n\nYour workspace is on template v${version}; latest on npm is v9.9.9.\nRun \`/maintenance\` for details or \`npx @ulysses-ai/create-workspace@9.9.9 --upgrade\` to apply.\n`,
  );
}

/**
 * A workspace the moment an update has landed: workspace.json names the
 * installed version, and the banner the previous version's check wrote is
 * still on disk. `ambient` sets workspace.versionCheck.ambient, `cache`
 * false leaves no version cache behind, and `mutate(root)` changes the
 * fixture after that.
 */
function makeWorkspace({ ambient = undefined, cache = true, templateVersion = INSTALLED, mutate = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'refresh-banner-test-'));
  const workspace = { name: 'fixture', scratchpadDir: 'workspace-scratchpad', templateVersion };
  if (ambient !== undefined) workspace.versionCheck = { ambient };
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace, repos: {} }, null, 2) + '\n');
  if (cache) {
    // Fresh, and naming the installed version: the check answers from it.
    mkdirSync(join(root, 'workspace-scratchpad'), { recursive: true });
    writeFileSync(
      join(root, 'workspace-scratchpad', '.version-check.json'),
      JSON.stringify({ tags: { latest: INSTALLED }, checkedAt: new Date().toISOString() }),
    );
  }
  writeBanner(root, PREVIOUS);
  if (mutate) mutate(root);
  return root;
}

// The CLI as a skill runs it, from `cwd` — somewhere other than the
// workspace unless a test says so.
function runCli({ args = [], cwd = tmpdir() } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf-8' });
}

const bannerExists = (root) => existsSync(join(root, BANNER));

function cleanup(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log('# refresh-template-banner');

// --root names the workspace: the stale banner goes, and the check's result
// is the output. The cwd holds a workspace in the same state, which stays.
{
  const root = makeWorkspace();
  const bystander = makeWorkspace();
  const r = runCli({ args: ['--root', root], cwd: bystander });
  assertEq(r.status, 0, 'CLI exits 0');
  const out = JSON.parse(r.stdout);
  assertEq(out.status, 'current', 'the workspace is current on the version the cache names');
  assertEq(out.current, INSTALLED, 'the result names the installed version');
  assertEq(r.stderr, '', 'nothing on stderr');
  assertTrue(!bannerExists(root), 'the stale banner is gone from the workspace --root named');
  assertTrue(bannerExists(bystander), 'the workspace in the cwd is not touched');
  cleanup(root);
  cleanup(bystander);
}

// Without --root, the workspace is the cwd
{
  const root = makeWorkspace();
  const r = runCli({ cwd: root });
  assertEq(r.status, 0, 'CLI exits 0 with no --root');
  assertEq(JSON.parse(r.stdout).status, 'current', 'the cwd is checked');
  assertTrue(!bannerExists(root), 'the stale banner is gone from the cwd');
  cleanup(root);
}

// The check is an explicit operator step: workspace.versionCheck.ambient,
// which switches the session-start hook off, does not switch it off
{
  for (const ambient of [false, true]) {
    const root = makeWorkspace({ ambient });
    const r = runCli({ args: ['--root', root] });
    assertEq(r.status, 0, `CLI exits 0 with ambient ${ambient}`);
    assertEq(JSON.parse(r.stdout).status, 'current', `the check runs with ambient ${ambient}`);
    assertTrue(!bannerExists(root), `the stale banner is gone with ambient ${ambient}`);
    cleanup(root);
  }
}

// A check that cannot run reports { error } and still exits 0 — a stale
// banner must never fail an update. The banner here is a directory, so the
// check cannot delete it: the one failure a cached check can run into.
{
  const root = makeWorkspace({
    mutate: (r) => {
      rmSync(join(r, BANNER));
      mkdirSync(join(r, BANNER, 'held'), { recursive: true });
    },
  });
  const r = runCli({ args: ['--root', root] });
  assertEq(r.status, 0, 'a check that cannot run exits 0');
  const out = JSON.parse(r.stdout);
  assertTrue(typeof out.error === 'string' && out.error.length > 0, 'the failure is reported in the result');
  assertTrue(out.status === undefined, 'no status is claimed for a check that did not finish');
  assertEq(r.stderr, '', 'nothing on stderr');
  cleanup(root);
}

// An uninitialized workspace has no version to judge the banner against:
// the check is skipped and the banner stays
{
  const root = makeWorkspace({ templateVersion: '0.0.0' });
  const r = runCli({ args: ['--root', root] });
  assertEq(r.status, 0, 'CLI exits 0 on an uninitialized workspace');
  assertEq(JSON.parse(r.stdout), { skipped: 'uninitialized' }, 'the skip is the result');
  assertTrue(bannerExists(root), 'the banner is left alone with no version to say it is stale');
  cleanup(root);
}

// Bad arguments are the one non-zero exit
{
  for (const args of [['--root'], ['--root', '--wat'], ['--wat'], ['--root', 'x', 'extra']]) {
    const r = runCli({ args });
    assertEq(r.status, 2, `exit 2 for: ${args.join(' ')}`);
    assertTrue(r.stderr.includes('refresh-template-banner:'), 'the message on stderr names the script');
    assertEq(r.stdout, '', 'nothing on stdout');
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
