import './require-node.mjs';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { compareVersions, getLatestVersion, pickComparisonVersion, readCache, writeCache } from './registry-check.mjs';

const BANNER_FILENAME = 'local-only-template-freshness.md';
const CACHE_FILENAME = '.version-check.json';

// The banner's record of the version the workspace was on when it was
// written: what follows this phrase, up to the semicolon after the version.
const BANNER_VERSION = /Your workspace is on template v([^;\n]+);/;

/**
 * Whether the banner at `bannerPath` outlived the install it describes: it
 * exists, and the version it names is not `current` — another version, or
 * none that can be read from it. A missing banner does not qualify, as
 * there is nothing to delete.
 */
function bannerOutlivedInstall(bannerPath, current) {
  if (!existsSync(bannerPath)) return false;
  let text;
  try {
    text = readFileSync(bannerPath, 'utf-8');
  } catch {
    text = null; // unreadable: no version can be read from it
  }
  const named = text === null ? null : BANNER_VERSION.exec(text);
  return named === null || named[1] !== current;
}

/**
 * The result of a check that had nothing to compare against, after removing
 * a banner that outlived its install (see refreshIfStale).
 */
function unknownResult({ current, checkedAt, bannerPath }) {
  const result = { status: 'unknown', current, latest: null, checkedAt };
  if (bannerOutlivedInstall(bannerPath, current)) {
    unlinkSync(bannerPath);
    result.bannerCleared = true;
  }
  return result;
}

/**
 * Refresh the version cache if stale, then write or delete the banner file
 * based on a comparison of workspace.templateVersion to the npm dist-tag
 * matching its release channel (see pickComparisonVersion). The banner an
 * `outdated` result writes names that version in its command as well: a
 * bare `npx @ulysses-ai/create-workspace` can run an older copy from npx's
 * cache, and `latest` can be behind the version just named when the
 * workspace is on a pre-release.
 *
 * The banner also says which version the workspace is on, and that much
 * needs no registry. When there is nothing to compare against — no cache
 * and the registry unreachable, or cached tags without one for the
 * workspace's channel — the result is `unknown`, but a banner naming a
 * version other than the current templateVersion, or one whose version
 * cannot be read, is deleted all the same: it describes an install that is
 * gone, an update that has landed, and would keep offering itself. A banner
 * naming the current version is left alone, there being no basis to call it
 * wrong. The result carries `bannerCleared: true` when a banner was deleted
 * this way.
 *
 * The cache is stale by age and by version. An upgrade can land inside the
 * TTL, and a cache fetched for another version of the workspace cannot say
 * whether a newer build has followed the one installed: when its tags name,
 * for the workspace's channel, a version below the installed one, and it
 * was not fetched for the installed version, it is refreshed whatever its
 * age. Each cache records the templateVersion it was fetched for
 * (`checkedFor`), which keeps a workspace ahead of its channel's tag — a
 * build not yet published — to one fetch per TTL rather than one per check.
 * A cache from before the field counts as fetched for another version, and
 * so is refreshed once when the install has passed it. The cache stores the
 * raw dist-tags rather than the chosen version, so a channel switch between
 * cache write and read (e.g. an upgrade from a beta to a stable release
 * inside the TTL) still picks the right tag.
 *
 * Returns:
 *   { status: 'outdated', current, latest, checkedAt }
 *   { status: 'current',  current, latest, prerelease, checkedAt }
 *   { status: 'unknown',  current, latest: null, checkedAt, bannerCleared? }
 *   { skipped: 'no-workspace-json' } | { skipped: 'uninitialized' }
 *
 * `prerelease` on a current workspace is a pre-release dist-tag that
 * outruns the `latest` reported beside it, the version the workspace
 * compared against: the `rc` build for a workspace on the newest beta, the
 * newer of `beta` and `rc` for one on a stable release. It is information
 * only: it never marks the install stale, and it never reaches the banner,
 * which exists to tell an outdated workspace to upgrade. /maintenance is
 * where a pre-release is reported.
 *
 * Pure I/O is parameterized via fetchFn / nowFn for testability.
 */
export async function refreshIfStale({
  workspaceRoot,
  ttlMs,
  fetchFn = fetch,
  nowFn = () => new Date(),
}) {
  const wsConfigPath = join(workspaceRoot, 'workspace.json');
  let wsConfig;
  try {
    wsConfig = JSON.parse(readFileSync(wsConfigPath, 'utf-8'));
  } catch {
    return { skipped: 'no-workspace-json' };
  }
  const current = wsConfig?.workspace?.templateVersion;
  if (!current || current === '0.0.0') {
    return { skipped: 'uninitialized' };
  }

  const scratchpadDir = wsConfig?.workspace?.scratchpadDir || 'workspace-scratchpad';
  const cachePath = join(workspaceRoot, scratchpadDir, CACHE_FILENAME);
  const bannerPath = join(workspaceRoot, BANNER_FILENAME);

  let cache = readCache(cachePath);
  const now = nowFn();
  const cacheAgeMs = cache?.checkedAt ? now.getTime() - new Date(cache.checkedAt).getTime() : Infinity;
  // Stale by age, or by version: the cached tags name, for the workspace's
  // channel, a version below the one installed, and were not fetched for
  // the installed version. Naming nothing comparable for the channel is not
  // that, and leaves the cache to its age.
  const cachedComparison = pickComparisonVersion(current, cache?.tags).version;
  const stale = cacheAgeMs > ttlMs
    || (cachedComparison !== null
      && cache.checkedFor !== current
      && compareVersions(current, cachedComparison) > 0);

  if (stale) {
    const fresh = await getLatestVersion({ current, fetchFn });
    if (fresh.version) {
      cache = { tags: fresh.tags, checkedAt: now.toISOString(), checkedFor: current };
      writeCache(cachePath, cache);
    }
    // On fetch error, keep whatever cache we already had (could be null).
  }

  if (!cache) {
    // No cache and offline (or fetch error).
    return unknownResult({ current, checkedAt: null, bannerPath });
  }

  const { version: latest, prerelease } = pickComparisonVersion(current, cache.tags);
  if (!latest) {
    // Cached tags carry nothing comparable for this channel. Refuse to
    // guess rather than compare against the wrong tag.
    return unknownResult({ current, checkedAt: cache.checkedAt, bannerPath });
  }
  const cmp = compareVersions(current, latest);
  if (cmp < 0) {
    writeFileSync(
      bannerPath,
      `## Template update available\n\nYour workspace is on template v${current}; latest on npm is v${latest}.\nRun \`/maintenance\` for details or \`npx @ulysses-ai/create-workspace@${latest} --upgrade\` to apply.\n`,
    );
    return { status: 'outdated', current, latest, checkedAt: cache.checkedAt };
  } else {
    if (existsSync(bannerPath)) unlinkSync(bannerPath);
    return { status: 'current', current, latest, prerelease, checkedAt: cache.checkedAt };
  }
}
