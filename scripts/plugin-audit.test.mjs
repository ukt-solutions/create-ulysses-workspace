#!/usr/bin/env node
// Tests for plugin-audit.mjs — the checks behind the tarball audit that guard
// the Ulysses skills-dir plugin (template/_claude/skills/ulysses/).
// Run: node scripts/plugin-audit.test.mjs
//
// The checks read a repository root, so every case builds one in a temp
// directory: a known-good tree first, then one thing broken in it, and the
// case asserts exactly which violations that produces. The last blocks run
// the checks against the code this repo actually ships. The fixtures live only
// in this test — scripts/ is not part of the published package.

import { checkPluginManifest, checkHooksExecForm, checkSettingsHasNoHooks } from './plugin-audit.mjs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = join('template', '_claude', 'skills', 'ulysses');
const MANIFEST = join(PLUGIN, '.claude-plugin', 'plugin.json');
const HOOKS = join(PLUGIN, 'hooks', 'hooks.json');
const SETTINGS = join('template', '_claude', 'settings.json');

let failed = 0;
let passed = 0;
function check(label, ok, extra = '') {
  if (ok) passed++;
  else { failed++; console.error(`  FAIL: ${label}${extra ? `\n    ${extra}` : ''}`); }
}

const GOOD_MANIFEST = {
  name: 'ulysses',
  description: 'Ulysses workspace machinery: tasks from issue to pull request, handoffs and shared context.',
  author: { name: 'UKT Solutions' },
  homepage: 'https://github.com/ukt-solutions/create-ulysses-workspace',
  license: 'MIT',
};

// A hook entry in the form the plugin registers: the program and its argument
// as separate strings, the script reached through the plugin root.
const entry = (name, extra = {}) => ({
  type: 'command',
  command: 'node',
  args: ['${CLAUDE_PLUGIN_ROOT}/hooks/' + name + '.mjs'],
  timeout: 5,
  ...extra,
});

const GOOD_HOOKS = {
  SessionStart: [{ hooks: [entry('session-start', { timeout: 30, statusMessage: 'Syncing workspace...' })] }],
  PreToolUse: [{ hooks: [entry('repo-write-detection'), entry('bash-output-advisory')] }],
};

const write = (root, rel, content) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
};

// A repository root holding only what these checks read, all of it valid:
// the manifest, a hooks.json registering two events, the hook files it names,
// and a settings.json with no hooks of its own.
function makeRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-audit-')));
  write(root, MANIFEST, GOOD_MANIFEST);
  write(root, HOOKS, GOOD_HOOKS);
  for (const name of ['session-start', 'repo-write-detection', 'bash-output-advisory']) {
    write(root, join(PLUGIN, 'hooks', `${name}.mjs`), '// hook\n');
  }
  write(root, SETTINGS, { permissions: { allow: [], deny: [] } });
  return root;
}

const kinds = (violations) => violations.map((v) => v.kind);
const reported = (violations, kind) => violations.filter((v) => v.kind === kind).map((v) => v.details);

console.log('# checkPluginManifest');

{
  // The valid tree: nothing to report.
  const root = makeRoot();
  check('a valid manifest reports nothing', JSON.stringify(checkPluginManifest(root)) === '[]',
    JSON.stringify(checkPluginManifest(root)));
  rmSync(root, { recursive: true, force: true });
}

{
  // No manifest at all: the folder is not a plugin without one.
  const root = makeRoot();
  rmSync(join(root, MANIFEST));
  check('a missing plugin.json is reported', reported(checkPluginManifest(root), 'plugin-manifest')[0]?.includes('plugin.json') && /missing|not found|cannot be read/i.test(reported(checkPluginManifest(root), 'plugin-manifest')[0]),
    JSON.stringify(checkPluginManifest(root)));
  rmSync(root, { recursive: true, force: true });
}

{
  // One that does not parse.
  const root = makeRoot();
  write(root, MANIFEST, '{ not json\n');
  const [v] = checkPluginManifest(root);
  check('an unparseable plugin.json is reported with the parse error', v?.kind === 'plugin-manifest' && /parse/i.test(v.details) && v.details.includes('plugin.json'),
    JSON.stringify(v));
  rmSync(root, { recursive: true, force: true });
}

{
  // A manifest that parses to something other than an object is no manifest.
  for (const content of ['null', '[]', '"ulysses"']) {
    const root = makeRoot();
    write(root, MANIFEST, content + '\n');
    check(`a plugin.json holding ${content} is reported`, kinds(checkPluginManifest(root)).join() === 'plugin-manifest',
      JSON.stringify(checkPluginManifest(root)));
    rmSync(root, { recursive: true, force: true });
  }
}

{
  // The plugin's name is fixed: skills resolve by it, and agents are addressed
  // through it (ulysses:researcher).
  for (const name of ['Ulysses', 'ulysses-workspace', '', undefined]) {
    const root = makeRoot();
    write(root, MANIFEST, { ...GOOD_MANIFEST, name });
    const [v] = checkPluginManifest(root);
    check(`a plugin name of ${JSON.stringify(name)} is reported`, v?.kind === 'plugin-manifest' && /name/.test(v.details) && v.details.includes("'ulysses'"),
      JSON.stringify(v));
    rmSync(root, { recursive: true, force: true });
  }
}

{
  // No version: a skills-dir plugin loads in place, so the version of record
  // stays workspace.json → templateVersion.
  const root = makeRoot();
  write(root, MANIFEST, { ...GOOD_MANIFEST, version: '0.29.0' });
  const [v] = checkPluginManifest(root);
  check('a version in plugin.json is reported', v?.kind === 'plugin-manifest' && /version/.test(v.details), JSON.stringify(v));
  rmSync(root, { recursive: true, force: true });
}

{
  // No marketplace: the plugin loads from the folder, with nothing to install.
  for (const rel of [join('template', '.claude-plugin', 'marketplace.json'),
    join(PLUGIN, '.claude-plugin', 'marketplace.json'),
    join('template', '_claude', 'marketplace.json'),
    join('template', 'skills', 'deeply', 'nested', 'marketplace.json'),
    'marketplace.json',
    join('.claude-plugin', 'marketplace.json')]) {
    const root = makeRoot();
    write(root, rel, '{"plugins": []}\n');
    const [v] = checkPluginManifest(root);
    check(`a marketplace.json at ${rel} is reported`, v?.kind === 'plugin-manifest' && /marketplace\.json/.test(v.details) && v.details.includes(rel.split('/').pop()),
      JSON.stringify(v));
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('# checkHooksExecForm');

{
  // The valid registration: nothing to report.
  const root = makeRoot();
  check('a valid hooks.json reports nothing', JSON.stringify(checkHooksExecForm(root)) === '[]',
    JSON.stringify(checkHooksExecForm(root)));
  rmSync(root, { recursive: true, force: true });
}

{
  // No hooks.json: the plugin registers nothing, and nothing says so.
  const root = makeRoot();
  rmSync(join(root, HOOKS));
  check('a missing hooks.json is reported', kinds(checkHooksExecForm(root)).join() === 'hooks-exec-form' && /hooks\.json/.test(checkHooksExecForm(root)[0].details),
    JSON.stringify(checkHooksExecForm(root)));
  rmSync(root, { recursive: true, force: true });
}

{
  // One that does not parse, or parses to no event map.
  for (const content of ['{ not json', 'null', '[]']) {
    const root = makeRoot();
    write(root, HOOKS, `${content}\n`);
    check(`a hooks.json holding ${content} is reported once`, kinds(checkHooksExecForm(root)).join() === 'hooks-exec-form',
      JSON.stringify(checkHooksExecForm(root)));
    rmSync(root, { recursive: true, force: true });
  }
}

{
  // Each malformed entry is its own violation, naming the event it sits under
  // and the hook it meant, while the valid entries around it pass.
  const cases = [
    ['a shell command line instead of a program and its arguments',
      entry('session-start', { command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs"', args: undefined }),
      /command/],
    ['a program other than node',
      entry('session-start', { command: 'bash' }),
      /command/],
    ['no args',
      entry('session-start', { args: undefined }),
      /args/],
    ['args that is not an array',
      entry('session-start', { args: '${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs' }),
      /args/],
    ['an args array with nothing in it',
      entry('session-start', { args: [] }),
      /args/],
    ['an argument reached through another variable',
      entry('session-start', { args: ['${CLAUDE_PROJECT_DIR}/.claude/hooks/session-start.mjs'] }),
      /args/],
    ['an argument outside the plugin\'s hooks directory',
      entry('session-start', { args: ['${CLAUDE_PLUGIN_ROOT}/scripts/chat-record.mjs'] }),
      /args/],
    ['an argument with a directory in it',
      entry('session-start', { args: ['${CLAUDE_PLUGIN_ROOT}/hooks/nested/session-start.mjs'] }),
      /args/],
    ['an argument that is not a hook script',
      entry('session-start', { args: ['${CLAUDE_PLUGIN_ROOT}/hooks/session-start.sh'] }),
      /args/],
    ['a hook file that does not exist',
      entry('never-shipped'),
      /never-shipped\.mjs/],
    ['no timeout',
      entry('session-start', { timeout: undefined }),
      /timeout/],
    ['a timeout of zero',
      entry('session-start', { timeout: 0 }),
      /timeout/],
    ['a timeout past a minute',
      entry('session-start', { timeout: 61 }),
      /timeout/],
    ['a timeout in milliseconds, as the old settings.json wrote them',
      entry('session-start', { timeout: 5000 }),
      /timeout/],
    ['a fractional timeout',
      entry('session-start', { timeout: 2.5 }),
      /timeout/],
    ['a timeout that is a string',
      entry('session-start', { timeout: '5' }),
      /timeout/],
    ['a command substitution in an argument',
      entry('session-start', { args: ['${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs', '$(whoami)'] }),
      /shell/],
    ['a backtick substitution in an argument',
      entry('session-start', { args: ['${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs', '`whoami`'] }),
      /shell/],
    ['a semicolon chaining a second command',
      entry('session-start', { args: ['${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs; rm -rf /'] }),
      /shell/],
    ['a cygpath call, as the old settings.json command line made',
      entry('session-start', { command: 'node "$(if command -v cygpath >/dev/null 2>&1; then cygpath -u "${CLAUDE_PROJECT_DIR}"; else echo "${CLAUDE_PROJECT_DIR}"; fi)/.claude/hooks/session-start.mjs"', args: undefined }),
      /shell/],
    ['shell text in the status message',
      entry('session-start', { statusMessage: 'Syncing `git fetch`...' }),
      /shell/],
  ];
  for (const [what, bad, pattern] of cases) {
    const root = makeRoot();
    // The bad entry replaces the first one under SessionStart; the entry after
    // it and all of PreToolUse are valid, so a check that stopped at the first
    // bad entry, or reported the wrong one, shows up here.
    write(root, HOOKS, {
      SessionStart: [{ hooks: [bad, entry('bash-output-advisory', { timeout: 5 })] }],
      PreToolUse: GOOD_HOOKS.PreToolUse,
    });
    const violations = checkHooksExecForm(root);
    check(`${what}: reported against SessionStart's first entry, and nothing else`,
      violations.length >= 1
      && violations.every((v) => v.kind === 'hooks-exec-form' && /SessionStart hook #0\b/.test(v.details))
      && violations.some((v) => pattern.test(v.details)),
      JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true });
  }

  // Every rule an entry breaks is reported, so a fix does not reveal the next
  // problem one publish later.
  const root = makeRoot();
  write(root, HOOKS, {
    SessionStart: [{ hooks: [entry('session-start', { command: 'sh', args: ['x; y'], timeout: 5000 })] }],
  });
  const all = checkHooksExecForm(root);
  check('an entry that breaks all four rules gets four violations',
    all.length === 4 && [/command/, /args\[0\]/, /timeout/, /shell text/].every((re) => all.some((v) => re.test(v.details))),
    JSON.stringify(all, null, 1));
  rmSync(root, { recursive: true, force: true });
}

{
  // A group that is not shaped like { hooks: [...] } is reported, not skipped.
  const root = makeRoot();
  write(root, HOOKS, { SessionStart: [entry('session-start')], PreToolUse: GOOD_HOOKS.PreToolUse });
  check('a group holding an entry directly is reported', kinds(checkHooksExecForm(root)).join() === 'hooks-exec-form',
    JSON.stringify(checkHooksExecForm(root)));
  rmSync(root, { recursive: true, force: true });
}

{
  // An event that is not an array, and a group whose hooks is not an array.
  for (const hooks of [{ SessionStart: GOOD_HOOKS.SessionStart[0] }, { SessionStart: [{ hooks: entry('session-start') }] }]) {
    const root = makeRoot();
    write(root, HOOKS, hooks);
    check(`a hooks.json of shape ${JSON.stringify(hooks).slice(0, 40)}… is reported`, kinds(checkHooksExecForm(root)).join() === 'hooks-exec-form',
      JSON.stringify(checkHooksExecForm(root)));
    rmSync(root, { recursive: true, force: true });
  }
}

{
  // What a valid entry may carry besides the required fields: a status
  // message, a matcher, an asynchronous flag, a second argument.
  const root = makeRoot();
  write(root, HOOKS, {
    SessionStart: [{ matcher: 'startup|resume', hooks: [
      entry('session-start', { statusMessage: 'Syncing workspace...', async: true, args: ['${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs', '--flag'] }),
    ] }],
  });
  check('a status message, a matcher, an async flag and a second argument are allowed', JSON.stringify(checkHooksExecForm(root)) === '[]',
    JSON.stringify(checkHooksExecForm(root)));
  rmSync(root, { recursive: true, force: true });
}

{
  // The limits of the timeout range are inclusive.
  for (const timeout of [1, 60]) {
    const root = makeRoot();
    write(root, HOOKS, { SessionStart: [{ hooks: [entry('session-start', { timeout })] }] });
    check(`a timeout of ${timeout} is allowed`, JSON.stringify(checkHooksExecForm(root)) === '[]', JSON.stringify(checkHooksExecForm(root)));
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('# checkSettingsHasNoHooks');

{
  // The template's settings.json registers no hooks now that the plugin does.
  const root = makeRoot();
  check('a settings.json with no hooks key reports nothing', JSON.stringify(checkSettingsHasNoHooks(root)) === '[]',
    JSON.stringify(checkSettingsHasNoHooks(root)));
  rmSync(root, { recursive: true, force: true });
}

{
  // Any hooks key is a second registration of what the plugin registers —
  // an empty object included, since it is the residue of deleting the entries.
  for (const hooks of [{}, { SessionStart: [] }, { SessionStart: [{ hooks: [entry('session-start')] }] }]) {
    const root = makeRoot();
    write(root, SETTINGS, { permissions: { allow: [], deny: [] }, hooks });
    const [v] = checkSettingsHasNoHooks(root);
    check(`a settings.json with a hooks key of ${JSON.stringify(hooks).slice(0, 40)} is reported`,
      v?.kind === 'settings-has-hooks' && /settings\.json/.test(v.details) && /hooks\.json/.test(v.details), JSON.stringify(v));
    rmSync(root, { recursive: true, force: true });
  }
}

{
  // A settings.json that is missing or does not parse is the settings sanity
  // check's to report; this rule adds nothing on top.
  for (const content of [undefined, '{ not json']) {
    const root = makeRoot();
    if (content === undefined) rmSync(join(root, SETTINGS)); else write(root, SETTINGS, content);
    check(`a settings.json that is ${content === undefined ? 'missing' : 'unparseable'} is left to the settings sanity check`,
      JSON.stringify(checkSettingsHasNoHooks(root)) === '[]', JSON.stringify(checkSettingsHasNoHooks(root)));
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('# the plugin this repo ships');

{
  // The registration, pinned: the events, their order, the hook each entry
  // runs, its timeout in seconds, and the status message Claude Code shows
  // while it runs. A change here is a change to what every workspace runs.
  const hooks = JSON.parse(readFileSync(join(REPO_ROOT, HOOKS), 'utf8'));
  // hooks.json groups each event's entries; the table below lists them flat.
  const oneGroup = (events) => Object.fromEntries(Object.entries(events).map(([event, entries]) => [event, [entries]]));
  const shape = Object.fromEntries(Object.entries(hooks).map(([event, groups]) => [event, groups.map((g) => g.hooks.map((h) => [
    h.args[0].replace('${CLAUDE_PLUGIN_ROOT}/hooks/', ''), h.timeout, h.statusMessage ?? null,
  ]))]));
  check('hooks.json registers the nine hooks on their events, in order, with timeouts in seconds',
    JSON.stringify(shape) === JSON.stringify(oneGroup({
      SessionStart: [
        ['workspace-update-check.mjs', 5, 'Checking for workspace updates...'],
        ['session-start.mjs', 30, 'Syncing workspace...'],
        ['version-freshness-check.mjs', 5, 'Checking template freshness...'],
      ],
      SubagentStart: [['subagent-start.mjs', 5, 'Loading shared context...']],
      PreCompact: [['pre-compact.mjs', 5, 'Checking for uncaptured context...']],
      PostCompact: [['post-compact.mjs', 5, null]],
      PreToolUse: [
        ['workspace-update-check.mjs', 5, null],
        ['repo-write-detection.mjs', 5, null],
        ['bash-output-advisory.mjs', 5, null],
      ],
      SessionEnd: [['session-end.mjs', 15, 'Saving session state...']],
    })),
    JSON.stringify(shape, null, 1));

  // Every hook the plugin ships is registered, and nothing else is.
  const shipped = readdirSync(join(REPO_ROOT, PLUGIN, 'hooks')).filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && !name.startsWith('_'));
  const registered = Object.values(hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.args[0].split('/').pop())));
  check('every shipped hook file is registered, and only shipped hook files are',
    JSON.stringify([...new Set(registered)].sort()) === JSON.stringify(shipped.sort()), `shipped ${shipped}; registered ${registered}`);

  // The three checks pass against the real tree.
  for (const [name, fn] of [['checkPluginManifest', checkPluginManifest], ['checkHooksExecForm', checkHooksExecForm], ['checkSettingsHasNoHooks', checkSettingsHasNoHooks]]) {
    const violations = fn(REPO_ROOT);
    check(`${name} passes on this repository`, violations.length === 0, JSON.stringify(violations, null, 1));
  }
  check('the plugin manifest is at .claude-plugin/plugin.json', existsSync(join(REPO_ROOT, MANIFEST)));
  check('no enabledPlugins entry for ulysses in the template settings',
    !JSON.parse(readFileSync(join(REPO_ROOT, SETTINGS), 'utf8')).enabledPlugins?.ulysses);
}

console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
