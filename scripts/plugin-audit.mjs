// The plugin checks behind the tarball audit (scripts/audit-tarball.mjs).
//
// Ulysses ships as a Claude Code skills-dir plugin: template/_claude/skills/
// ulysses/ installs as .claude/skills/ulysses/, and that folder loads as a
// plugin with no install step once it is trusted. These checks hold the three
// properties that make it load, and make its hooks run, on every platform:
//
//   checkPluginManifest      — .claude-plugin/plugin.json parses, names the
//                              plugin "ulysses", carries no version, and no
//                              marketplace.json exists anywhere it would be
//                              read
//   checkHooksExecForm       — hooks.json holds its events under the one
//                              "hooks" key Claude Code reads them from, with
//                              nothing beside it but a description, and every
//                              hook registered is a program and an argument
//                              array (exec form) reaching the script through
//                              ${CLAUDE_PLUGIN_ROOT}, with a timeout in
//                              seconds
//   checkSettingsHasNoHooks  — the template's settings.json registers no
//                              hooks of its own
//   checkNoLegacyPaths       — the plugin's skills and agents name the
//                              machinery where the plugin keeps it, address
//                              the agents through the plugin's namespace, and
//                              keep the plugin-root substitution out of
//                              /workspace-update
//
// Each takes a repository root and returns [{ kind, details }] in the shape
// the audit prints. scripts/ is not part of the published package.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Where the plugin lives in the template, as a path relative to the repo root.
export const PLUGIN_DIR = join('template', '_claude', 'skills', 'ulysses');
const MANIFEST = join(PLUGIN_DIR, '.claude-plugin', 'plugin.json');
const HOOKS_JSON = join(PLUGIN_DIR, 'hooks', 'hooks.json');
const HOOKS_DIR = join(PLUGIN_DIR, 'hooks');
const SETTINGS = join('template', '_claude', 'settings.json');

// Repo-relative paths are printed with forward slashes, as every other audit
// line spells them, whatever the checkout's separator.
const posix = (path) => path.split(sep).join('/');

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

// The reason a JSON file could not be read, for the audit line: a missing
// file and one that does not parse are different faults with different fixes.
function unreadable(err) {
  return err?.code === 'ENOENT' ? 'is missing' : `does not parse (${err?.message ?? err})`;
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// Read a JSON file relative to the root: { value } or { error: details }.
function readJson(root, rel) {
  try {
    return { value: JSON.parse(readFileSync(join(root, rel), 'utf8')) };
  } catch (err) {
    return { error: `${posix(rel)} ${unreadable(err)}` };
  }
}

// Every marketplace.json under `dir`, as paths relative to `base`.
function marketplacesUnder(dir, base, found) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // absent or unreadable: nothing is staged there
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) marketplacesUnder(full, base, found);
    else if (entry.isFile() && entry.name === 'marketplace.json') found.push(posix(relative(base, full)));
  }
}

/**
 * The manifest of the skills-dir plugin, and the absence of a marketplace.
 *
 * No version: a skills-dir plugin loads in place with nothing to install, so
 * a version gates nothing — the version of record is workspace.json's
 * templateVersion — and stamping one at scaffold time would make the file's
 * baseline hash differ between `--init` and `--upgrade`. No marketplace.json:
 * the plugin is the folder itself, and a marketplace beside it would turn an
 * in-place load into something that needs installing.
 */
export function checkPluginManifest(root = REPO_ROOT) {
  const file = posix(MANIFEST);
  const { value: manifest, error } = readJson(root, MANIFEST);
  if (error) return [{ kind: 'plugin-manifest', details: `${file} ${error} — the folder is not a plugin without a manifest` }];
  if (!isPlainObject(manifest)) {
    return [{ kind: 'plugin-manifest', details: `${file} does not hold a JSON object — got ${JSON.stringify(manifest)}` }];
  }

  const violations = [];
  if (manifest.name !== 'ulysses') {
    violations.push({
      kind: 'plugin-manifest',
      details: `${file}: name is ${JSON.stringify(manifest.name)}, must be 'ulysses' — the plugin's skills and agents are addressed through it`,
    });
  }
  if ('version' in manifest) {
    violations.push({
      kind: 'plugin-manifest',
      details: `${file}: carries a version — the version of record is workspace.json's templateVersion; drop the key`,
    });
  }

  // A marketplace is read from the template (which installs as the
  // workspace's .claude/) and from the repo root, including the manifest
  // directory a marketplace of this repo itself would use.
  const found = [];
  marketplacesUnder(join(root, 'template'), root, found);
  for (const dir of [root, join(root, '.claude-plugin')]) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name === 'marketplace.json') found.push(posix(relative(root, join(dir, entry.name))));
      }
    } catch {
      // no such directory at the root: nothing is staged there
    }
  }
  for (const path of found.sort()) {
    violations.push({
      kind: 'plugin-manifest',
      details: `${path}: no marketplace.json — the plugin loads from its folder; a marketplace would make it something to install`,
    });
  }
  return violations;
}

// The one argument a hook entry starts with: the script, under the plugin's
// own hooks directory, reached through the variable Claude Code substitutes.
const HOOK_SCRIPT = /^\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/([a-z0-9-]+)\.mjs$/;

// What marks an entry as a command line rather than a program with arguments.
// Claude Code runs the entry as given — nothing interprets a shell — so any of
// these is either a mistake that will not work, or shell text that would run
// on some platform and not others.
const SHELL_TEXT = [
  ['$(', 'a command substitution'],
  ['`', 'a backtick substitution'],
  ['cygpath', 'cygpath'],
  [';', 'a semicolon'],
];

// The seconds a hook may run for. Claude Code's floor is one second; the
// ceiling is this template's own — a hook holds up the tool call or session
// event it hangs on, and none of them is worth waiting a minute for.
const TIMEOUT_RANGE = 'an integer from 1 to 60 seconds';

/**
 * Why one hook entry is not in exec form, as message strings; empty when it
 * is. Every rule the entry breaks is listed, so fixing one does not reveal
 * the next at the next publish.
 */
function entryViolations(root, hook) {
  if (!isPlainObject(hook)) return [`must be a JSON object — got ${JSON.stringify(hook)}`];

  const out = [];
  const script = '`${CLAUDE_PLUGIN_ROOT}/hooks/<name>.mjs`';
  if (hook.command !== 'node') {
    out.push(`command must be "node" — got ${JSON.stringify(hook.command)}; the program and its arguments are passed separately, never as one command line`);
  }
  if (!Array.isArray(hook.args) || typeof hook.args[0] !== 'string') {
    out.push(`args must be an array whose first element is ${script} — got ${JSON.stringify(hook.args)}`);
  } else {
    const match = HOOK_SCRIPT.exec(hook.args[0]);
    if (!match) {
      out.push(`args[0] must be ${script} — got ${JSON.stringify(hook.args[0])}`);
    } else if (!isFile(join(root, HOOKS_DIR, `${match[1]}.mjs`))) {
      out.push(`args[0] names hooks/${match[1]}.mjs, which does not exist`);
    }
  }
  if (!Number.isInteger(hook.timeout) || hook.timeout < 1 || hook.timeout > 60) {
    out.push(`timeout must be ${TIMEOUT_RANGE} — got ${JSON.stringify(hook.timeout)}`);
  }
  const found = SHELL_TEXT.filter(([text]) => JSON.stringify(hook).includes(text)).map(([, what]) => what);
  if (found.length > 0) {
    out.push(`carries shell text (${found.join(', ')}) — the entry runs as a program with an argument array, and no shell reads it`);
  }
  return out;
}

/**
 * The hooks the plugin registers: in the shape Claude Code reads, and each
 * in exec form.
 *
 * A plugin's hooks.json holds its events under one "hooks" key. At the top
 * level of the file — the shape the value of a settings.json "hooks" key
 * has — they are not hooks at all: `claude plugin validate` rejects the file
 * (HOOKS_MISSING_WRAPPER), and the plugin loads with none. Only "hooks" and
 * a "description" belong at the top level; any other key there, an event
 * that missed the wrapper included, is refused the same way.
 *
 * Under the key, each hook is a program and an argument array. The template
 * used to register them in settings.json as one shell command line per hook,
 * with a cygpath fork for Git Bash on Windows; a plugin hook needs no shell,
 * so there is no quoting and no platform fork, and the timeout is in seconds.
 */
export function checkHooksExecForm(root = REPO_ROOT) {
  const file = posix(HOOKS_JSON);
  const { value: document, error } = readJson(root, HOOKS_JSON);
  if (error) return [{ kind: 'hooks-exec-form', details: `${file} ${error} — without it the plugin registers no hooks` }];
  if (!isPlainObject(document)) {
    return [{ kind: 'hooks-exec-form', details: `${file} does not hold a JSON object — got ${JSON.stringify(document)}` }];
  }

  const violations = [];
  const keys = Object.keys(document);
  if (!('hooks' in document)) {
    // Nothing under the key to check, so this one line is the whole report.
    const found = keys.length > 0 ? `; found at the top level instead: ${keys.join(', ')}` : '';
    return [{
      kind: 'hooks-exec-form',
      details: `${file} has no "hooks" key — Claude Code reads the events from under it, and a file without it loads with no hooks at all${found}`,
    }];
  }
  if (!isPlainObject(document.hooks)) {
    return [{
      kind: 'hooks-exec-form',
      details: `${file}: "hooks" must be an object of events — got ${JSON.stringify(document.hooks)}`,
    }];
  }
  for (const key of keys) {
    if (key === 'hooks' || key === 'description') continue;
    violations.push({
      kind: 'hooks-exec-form',
      details: `${file}: "${key}" is declared at the top level, outside the "hooks" object — Claude Code refuses the file for it; only "hooks" and "description" belong there`,
    });
  }

  for (const [event, groups] of Object.entries(document.hooks)) {
    if (!Array.isArray(groups)) {
      violations.push({ kind: 'hooks-exec-form', details: `${file}: ${event} must be an array of hook groups — got ${JSON.stringify(groups)}` });
      continue;
    }
    let index = 0;
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        violations.push({
          kind: 'hooks-exec-form',
          details: `${file}: ${event}: every group must be an object with a "hooks" array — got ${JSON.stringify(group)}`,
        });
        continue;
      }
      for (const hook of group.hooks) {
        for (const message of entryViolations(root, hook)) {
          violations.push({ kind: 'hooks-exec-form', details: `${file}: ${event} hook #${index}: ${message}` });
        }
        index += 1;
      }
    }
  }
  return violations;
}

/**
 * The template's settings.json carries no hooks: the plugin registers them
 * (hooks/hooks.json), and a second registration here would run each hook
 * twice. A workspace that wants one off lists it in workspace.json under
 * workspace.disabledHooks.
 *
 * A settings.json that is missing or does not parse is the settings sanity
 * check's to report; this rule adds nothing on top of it.
 */
export function checkSettingsHasNoHooks(root = REPO_ROOT) {
  const { value: settings } = readJson(root, SETTINGS);
  if (!isPlainObject(settings) || !('hooks' in settings)) return [];
  return [{
    kind: 'settings-has-hooks',
    details: `${posix(SETTINGS)}: carries a hooks key — the plugin registers the hooks from ${posix(HOOKS_JSON)}; remove the key`,
  }];
}

// Where the machinery sat before the plugin, under a workspace's .claude/.
// A skill or agent that still names one of these sends the model to a file
// that is no longer there.
const LEGACY_PATH = /\.claude\/(?:scripts|hooks|lib|agents)\//;

// The agents the plugin ships, and how a dispatch names one: a `subagent_type`
// in YAML, in a list, with a backticked or quoted key, after a `:` or an `=`.
// Prose may put a word between the key and the name ("`subagent_type`: use
// the `aside-researcher` agent").
const SHIPPED_AGENTS = ['researcher', 'reviewer', 'implementer', 'aside-researcher'];
const SUBAGENT_TYPE = /\bsubagent_type["'`]?\s*[:=]\s*(?:(?:use|the|is)\s+){0,2}["'`]?([A-Za-z0-9_:-]+)/g;

// What Claude Code substitutes in a plugin skill's text, and to nothing else.
const PLUGIN_ROOT = '${CLAUDE_PLUGIN_ROOT}';

// The one skill whose prose may name the old layout, as a path under the
// plugin. /workspace-update is the procedure an update runs to retire those
// files, so it has to say which. A command inside it is held to the same
// rule as everywhere else.
const SKILL_THAT_DESCRIBES_THE_OLD_LAYOUT = 'skills/workspace-update/';

// Every regular file with one of these extensions under `dir`.
function markdownFiles(dir, base, found = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found; // absent or unreadable: nothing is staged there
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) markdownFiles(full, base, found);
    else if (entry.isFile() && entry.name.endsWith('.md')) found.push(posix(relative(base, full)));
  }
  return found;
}

// Whether each line of a markdown file sits inside a fenced code block. A
// fence is a line that opens with ``` or ~~~ and toggles the state; the fence
// lines themselves are not inside it.
function fenceStates(lines) {
  let open = false;
  return lines.map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      open = !open;
      return false;
    }
    return open;
  });
}

/**
 * The plugin's skills and agents point at the plugin.
 *
 * The machinery — scripts, hooks, lib and agents — used to sit at the top of
 * a workspace's .claude/. It now lives in the plugin, and a skill that still
 * names the old location sends the model to a file that is not there. A
 * skill reaches a script as `node "${CLAUDE_PLUGIN_ROOT}/scripts/x.mjs"`,
 * and dispatches a shipped agent as `ulysses:<name>`: a bare name is an
 * agent that is not found.
 *
 * /workspace-update is the exception both ways. Its prose may describe the
 * old layout, because retiring it is what an update does; and it never uses
 * the plugin-root substitution, because the CLI bootstraps it as a project
 * skill on a workspace that has no plugin yet, where nothing substitutes.
 */
export function checkNoLegacyPaths(root = REPO_ROOT) {
  const pluginRoot = join(root, PLUGIN_DIR);
  const files = [
    ...markdownFiles(join(pluginRoot, 'skills'), pluginRoot, []),
    ...markdownFiles(join(pluginRoot, 'agents'), pluginRoot, []),
  ];
  const violations = [];
  for (const rel of files) {
    const lines = readFileSync(join(pluginRoot, rel), 'utf8').split(/\r?\n/);
    const inFence = fenceStates(lines);
    const mayDescribe = rel.startsWith(SKILL_THAT_DESCRIBES_THE_OLD_LAYOUT);
    const file = posix(join(PLUGIN_DIR, rel));
    lines.forEach((line, index) => {
      const at = `${file}:${index + 1}`;
      const legacy = LEGACY_PATH.exec(line);
      if (legacy && (inFence[index] || !mayDescribe)) {
        violations.push({
          kind: 'legacy-path',
          details: `${at}: names ${legacy[0]} — the machinery lives in the plugin, at .claude/skills/ulysses/`,
        });
      }
      for (const match of line.matchAll(SUBAGENT_TYPE)) {
        if (SHIPPED_AGENTS.includes(match[1])) {
          violations.push({
            kind: 'bare-subagent-type',
            details: `${at}: subagent_type names a shipped agent bare (${match[1]}) — dispatch it as ulysses:${match[1]}`,
          });
        }
      }
      if (mayDescribe && line.includes(PLUGIN_ROOT)) {
        violations.push({
          kind: 'plugin-root-substitution',
          details: `${at}: uses ${PLUGIN_ROOT} — nothing substitutes it where /workspace-update runs; name the script by path`,
        });
      }
    });
  }
  return violations;
}
