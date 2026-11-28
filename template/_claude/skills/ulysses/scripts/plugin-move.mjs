// The map between the layout a workspace had before the Ulysses plugin and the
// layout the plugin installs, for the update that moves it from one to the
// other.
//
// Before 0.30 the template's machinery sat at the top of .claude/: its skills
// directly under .claude/skills/, its agents, hooks, scripts, lib and recipes
// each in a folder of their own. From 0.30 all of it is one plugin at
// .claude/skills/ulysses/. Nothing in a file changed places for any reason of
// its own, so for the update a file at the new path is the same file that sat
// at the old one — which is what lets an update treat a move as "this file
// was updated" rather than as a deletion beside an addition.
//
// This module holds only that correspondence. It is pure: no file is read and
// none is written. classify-update.mjs, template-merge.mjs and
// template-baseline.mjs do the reading and the writing against it.
//
//   legacyPath(pluginPath)     where a plugin file sat before the plugin
//   pluginPath(legacyPath)     the inverse
//   rewriteRegistryKeys(...)   .claude/template-modifications.json keys follow
//   rewriteLegacyPaths(text)   a text's own references follow
//   hookNameFromCommand(cmd)   the hook an old settings.json entry ran

// Where the plugin installs in a workspace.
export const PLUGIN_ROOT = '.claude/skills/ulysses';

// The folders the template kept beside skills/, each moved whole into the
// plugin under its own name.
const MOVED_ROOTS = ['agents', 'hooks', 'scripts', 'lib', 'recipes'];
const MOVED_ROOT_PATTERN = /^(agents|hooks|scripts|lib|recipes)\/(.+)$/;

/**
 * Where a plugin file sat before the plugin, as a path relative to the
 * workspace root — or null when it had no old location.
 *
 * A skill under the plugin's skills/ sat directly under .claude/skills/. A
 * file under agents/, hooks/, scripts/, lib/ or recipes/ sat in that folder
 * at the top of .claude/. The plugin's manifest and its hook registration
 * arrived with the plugin, so they have no old path, and neither does
 * anything that is not a file under the plugin.
 */
export function legacyPath(rel) {
  if (typeof rel !== 'string') return null;
  const prefix = `${PLUGIN_ROOT}/`;
  if (!rel.startsWith(prefix)) return null;
  const rest = rel.slice(prefix.length);

  const skill = /^skills\/([^/]+)\/(.+)$/.exec(rest);
  if (skill) return `.claude/skills/${skill[1]}/${skill[2]}`;

  const root = MOVED_ROOT_PATTERN.exec(rest);
  if (!root) return null;
  // The registration arrived with the plugin: no workspace had it before.
  if (root[1] === 'hooks' && root[2] === 'hooks.json') return null;
  return `.claude/${root[1]}/${root[2]}`;
}

/**
 * The plugin path a pre-plugin file moved to, as a path relative to the
 * workspace root — or null for anything outside the five folders and the
 * skills folder. A path already under the plugin maps to nothing: it did not
 * move.
 */
export function pluginPath(legacy) {
  if (typeof legacy !== 'string') return null;
  const prefix = `${PLUGIN_ROOT}`;
  if (legacy === prefix || legacy.startsWith(`${prefix}/`)) return null;

  const root = /^\.claude\/(agents|hooks|scripts|lib|recipes)\/(.+)$/.exec(legacy);
  if (root) {
    if (root[1] === 'hooks' && root[2] === 'hooks.json') return null;
    return `${PLUGIN_ROOT}/${root[1]}/${root[2]}`;
  }
  const skill = /^\.claude\/skills\/([^/]+)\/(.+)$/.exec(legacy);
  if (skill) return `${PLUGIN_ROOT}/skills/${skill[1]}/${skill[2]}`;
  return null;
}

// Whether `rel` (a .claude/-relative posix path) is covered by a localFiles
// entry: an exact path, or a glob where `**` spans separators and `*` does
// not. The shapes localFiles needs are these two stars.
export function globMatches(pattern, rel) {
  if (pattern === rel) return true;
  if (!pattern.includes('*')) return false;
  const escaped = pattern.split('**').map(
    (part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'),
  );
  return new RegExp(`^${escaped.join('.*')}$`).test(rel);
}

// The registry's own spelling of a workspace path: relative to .claude/.
const registryKey = (path) => path.replace(/^(\.claude\/)+/, '');

/**
 * Rewrite the keys of a template-modification registry to the paths its files
 * moved to. Returns { registry, rewritten, localFilesHits }; the registry
 * handed in is not changed.
 *
 * Keys are .claude/-relative, as the registry file holds them. A key under
 * agents/, hooks/, scripts/, lib/ or recipes/ names machinery wherever it is,
 * and the whole folder moved, so it is rewritten here on its own. A key under
 * skills/ is another matter: the plugin holds the template's skills in its
 * own skills/ folder, while a workspace's own skills stay where they are, and
 * the two look alike. So a skill key is rewritten only when `movedFrom` names
 * the file — the legacy paths this update moves, relative to the workspace
 * root. Without them no skill key is touched.
 *
 * localFiles is never rewritten: a glob there is the workspace's to write.
 * An entry that matched a moved path is reported in localFilesHits, because
 * from now on it excludes nothing. A key whose new path is already
 * registered is left as it is, so no recorded reason is lost.
 */
export function rewriteRegistryKeys(registry, { movedFrom = [] } = {}) {
  const localFiles = Array.isArray(registry?.localFiles) ? registry.localFiles : [];
  const modifications = registry?.modifications !== null && typeof registry.modifications === 'object' && !Array.isArray(registry.modifications)
    ? registry.modifications
    : {};
  const taken = new Set(Object.keys(modifications));
  const moved = new Set(movedFrom);

  const rewritten = [];
  const out = {};
  for (const [key, reason] of Object.entries(modifications)) {
    const legacy = `.claude/${key}`;
    const next = pluginPath(legacy);
    const nextKey = next === null ? null : registryKey(next);
    const follows = nextKey !== null && (MOVED_ROOTS.includes(key.split('/')[0]) || moved.has(legacy));
    // Each key keeps its place; only its name changes.
    if (follows && !taken.has(nextKey)) {
      out[nextKey] = reason;
      rewritten.push([key, nextKey]);
    } else {
      out[key] = reason;
    }
  }
  rewritten.sort((a, b) => a[0].localeCompare(b[0]));

  const localFilesHits = localFiles.filter(
    (entry) => typeof entry === 'string' && movedFrom.some((path) => globMatches(entry, registryKey(path))),
  );
  return { registry: { localFiles, modifications: out }, rewritten, localFilesHits };
}

// Where the template kept each part of its machinery before the plugin.
const LEGACY_LOCATION = /\.claude\/(scripts|hooks|lib|agents|recipes)\//g;

/**
 * A text's own references to the machinery, moved to where the machinery is
 * now: each `.claude/scripts/` (hooks, lib, agents, recipes) becomes
 * `.claude/skills/ulysses/scripts/` (and so on). Used for one thing only: a
 * skill the operator chooses to keep at its old path as a shadow, so that the
 * project skill owns the bare name — its text still points at the locations
 * it was written for. Already-rewritten paths are left alone, and so is
 * everything under .claude/skills/.
 */
export function rewriteLegacyPaths(text) {
  return text.replace(LEGACY_LOCATION, `${PLUGIN_ROOT}/$1/`);
}

// The hook script an old registration ran, by file name.
const HOOK_IN_COMMAND = /\.claude\/hooks\/([a-z0-9-]+)\.mjs/;

/**
 * The name of the hook an old settings.json entry runs — its script's file
 * name without .mjs — or null when the command runs none. The registrations
 * the old template wrote named the script through a shell expression, with a
 * cygpath fork for Git Bash on Windows; the script's path is plain text at
 * the end of it, and that is what is read. A helper (`_utils.mjs`) is no
 * hook, and neither is the plugin's own registration, which names no
 * .claude/hooks/ path.
 */
export function hookNameFromCommand(cmd) {
  if (typeof cmd !== 'string') return null;
  const match = HOOK_IN_COMMAND.exec(cmd);
  return match === null ? null : match[1];
}
