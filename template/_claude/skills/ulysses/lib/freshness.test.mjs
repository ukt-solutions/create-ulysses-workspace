#!/usr/bin/env node
// Unit tests for freshness.mjs
// Run: node template/_claude/skills/ulysses/lib/freshness.test.mjs
import { refreshIfStale } from './freshness.mjs';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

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

function setupWorkspace({ templateVersion, ambientBlock = '', cache = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'freshness-test-'));
  const wsConfig = {
    workspace: {
      name: 'test',
      scratchpadDir: 'workspace-scratchpad',
      templateVersion,
      ...(ambientBlock ? { versionCheck: { ambient: ambientBlock === 'on' } } : {}),
    },
    repos: {},
  };
  writeFileSync(join(root, 'workspace.json'), JSON.stringify(wsConfig));
  if (cache) {
    const cacheDir = join(root, 'workspace-scratchpad');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, '.version-check.json'), JSON.stringify(cache));
  }
  return root;
}

// Fake fetch that answers with a dist-tags body.
function fakeFetchTags(tags) {
  return async () => ({ ok: true, json: async () => tags });
}

const fakeFetchErr = async () => { throw new Error('offline'); };

// The banner an outdated check writes for a workspace on `version`, as it
// sits on disk after the update it offered has landed.
function writeBanner(root, version) {
  writeFileSync(
    join(root, 'local-only-template-freshness.md'),
    `## Template update available\n\nYour workspace is on template v${version}; latest on npm is v9.9.9.\nRun \`/maintenance\` for details or \`npx @ulysses-ai/create-workspace@9.9.9 --upgrade\` to apply.\n`,
  );
}

console.log('# refreshIfStale');

// Outdated stable workspace, fresh fetch, banner written
{
  const root = setupWorkspace({ templateVersion: '0.13.0' });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.14.0' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'outdated', 'outdated status');
  assertEq(result.current, '0.13.0', 'current version reported');
  assertEq(result.latest, '0.14.0', 'latest version reported');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), true, 'banner file created');
  const banner = readFileSync(join(root, 'local-only-template-freshness.md'), 'utf-8');
  assertEq(banner.includes('v0.13.0'), true, 'banner mentions current');
  assertEq(banner.includes('v0.14.0'), true, 'banner mentions latest');
  assertEq(banner.includes('npx @ulysses-ai/create-workspace@0.14.0 --upgrade'), true, 'banner command is pinned to the version it named');
  assertEq(banner.includes('create-workspace --upgrade'), false, 'banner command is not the bare npx that installs latest');
  const cacheFile = JSON.parse(readFileSync(join(root, 'workspace-scratchpad', '.version-check.json'), 'utf-8'));
  assertEq(cacheFile, { tags: { latest: '0.14.0' }, checkedAt: '2026-04-24T21:00:00.000Z', checkedFor: '0.13.0' },
    'cache stores the raw dist-tags and the version they were fetched for');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Beta workspace with stalled `latest` (the gh:171 bug): compares against beta
{
  const root = setupWorkspace({ templateVersion: '0.19.0-beta.0' });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.13.0', beta: '0.19.0-beta.4' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'outdated', 'beta install outdated against beta tag');
  assertEq(result.latest, '0.19.0-beta.4', 'beta tag chosen over stalled latest');
  const banner = readFileSync(join(root, 'local-only-template-freshness.md'), 'utf-8');
  assertEq(banner.includes('v0.19.0-beta.4'), true, 'banner mentions newer beta');
  assertEq(banner.includes('npx @ulysses-ai/create-workspace@0.19.0-beta.4 --upgrade'), true,
    'banner command is pinned to the beta tag, not to the older latest the bare npx installs');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Beta workspace already on the beta tag, `latest` stalled behind it: current
{
  const root = setupWorkspace({ templateVersion: '0.19.0-beta.4' });
  writeFileSync(join(root, 'local-only-template-freshness.md'), '## stale banner');
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.13.0', beta: '0.19.0-beta.4' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'current', 'current beta not flagged outdated by stalled latest');
  assertEq(result.latest, '0.19.0-beta.4', 'beta tag used for comparison');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), false, 'banner deleted');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Beta workspace, `latest` is a higher stable: outdated against latest
{
  const root = setupWorkspace({ templateVersion: '0.19.0-beta.0' });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.20.0', beta: '0.19.0-beta.4' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'outdated', 'beta install outdated against higher stable');
  assertEq(result.latest, '0.20.0', 'higher stable latest chosen');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Stable workspace with newer beta available: current, prerelease reported, no banner
{
  const root = setupWorkspace({ templateVersion: '0.19.0' });
  writeFileSync(join(root, 'local-only-template-freshness.md'), '## stale banner');
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.19.0', beta: '0.20.0-beta.1' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'current', 'newer beta does not make stable install stale');
  assertEq(result.latest, '0.19.0', 'stable install compares against latest');
  assertEq(result.prerelease, '0.20.0-beta.1', 'newer beta reported as prerelease');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), false, 'no banner for prerelease-only lead');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Stable workspace with no beta lead: current, prerelease null
{
  const root = setupWorkspace({ templateVersion: '0.14.0' });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.14.0' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'current', 'current status');
  assertEq(result.prerelease, null, 'no prerelease reported');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Beta workspace on the newest beta, a release candidate is out: current, the
// rc offered as prerelease, no banner
{
  const root = setupWorkspace({ templateVersion: '0.26.0-beta.0' });
  writeFileSync(join(root, 'local-only-template-freshness.md'), '## stale banner');
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.25.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.0' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'current', 'a release candidate does not make a beta workspace look outdated');
  assertEq(result.latest, '0.26.0-beta.0', 'beta install still compares against the beta tag');
  assertEq(result.prerelease, '1.0.0-rc.0', 'release candidate reported as prerelease');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), false, 'stale banner removed, none written, for a prerelease-only lead');
  const cacheFile = JSON.parse(readFileSync(join(root, 'workspace-scratchpad', '.version-check.json'), 'utf-8'));
  assertEq(cacheFile.tags, { latest: '0.25.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.0' }, 'cache keeps the rc tag beside the others');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// The same workspace inside the cache TTL: the cached rc tag is offered
// without a fetch
{
  const root = setupWorkspace({
    templateVersion: '0.26.0-beta.0',
    cache: { tags: { latest: '0.25.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.0' }, checkedAt: '2026-04-24T20:00:00Z' },
  });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchErr,
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'current', 'cached rc does not make the workspace outdated');
  assertEq(result.prerelease, '1.0.0-rc.0', 'cached rc tag surfaced as prerelease');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), false, 'no banner from the cached rc');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Beta workspace, stale rc tag (below beta): current, nothing offered
{
  const root = setupWorkspace({ templateVersion: '0.26.0-beta.0' });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.25.0-beta.0', beta: '0.26.0-beta.0', rc: '0.25.0-rc.0' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'current', 'stale rc tag leaves the workspace current');
  assertEq(result.prerelease, null, 'an rc below the beta tag is not offered');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Beta workspace behind the beta tag while an rc is out: outdated against beta
{
  const root = setupWorkspace({ templateVersion: '0.25.0-beta.0' });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.25.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.0' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'outdated', 'beta workspace behind the beta tag is outdated against it');
  assertEq(result.latest, '0.26.0-beta.0', 'the beta tag is the upgrade; the rc does not displace it');
  const banner = readFileSync(join(root, 'local-only-template-freshness.md'), 'utf-8');
  assertEq(banner.includes('npx @ulysses-ai/create-workspace@0.26.0-beta.0 --upgrade'), true, 'banner command is pinned to the beta tag');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Stable workspace with an rc above both latest and beta: the rc is the prerelease
{
  const root = setupWorkspace({ templateVersion: '1.0.0' });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '1.0.0', beta: '1.0.1-beta.0', rc: '1.1.0-rc.0' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'current', 'rc does not make a stable workspace stale');
  assertEq(result.latest, '1.0.0', 'stable install compares against latest');
  assertEq(result.prerelease, '1.1.0-rc.0', 'the higher of beta and rc is reported as prerelease');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), false, 'no banner for a stable workspace with a release candidate');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// rc workspace on the rc tag: current, offered nothing
{
  const root = setupWorkspace({ templateVersion: '1.0.0-rc.0' });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.26.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.0' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'current', 'rc workspace compares against the rc tag');
  assertEq(result.latest, '1.0.0-rc.0', 'rc tag used for comparison');
  assertEq(result.prerelease, null, 'rc workspace is offered nothing');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Fresh cache, no fetch happens
{
  const root = setupWorkspace({
    templateVersion: '0.13.0',
    cache: { tags: { latest: '0.14.0' }, checkedAt: '2026-04-24T20:00:00Z' },
  });
  let fetchCalled = false;
  await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; return { ok: true, json: async () => ({ latest: '0.14.0' }) }; },
    nowFn: () => new Date('2026-04-24T21:00:00Z'), // 1h after cache
  });
  assertEq(fetchCalled, false, 'fresh cache skips fetch');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), true, 'banner still written from cache');
  assertEq(readFileSync(join(root, 'local-only-template-freshness.md'), 'utf-8').includes('npx @ulysses-ai/create-workspace@0.14.0 --upgrade'), true,
    'banner written from the cache carries the pinned command too');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Pre-dist-tag cache shape is treated as no cache: refetch and rewrite
{
  const root = setupWorkspace({
    templateVersion: '0.13.0',
    cache: { latestVersion: '0.14.0', checkedAt: '2026-04-24T20:00:00Z' },
  });
  let fetchCalled = false;
  await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; return { ok: true, json: async () => ({ latest: '0.14.0' }) }; },
    nowFn: () => new Date('2026-04-24T21:00:00Z'), // cache would be fresh if the shape were accepted
  });
  assertEq(fetchCalled, true, 'legacy cache shape triggers refetch');
  const cacheFile = JSON.parse(readFileSync(join(root, 'workspace-scratchpad', '.version-check.json'), 'utf-8'));
  assertEq(cacheFile.tags, { latest: '0.14.0' }, 'cache rewritten in dist-tag shape');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Stale cache triggers fetch
{
  const root = setupWorkspace({
    templateVersion: '0.13.0',
    cache: { tags: { latest: '0.13.5' }, checkedAt: '2026-04-20T20:00:00Z' },
  });
  let fetchCalled = false;
  await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; return { ok: true, json: async () => ({ latest: '0.14.0' }) }; },
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(fetchCalled, true, 'stale cache triggers fetch');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// An upgrade lands inside the TTL (the gh:285 bug). The cache is a minute
// old and still names the version the workspace has left. It was written by
// a template before caches recorded the version they were fetched for, so
// nothing ties it to the install: it is stale by version, and refreshed
// whatever its age
{
  const root = setupWorkspace({
    templateVersion: '1.0.0-rc.8', // upgraded from 1.0.0-rc.6 since the cache was written
    cache: { tags: { latest: '0.26.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.6' }, checkedAt: '2026-04-24T20:59:00Z' },
  });
  let fetchCalled = false;
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; return { ok: true, json: async () => ({ latest: '0.26.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.8' }) }; },
    nowFn: () => new Date('2026-04-24T21:00:00Z'), // 1m after cache
  });
  assertEq(fetchCalled, true, 'a cache naming a version below the installed one, with no record of the install, triggers a fetch');
  assertEq(result.status, 'current', 'the workspace is judged against the refreshed tags');
  assertEq(result.latest, '1.0.0-rc.8', 'the version the registry names is reported, not the one the cache held');
  const cacheFile = JSON.parse(readFileSync(join(root, 'workspace-scratchpad', '.version-check.json'), 'utf-8'));
  assertEq(cacheFile, { tags: { latest: '0.26.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.8' }, checkedAt: '2026-04-24T21:00:00.000Z', checkedFor: '1.0.0-rc.8' },
    'cache rewritten from the refreshed tags, recording the version they were fetched for');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// The same once caches carry that record. This one was fetched for the
// version the workspace has left since, and having been fetched for another
// version is what makes it stale
{
  const root = setupWorkspace({
    templateVersion: '1.0.0-rc.8', // upgraded from 1.0.0-rc.6 since the cache was written
    cache: { tags: { latest: '0.26.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.6' }, checkedAt: '2026-04-24T20:59:00Z', checkedFor: '1.0.0-rc.6' },
  });
  let fetchCalled = false;
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; return { ok: true, json: async () => ({ latest: '0.26.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.8' }) }; },
    nowFn: () => new Date('2026-04-24T21:00:00Z'), // 1m after cache
  });
  assertEq(fetchCalled, true, 'a cache fetched for a version the workspace has left triggers a fetch');
  assertEq(result.status, 'current', 'the workspace is judged against the refreshed tags');
  assertEq(result.latest, '1.0.0-rc.8', 'the version the registry names is reported, not the one the cache held');
  const cacheFile = JSON.parse(readFileSync(join(root, 'workspace-scratchpad', '.version-check.json'), 'utf-8'));
  assertEq(cacheFile, { tags: { latest: '0.26.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.8' }, checkedAt: '2026-04-24T21:00:00.000Z', checkedFor: '1.0.0-rc.8' },
    'the record now names the installed version');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// The same cache, the registry unreachable. The fetch is attempted all the
// same; its failure keeps the cache and its check time exactly as they were,
// and the old tags are compared, as after any failed fetch
{
  const root = setupWorkspace({
    templateVersion: '1.0.0-rc.8',
    cache: { tags: { latest: '0.26.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.6' }, checkedAt: '2026-04-24T20:59:00Z' },
  });
  const cachePath = join(root, 'workspace-scratchpad', '.version-check.json');
  const cacheBefore = readFileSync(cachePath, 'utf-8');
  let fetchCalled = false;
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; throw new Error('offline'); },
    nowFn: () => new Date('2026-04-24T21:00:00Z'), // 1m after cache
  });
  assertEq(fetchCalled, true, 'the fetch is attempted all the same');
  assertEq(result, { status: 'current', current: '1.0.0-rc.8', latest: '1.0.0-rc.6', prerelease: null, checkedAt: '2026-04-24T20:59:00Z' },
    'offline, the old tags are compared as they are: the install is ahead of the version they name');
  assertEq(readFileSync(cachePath, 'utf-8'), cacheBefore, 'a failed fetch leaves the cache as it was');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// A fresh cache naming the installed version is not behind it: no fetch
{
  const root = setupWorkspace({
    templateVersion: '1.0.0-rc.8',
    cache: { tags: { latest: '0.26.0-beta.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.8' }, checkedAt: '2026-04-24T20:59:00Z' },
  });
  let fetchCalled = false;
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; throw new Error('must not fetch'); },
    nowFn: () => new Date('2026-04-24T21:00:00Z'), // 1m after cache
  });
  assertEq(fetchCalled, false, 'a fresh cache naming the installed version skips fetch');
  assertEq(result.status, 'current', 'current from the cache alone');
  assertEq(result.latest, '1.0.0-rc.8', 'the cached rc tag was compared against');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// The same on the beta channel, where the rc tag is no comparison: the
// cache names the beta the workspace has left, and the rc published since
// is offered once the cache is refreshed
{
  const root = setupWorkspace({
    templateVersion: '0.26.0-beta.1', // upgraded from 0.26.0-beta.0 since the cache was written
    cache: { tags: { latest: '0.25.0', beta: '0.26.0-beta.0', rc: '1.0.0-rc.0' }, checkedAt: '2026-04-24T20:59:00Z' },
  });
  let fetchCalled = false;
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; return { ok: true, json: async () => ({ latest: '0.25.0', beta: '0.26.0-beta.1', rc: '1.0.0-rc.1' }) }; },
    nowFn: () => new Date('2026-04-24T21:00:00Z'), // 1m after cache
  });
  assertEq(fetchCalled, true, 'a beta cache naming a version below the installed one triggers a fetch');
  assertEq(result.status, 'current', 'the refreshed beta tag names the installed version');
  assertEq(result.latest, '0.26.0-beta.1', 'a beta install is compared against the beta tag, not the rc beside it');
  assertEq(result.prerelease, '1.0.0-rc.1', 'the rc published since the cache was written is offered');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// A workspace ahead of its channel's tag — a build not yet published — is
// not asked about on every check. The cache was fetched for the installed
// version: the registry has already been heard from about it, and its
// answer stands for the rest of the TTL
{
  const root = setupWorkspace({
    templateVersion: '1.0.0-rc.9',
    cache: { tags: { rc: '1.0.0-rc.8' }, checkedAt: '2026-04-24T20:59:00Z', checkedFor: '1.0.0-rc.9' },
  });
  let fetchCalled = false;
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; throw new Error('must not fetch'); },
    nowFn: () => new Date('2026-04-24T21:00:00Z'), // 1m after cache
  });
  assertEq(fetchCalled, false, 'a cache fetched for the installed version is kept, though its tags name less');
  assertEq(result.status, 'current', 'current from the cache alone');
  assertEq(result.latest, '1.0.0-rc.8', 'the cached rc tag was compared against');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Three checks in a row while ahead of the tag, from either cache that has
// not heard about the installed version: none at all, or one written before
// caches recorded the version they were fetched for. The first check
// fetches and records; the registry is still behind, and the next two stand
// on that answer
{
  for (const [start, cache] of [
    ['no cache', null],
    ['a cache without the record', { tags: { rc: '1.0.0-rc.8' }, checkedAt: '2026-04-24T20:59:00Z' }],
  ]) {
    const root = setupWorkspace({ templateVersion: '1.0.0-rc.9', cache });
    let fetches = 0;
    const results = [];
    for (const time of ['2026-04-24T21:00:00Z', '2026-04-24T21:05:00Z', '2026-04-24T21:10:00Z']) {
      results.push(await refreshIfStale({
        workspaceRoot: root,
        ttlMs: 86400000,
        fetchFn: async () => { fetches++; return { ok: true, json: async () => ({ rc: '1.0.0-rc.8' }) }; },
        nowFn: () => new Date(time),
      }));
    }
    assertEq(fetches, 1, `${start}: three checks while ahead of the tag fetch once`);
    assertEq(results.map((r) => `${r.status} ${r.latest}`), ['current 1.0.0-rc.8', 'current 1.0.0-rc.8', 'current 1.0.0-rc.8'],
      `${start}: every check answers with the registry's tag`);
    const cacheFile = JSON.parse(readFileSync(join(root, 'workspace-scratchpad', '.version-check.json'), 'utf-8'));
    assertEq(cacheFile, { tags: { rc: '1.0.0-rc.8' }, checkedAt: '2026-04-24T21:00:00.000Z', checkedFor: '1.0.0-rc.9' },
      `${start}: the cache records the version it was fetched for`);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// The record spares the registry inside the TTL only: a day later the same
// cache is fetched again like any other
{
  const root = setupWorkspace({
    templateVersion: '1.0.0-rc.9',
    cache: { tags: { rc: '1.0.0-rc.8' }, checkedAt: '2026-04-23T20:00:00Z', checkedFor: '1.0.0-rc.9' },
  });
  let fetchCalled = false;
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; return { ok: true, json: async () => ({ rc: '1.0.0-rc.9' }) }; },
    nowFn: () => new Date('2026-04-24T21:00:00Z'), // 25h after cache
  });
  assertEq(fetchCalled, true, 'a cache past its TTL is fetched again, record or no record');
  assertEq(result.latest, '1.0.0-rc.9', 'the refreshed tags are compared');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Cached beta tag still applies after an in-TTL upgrade from beta to stable
{
  const root = setupWorkspace({
    templateVersion: '0.20.0', // upgraded to stable inside the cache TTL
    cache: { tags: { latest: '0.20.0', beta: '0.21.0-beta.3' }, checkedAt: '2026-04-24T20:00:00Z' },
  });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchErr,
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'current', 'stable install not compared against cached beta');
  assertEq(result.latest, '0.20.0', 'cached latest tag used for stable install');
  assertEq(result.prerelease, '0.21.0-beta.3', 'cached beta surfaced as prerelease');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), false, 'no banner from channel mismatch');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Stale cache + offline: keep cached tags, return unknown only if no cache
{
  const root = setupWorkspace({
    templateVersion: '0.13.0',
    cache: { tags: { latest: '0.13.9' }, checkedAt: '2026-04-20T20:00:00Z' },
  });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchErr,
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'outdated', 'falls back to cached value when offline');
  assertEq(result.latest, '0.13.9', 'cached value used');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// No cache + offline: status unknown
{
  const root = setupWorkspace({ templateVersion: '0.13.0' });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchErr,
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'unknown', 'unknown when no cache and offline');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// A banner outlives the update it offered. It says which version the
// workspace was on, and that needs no registry to check: templateVersion has
// moved on, so the banner describes an install that is gone and is deleted,
// though the check itself is unknown. This is the sequence as it happens.
{
  const root = setupWorkspace({ templateVersion: '1.0.0-rc.4' });
  const before = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.26.0-beta.0', rc: '1.0.0-rc.5' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(before.status, 'outdated', 'the workspace is outdated before the update');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), true, 'the outdated check wrote its banner');
  // The update lands: templateVersion moves on, and the next check finds no
  // cache and no registry.
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({
    workspace: { name: 'test', scratchpadDir: 'workspace-scratchpad', templateVersion: '1.0.0-rc.5' },
    repos: {},
  }));
  rmSync(join(root, 'workspace-scratchpad'), { recursive: true, force: true });
  const after = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchErr,
    nowFn: () => new Date('2026-04-25T09:00:00Z'),
  });
  assertEq(after, { status: 'unknown', current: '1.0.0-rc.5', latest: null, checkedAt: null, bannerCleared: true },
    'unknown without a registry, with the banner the update left behind reported cleared');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), false, 'the banner the update left behind is deleted');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// No cache + offline, a banner naming a version older than templateVersion:
// deleted
{
  const root = setupWorkspace({ templateVersion: '1.0.0-rc.5' });
  writeBanner(root, '1.0.0-rc.4');
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchErr,
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.status, 'unknown', 'still unknown: nothing was compared');
  assertEq(result.bannerCleared, true, 'the cleared banner is reported');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), false, 'banner naming the version before an update is deleted');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// No cache + offline, a banner naming the current templateVersion: kept,
// there being nothing to disprove it with
{
  const root = setupWorkspace({ templateVersion: '1.0.0-rc.5' });
  writeBanner(root, '1.0.0-rc.5');
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchErr,
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result, { status: 'unknown', current: '1.0.0-rc.5', latest: null, checkedAt: null }, 'unknown, and nothing reported cleared');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), true, 'banner naming the current version is kept');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// A banner whose version cannot be read is as good as naming another one
{
  const root = setupWorkspace({ templateVersion: '1.0.0-rc.5' });
  writeFileSync(join(root, 'local-only-template-freshness.md'), '## stale banner');
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchErr,
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.bannerCleared, true, 'an unreadable banner is reported cleared');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), false, 'banner with no version to read is deleted');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// No cache + offline and no banner: the result carries no bannerCleared
{
  const root = setupWorkspace({ templateVersion: '1.0.0-rc.5' });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchErr,
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result, { status: 'unknown', current: '1.0.0-rc.5', latest: null, checkedAt: null }, 'result shape unchanged with no banner to clear');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// The other unknown: cached tags with nothing comparable for the channel.
// The banner rule is the same, and the cache's own check time is reported
{
  const root = setupWorkspace({
    templateVersion: '1.0.0',
    cache: { tags: { beta: '1.1.0-beta.0' }, checkedAt: '2026-04-24T20:00:00Z' }, // no latest for a stable install
  });
  writeBanner(root, '0.26.0');
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchErr,
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result, { status: 'unknown', current: '1.0.0', latest: null, checkedAt: '2026-04-24T20:00:00Z', bannerCleared: true },
    'unknown with nothing comparable cached, the banner cleared');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), false, 'banner naming the version before an update is deleted from the cache alone');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Nothing comparable cached for the channel is not a version the install is
// ahead of: inside the TTL the cache is kept and nothing is fetched
{
  const root = setupWorkspace({
    templateVersion: '1.0.0',
    cache: { tags: { beta: '1.1.0-beta.0' }, checkedAt: '2026-04-24T20:59:00Z' }, // no latest for a stable install
  });
  let fetchCalled = false;
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; return { ok: true, json: async () => ({ latest: '1.0.0' }) }; },
    nowFn: () => new Date('2026-04-24T21:00:00Z'), // 1m after cache
  });
  assertEq(fetchCalled, false, 'a cache with nothing to compare against is refreshed on age alone');
  assertEq(result, { status: 'unknown', current: '1.0.0', latest: null, checkedAt: '2026-04-24T20:59:00Z' }, 'unknown, as before');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// A fresh cache naming the new templateVersion settles it by comparison:
// the workspace is current and the banner the old version left is deleted,
// with no fetch
{
  const root = setupWorkspace({
    templateVersion: '1.0.0-rc.5',
    cache: { tags: { latest: '0.26.0-beta.0', rc: '1.0.0-rc.5' }, checkedAt: '2026-04-24T20:00:00Z' },
  });
  writeBanner(root, '1.0.0-rc.4');
  let fetchCalled = false;
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: async () => { fetchCalled = true; throw new Error('must not fetch'); },
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(fetchCalled, false, 'fresh cache skips fetch');
  assertEq(result.status, 'current', 'the workspace is on the version the cache names');
  assertEq(result.latest, '1.0.0-rc.5', 'the rc tag was compared against');
  assertEq(existsSync(join(root, 'local-only-template-freshness.md')), false, 'banner naming the version before an update is deleted');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Uninitialized workspace (templateVersion missing)
{
  const root = mkdtempSync(join(tmpdir(), 'freshness-test-'));
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace: {}, repos: {} }));
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.14.0' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.skipped, 'uninitialized', 'uninitialized workspace skipped');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// templateVersion 0.0.0 treated as uninitialized
{
  const root = setupWorkspace({ templateVersion: '0.0.0' });
  const result = await refreshIfStale({
    workspaceRoot: root,
    ttlMs: 86400000,
    fetchFn: fakeFetchTags({ latest: '0.14.0' }),
    nowFn: () => new Date('2026-04-24T21:00:00Z'),
  });
  assertEq(result.skipped, 'uninitialized', '0.0.0 treated as uninitialized');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
