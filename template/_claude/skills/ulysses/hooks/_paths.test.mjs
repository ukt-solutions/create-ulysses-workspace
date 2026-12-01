// Tests for _paths.mjs, the path arithmetic the hooks module shares: forward
// slashes on every platform, so one spelling serves macOS and Windows.
import assert from 'node:assert/strict';
import { fold, joinPath, isAbsolutePath, inside } from './_paths.mjs';

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL ${name}\n       ${err.message}`);
  }
}

test('fold keeps a POSIX path as it is', () => {
  assert.equal(fold('/ws/repos/app'), '/ws/repos/app');
});

test('fold drops a trailing slash, doubled slashes and "." parts', () => {
  assert.equal(fold('/ws//repos/./app/'), '/ws/repos/app');
});

test('fold folds ".." and never climbs above the root', () => {
  assert.equal(fold('/ws/repos/app/../../workspace-context'), '/ws/workspace-context');
  assert.equal(fold('/ws/../../..'), '/');
  assert.equal(fold('C:\\ws\\..\\..'), 'C:');
});

test('fold turns backslashes into slashes and upper-cases the drive letter', () => {
  assert.equal(fold('c:\\ws\\repos\\app'), 'C:/ws/repos/app');
  assert.equal(fold('C:/ws\\repos/app\\src'), 'C:/ws/repos/app/src');
});

test('fold of the root alone is the root', () => {
  assert.equal(fold('/'), '/');
  assert.equal(fold('C:\\'), 'C:');
});

test('isAbsolutePath knows POSIX and drive-letter paths', () => {
  assert.equal(isAbsolutePath('/ws'), true);
  assert.equal(isAbsolutePath('C:\\ws'), true);
  assert.equal(isAbsolutePath('c:/ws'), true);
  assert.equal(isAbsolutePath('repos/app'), false);
  assert.equal(isAbsolutePath('..\\app'), false);
});

test('joinPath resolves a relative path against the base and keeps an absolute one', () => {
  assert.equal(joinPath('/ws', 'repos/app/../x'), '/ws/repos/x');
  assert.equal(joinPath('C:\\ws', 'repos\\app'), 'C:/ws/repos/app');
  assert.equal(joinPath('/ws', '/elsewhere/a'), '/elsewhere/a');
  assert.equal(joinPath('/ws', 'D:\\other'), 'D:/other');
});

test('inside gives the path under the root, "" for the root itself, null outside', () => {
  assert.equal(inside('/ws', '/ws/repos/app'), 'repos/app');
  assert.equal(inside('/ws', '/ws'), '');
  assert.equal(inside('/ws', '/wsx/repos'), null);
  assert.equal(inside('/ws', '/elsewhere'), null);
});

test('inside compares a drive-letter root without regard to case', () => {
  assert.equal(inside('C:/ws', 'C:/WS/Repos/app'), 'Repos/app');
  assert.equal(inside('C:/ws', 'c:/ws'), '');
  assert.equal(inside('C:/ws', 'D:/ws/repos'), null);
});

test('inside compares a POSIX root exactly', () => {
  assert.equal(inside('/ws', '/WS/repos'), null);
});

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
