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
//   checkHooksRegistered     — every hook the plugin ships is registered in
//                              hooks.json
//   checkNoLegacyPaths       — the plugin's markdown, the rules and
//                              CLAUDE.md.tmpl name the machinery where the
//                              plugin keeps it, address the agents through the
//                              plugin's namespace, and use the plugin-root
//                              substitution only where it is substituted: a
//                              plugin skill's own SKILL.md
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
 * What is wrong with a hooks.json "modules" value, one message per problem:
 * it must be a non-empty array, and each entry a "./"-relative path to a
 * .ts, .tsx, .js or .mjs file that exists in hooks/ — the folder the engine
 * resolves the path against.
 */
function modulesViolations(root, modules) {
  if (!Array.isArray(modules) || modules.length === 0) {
    return [`"modules" must be a non-empty array of module paths — got ${JSON.stringify(modules)}`];
  }
  const messages = [];
  for (const entry of modules) {
    if (typeof entry !== 'string' || !/^\.\/(?!.*\.\.)[^\\]+\.(?:tsx?|m?js)$/.test(entry)) {
      messages.push(`"modules" entry ${JSON.stringify(entry)} must be a "./" path to a .ts, .tsx, .js or .mjs file in hooks/`);
      continue;
    }
    if (!isFile(join(root, HOOKS_DIR, entry))) messages.push(`"modules" entry ${entry} names no file in hooks/ — the engine would load no module from it`);
  }
  return messages;
}

/**
 * The hooks the plugin registers: in the shape Claude Code reads, and each
 * in exec form.
 *
 * A plugin's hooks.json holds its events under one "hooks" key. At the top
 * level of the file — the shape the value of a settings.json "hooks" key
 * has — they are not hooks at all: `claude plugin validate` rejects the file
 * (HOOKS_MISSING_WRAPPER), and the plugin loads with none. Beside "hooks"
 * the top level holds only a "description" and "modules", the hooks modules
 * whose function hooks the engine runs in-process (Claude Code 2.1.331 on);
 * any other key there, an event that missed the wrapper included, is refused
 * the same way.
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
    if (key === 'modules') {
      violations.push(...modulesViolations(root, document.modules).map((details) => ({ kind: 'hooks-exec-form', details: `${file}: ${details}` })));
      continue;
    }
    violations.push({
      kind: 'hooks-exec-form',
      details: `${file}: "${key}" is declared at the top level, outside the "hooks" object — Claude Code refuses the file for it; only "hooks", "modules" and "description" belong there`,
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

// Where the machinery sat before the plugin, under a workspace's .claude/: the
// scripts, hooks, lib, agents and recipes directories, and the skills
// themselves directly under .claude/skills/. Text that still names one of
// these sends the model to a file that is no longer there. A skill is named
// by a real name: `*`, `{name}` and `**` are a workspace's own skills or a
// placeholder, and the plugin's own tree begins with ulysses/.
const LEGACY_PATH = /\.claude\/(?:scripts|hooks|lib|agents|recipes)\/|\.claude\/skills\/(?!ulysses\/)[A-Za-z0-9_-]+\//g;

// The agents the plugin ships, and how a dispatch names one: a `subagent_type`
// in YAML, in a list, with a backticked or quoted key, after a `:` or an `=`.
// Prose may put a word between the key and the name ("`subagent_type`: use
// the `aside-researcher` agent").
const AGENT = '(?:researcher|reviewer|implementer|aside-researcher)';
const AGENT_NAMES = ['researcher', 'reviewer', 'implementer', 'aside-researcher'];
const SUBAGENT_TYPE = /\bsubagent_type["'`]?\s*[:=]\s*(?:(?:use|the|is)\s+){0,2}["'`]?([A-Za-z0-9_:-]+)/g;
// The same agents named as the one to dispatch in prose: a backticked agent,
// or the value of an `agent:` field.
const BACKTICKED_AGENT = new RegExp('`(' + AGENT + ')` (?:agent|subagent)\\b', 'g');
const AGENT_FIELD = new RegExp('\\b(?:sub)?agent:\\s*["\']?(' + AGENT + ')\\b', 'g');

// What Claude Code substitutes in a plugin skill's SKILL.md, and only there:
// the text of any other file arrives as written.
const PLUGIN_ROOT = '${CLAUDE_PLUGIN_ROOT}';

// The two skills whose prose may name the old layout, as paths under the
// plugin. /workspace-update and /migrate-sessions are procedures for the work
// a workspace is moving off, so each has to say what it retires or drains. A
// command inside them is held to the same rule as everywhere else.
const SKILLS_THAT_DESCRIBE_THE_OLD_LAYOUT = ['skills/workspace-update/', 'skills/migrate-sessions/'];

// The two skills the session-start hook sends a workspace to read from the
// payload, as a file: /workspace-init after --init, /workspace-update after
// --upgrade. Nothing substitutes the plugin root in a file read that way, so
// neither may use it, SKILL.md or a file beside it.
const SKILLS_READ_FROM_THE_PAYLOAD = ['skills/workspace-update/', 'skills/workspace-init/'];

// Where --upgrade installs /workspace-update on a workspace that has no plugin
// yet. The procedure names it, and restores it with a command.
const BOOTSTRAP_LOCATION = '.claude/skills/workspace-update/';

// Every regular file with a .md extension under `dir`, sorted.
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

/**
 * The text a session reads and acts on, as repo-relative posix paths: every
 * markdown file in the plugin — skills with the files beside their SKILL.md,
 * agents, recipes — and, beside the plugin, the rules (active and optional)
 * and CLAUDE.md.tmpl.
 */
function scannedMarkdown(root) {
  const pluginRoot = join(root, PLUGIN_DIR);
  const files = markdownFiles(pluginRoot, pluginRoot).map((rel) => posix(join(PLUGIN_DIR, rel)));
  const rulesDir = join(root, 'template', '_claude', 'rules');
  try {
    for (const entry of readdirSync(rulesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isFile()) files.push(posix(join('template', '_claude', 'rules', entry.name)));
    }
  } catch {
    // no rules directory: none to read
  }
  return [...files, 'template/CLAUDE.md.tmpl'];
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

// The inline code spans of a line that are commands — they open with `node ` —
// as [start, end] offsets into the line.
function inlineCommands(line) {
  const spans = [];
  for (const match of line.matchAll(/`([^`]+)`/g)) {
    if (/^node\s/.test(match[1])) spans.push([match.index, match.index + match[0].length]);
  }
  return spans;
}

const startsWithAny = (path, prefixes) => prefixes.some((prefix) => path.startsWith(prefix));

/**
 * The plugin's text points at the plugin, and at agents that exist.
 *
 * Covers every markdown file the plugin ships and, beside it, the rules and
 * CLAUDE.md.tmpl — all of it text a session reads as a file.
 *
 * Three things are refused wherever they appear:
 *
 *   - a pre-plugin location: the scripts, hooks, lib, agents and recipes
 *     directories, or a template skill named directly under .claude/skills/.
 *     The machinery lives in the plugin. A skill reaches a script as
 *     `node "${CLAUDE_PLUGIN_ROOT}/scripts/x.mjs"`, or by its workspace path;
 *   - a shipped agent named bare as the one to dispatch, in a `subagent_type`
 *     or in prose. It is `ulysses:<name>` now — a bare name is not found;
 *   - the plugin-root substitution anywhere but a plugin skill's own SKILL.md.
 *     Claude Code substitutes it only when it loads that file as a skill.
 *     Read with the Read tool — a supporting file, a SKILL.md read by path, a
 *     rule, CLAUDE.md, a recipe — the text arrives as written, and a command
 *     in it runs as /scripts/... and fails. /workspace-update and
 *     /workspace-init are held to that too: the session-start hook sends the
 *     workspace to read both from the payload, so for them even SKILL.md is
 *     read as a file.
 *
 * /workspace-update and /migrate-sessions may name the old layout in prose,
 * because saying what is being retired or drained is their job. A command is
 * not prose, whether fenced or an inline span that opens with `node `. And
 * /workspace-update may always name its own bootstrap location, where --
 * upgrade installs it on a workspace that has no plugin yet.
 */
export function checkNoLegacyPaths(root = REPO_ROOT) {
  const violations = [];
  for (const file of scannedMarkdown(root)) {
    let text;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue; // absent or unreadable: nothing to read
    }
    const underPlugin = file.startsWith(posix(PLUGIN_DIR) + '/');
    const rel = underPlugin ? file.slice(posix(PLUGIN_DIR).length + 1) : '';
    const describesOldLayout = startsWithAny(rel, SKILLS_THAT_DESCRIBE_THE_OLD_LAYOUT);
    const mayNameBootstrap = rel.startsWith('skills/workspace-update/') ? BOOTSTRAP_LOCATION : null;
    const ownSkillDoc = /^skills\/[^/]+\/SKILL\.md$/.test(rel);
    const mayUsePluginRoot = ownSkillDoc && !startsWithAny(rel, SKILLS_READ_FROM_THE_PAYLOAD);

    const lines = text.split(/\r?\n/);
    const inFence = fenceStates(lines);
    lines.forEach((line, index) => {
      const at = `${file}:${index + 1}`;
      const inline = inFence[index] ? [] : inlineCommands(line);
      const inCommand = (offset) => inFence[index] || inline.some(([start, end]) => offset >= start && offset < end);

      for (const match of line.matchAll(LEGACY_PATH)) {
        if (mayNameBootstrap && match[0].startsWith(mayNameBootstrap)) continue;
        if (describesOldLayout && !inCommand(match.index)) continue;
        violations.push({
          kind: 'legacy-path',
          details: `${at}: names ${match[0]} — the template's skills and scripts live in the plugin, at .claude/skills/ulysses/`,
        });
      }

      const typed = new Set();
      for (const match of line.matchAll(SUBAGENT_TYPE)) {
        if (!AGENT_NAMES.includes(match[1])) continue;
        typed.add(match[1]);
        violations.push({
          kind: 'bare-subagent-type',
          details: `${at}: subagent_type names a shipped agent bare (${match[1]}) — dispatch it as ulysses:${match[1]}`,
        });
      }
      // The same agent again in the line's prose is that one dispatch, not a second.
      const bare = new Set();
      for (const pattern of [BACKTICKED_AGENT, AGENT_FIELD]) {
        for (const match of line.matchAll(pattern)) bare.add(match[1]);
      }
      for (const name of bare) {
        if (typed.has(name)) continue;
        violations.push({
          kind: 'bare-agent-name',
          details: `${at}: names ${name} bare as the agent to dispatch — a shipped agent is ulysses:${name}`,
        });
      }

      if (!mayUsePluginRoot && line.includes(PLUGIN_ROOT)) {
        violations.push({
          kind: 'plugin-root-substitution',
          details: `${at}: uses ${PLUGIN_ROOT} — nothing substitutes it where this text is read, and a command in it runs as /scripts/...; name the script by its path instead`,
        });
      }
    });
  }
  return violations;
}

// A node invocation that runs a program given on its command line (gh:231).
// `node` may be spelled `node.exe` or quoted, but not be part of a longer
// name (`ts-node`). Options before the program are skipped, including the
// ones that take a separate value (`-r ./x.js`). The program is -e/--eval or
// -p/--print, alone or combined (`-pe`), followed by an argument — or
// --input-type with something after it, such as `-` for a heredoc. Requiring
// that argument is what lets prose name the pattern: "`node -e` breaks on
// Windows" carries no program.
const NODE = String.raw`(?<![\w.-])["']?node(?:\.exe)?["']?`;
const VALUED_OPTION = String.raw`(?:-r|--require|--import|--loader|--experimental-loader|--env-file|-C|--conditions)`;
const OPTION = String.raw`\s+(?:${VALUED_OPTION}(?:=\S+|\s+\S+)|--?[\w-]+(?:=\S+)?)`;
const EVAL = String.raw`\s+(?:-[pe]{1,2}|--eval|--print)(?:=|\s+|(?=["'\x60]))(?=\S)`;
const INPUT_TYPE = String.raw`\s+--input-type(?:=\S+|\s+\S+)\s+\S`;
const INLINE_NODE = new RegExp(`${NODE}(?:${OPTION})*?(?:${EVAL}|${INPUT_TYPE})`);

// A fenced line that ends in a continuation — `\` (sh), a backtick
// (PowerShell) or `^` (cmd) — goes on in the next line.
const CONTINUES = /[\\\x60^]\s*$/;

/**
 * No command in the text a session reads runs an inline node program
 * (gh:231). Such a program breaks on Windows: cmd.exe and PowerShell 5.1 do
 * not pass its quoting through intact, and a `C:\…` path substituted into it
 * becomes broken JavaScript escapes. A step that needs code calls a shipped
 * script with flags instead.
 *
 * Covers the same files as checkNoLegacyPaths. A command is a fenced line —
 * joined with the lines it continues onto, and reported at its first — or
 * any inline code span. Prose, and a span that names the pattern without a
 * program, are not flagged.
 */
export function checkNoInlineNode(root = REPO_ROOT) {
  const violations = [];
  for (const file of scannedMarkdown(root)) {
    let text;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue; // absent or unreadable: nothing to read
    }
    const lines = text.split(/\r?\n/);
    const inFence = fenceStates(lines);
    const flag = (index) => violations.push({
      kind: 'inline-node',
      details: `${file}:${index + 1}: runs an inline node program — it breaks on Windows; call a shipped script with flags instead`,
    });
    for (let index = 0; index < lines.length; index++) {
      if (inFence[index]) {
        let command = lines[index];
        let last = index;
        while (CONTINUES.test(lines[last]) && inFence[last + 1]) {
          last++;
          command = `${command.replace(CONTINUES, '')} ${lines[last]}`;
        }
        if (INLINE_NODE.test(command)) flag(index);
        index = last;
      } else {
        const spans = [...lines[index].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        if (spans.some((span) => INLINE_NODE.test(span))) flag(index);
      }
    }
  }
  return violations;
}

// The hooks the plugin ships, by file name: the .mjs files in hooks/ that are
// neither helpers (_*.mjs) nor tests.
function shippedHookFiles(root) {
  try {
    return readdirSync(join(root, HOOKS_DIR), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs') && !entry.name.startsWith('_'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return []; // no hooks directory: nothing is shipped
  }
}

/**
 * Every hook the plugin ships is registered.
 *
 * A hook file that hooks.json never names never runs, whatever else is right
 * about it — and nothing else in the audit would say so, because the
 * registration is checked entry by entry and an absent entry breaks no rule.
 * Registered at least once is the bar: a hook may sit on two events, as the
 * update check does.
 */
export function checkHooksRegistered(root = REPO_ROOT) {
  const file = posix(HOOKS_JSON);
  const shipped = shippedHookFiles(root);
  const { value: document, error } = readJson(root, HOOKS_JSON);
  const events = !error && isPlainObject(document) && isPlainObject(document.hooks) ? document.hooks : null;
  if (events === null) {
    if (shipped.length === 0) return [];
    return [{
      kind: 'hook-not-registered',
      details: `${file} registers none of the ${shipped.length} hook(s) the plugin ships (${shipped.join(', ')}) — it cannot be read in the shape Claude Code loads`,
    }];
  }
  const registered = new Set(Object.values(events)
    .flatMap((groups) => (Array.isArray(groups) ? groups : []))
    .flatMap((group) => (isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks : []))
    .map((hook) => (isPlainObject(hook) && typeof hook.args?.[0] === 'string' ? hook.args[0].split('/').pop() : null)));
  return shipped
    .filter((name) => !registered.has(name))
    .map((name) => ({
      kind: 'hook-not-registered',
      details: `hooks/${name} is shipped but ${file} does not register it — it never runs; register it under the event it belongs to, or remove the file`,
    }));
}
