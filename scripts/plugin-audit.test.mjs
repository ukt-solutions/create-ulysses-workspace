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

import { checkPluginManifest, checkHooksExecForm, checkHooksRegistered, checkSettingsHasNoHooks, checkNoLegacyPaths, checkNoInlineNode } from './plugin-audit.mjs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = join('template', '_claude', 'skills', 'ulysses');
// The same path the way the checks report it: forward slashes on every platform.
const REPORTED_PLUGIN = PLUGIN.split(sep).join('/');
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

// The events a plugin's hooks.json registers. Claude Code reads them from
// under one "hooks" key: written at the top level of the file instead — the
// shape the value of a settings.json "hooks" key has — they are not hooks at
// all. The plugin is rejected, and loads with none.
const EVENTS = {
  SessionStart: [{ hooks: [entry('session-start', { timeout: 30, statusMessage: 'Syncing workspace...' })] }],
  PreToolUse: [{ hooks: [entry('repo-write-detection'), entry('bash-output-advisory')] }],
};
const GOOD_HOOKS = { hooks: EVENTS };
// A hooks.json holding events under the key, with anything else beside.
const wrapped = (events, extra = {}) => ({ hooks: events, ...extra });
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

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
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // No manifest at all: the folder is not a plugin without one.
  const root = makeRoot();
  rmSync(join(root, MANIFEST));
  check('a missing plugin.json is reported', reported(checkPluginManifest(root), 'plugin-manifest')[0]?.includes('plugin.json') && /missing|not found|cannot be read/i.test(reported(checkPluginManifest(root), 'plugin-manifest')[0]),
    JSON.stringify(checkPluginManifest(root)));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // One that does not parse.
  const root = makeRoot();
  write(root, MANIFEST, '{ not json\n');
  const [v] = checkPluginManifest(root);
  check('an unparseable plugin.json is reported with the parse error', v?.kind === 'plugin-manifest' && /parse/i.test(v.details) && v.details.includes('plugin.json'),
    JSON.stringify(v));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // A manifest that parses to something other than an object is no manifest.
  for (const content of ['null', '[]', '"ulysses"']) {
    const root = makeRoot();
    write(root, MANIFEST, content + '\n');
    check(`a plugin.json holding ${content} is reported`, kinds(checkPluginManifest(root)).join() === 'plugin-manifest',
      JSON.stringify(checkPluginManifest(root)));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

{
  // No version: a skills-dir plugin loads in place, so the version of record
  // stays workspace.json → templateVersion.
  const root = makeRoot();
  write(root, MANIFEST, { ...GOOD_MANIFEST, version: '0.29.0' });
  const [v] = checkPluginManifest(root);
  check('a version in plugin.json is reported', v?.kind === 'plugin-manifest' && /version/.test(v.details), JSON.stringify(v));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // No marketplace: the plugin loads from the folder, with nothing to install.
  // Each is reported by its path from the repository root, forward slashes on
  // every platform.
  for (const rel of ['template/.claude-plugin/marketplace.json',
    `${REPORTED_PLUGIN}/.claude-plugin/marketplace.json`,
    'template/_claude/marketplace.json',
    'template/skills/deeply/nested/marketplace.json',
    'marketplace.json',
    '.claude-plugin/marketplace.json']) {
    const root = makeRoot();
    write(root, rel, '{"plugins": []}\n');
    const [v] = checkPluginManifest(root);
    check(`a marketplace.json at ${rel} is reported`,
      v?.kind === 'plugin-manifest' && v.details.startsWith(`${rel}: no marketplace.json`),
      JSON.stringify(v));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

console.log('# checkHooksExecForm');

{
  // The valid registration: the events under the "hooks" key, each entry in
  // exec form. Nothing to report.
  const root = makeRoot();
  check('a hooks.json with its events under the "hooks" key reports nothing', JSON.stringify(checkHooksExecForm(root)) === '[]',
    JSON.stringify(checkHooksExecForm(root)));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // The events at the top level of the file: one violation, saying what is
  // missing and where the events were found instead.
  const root = makeRoot();
  write(root, HOOKS, EVENTS);
  const violations = checkHooksExecForm(root);
  check('a hooks.json with its events at the top level is reported once, naming the missing key',
    violations.length === 1 && violations[0].kind === 'hooks-exec-form'
    && /"hooks" key/.test(violations[0].details)
    && ['SessionStart', 'PreToolUse'].every((event) => violations[0].details.includes(event)),
    JSON.stringify(violations, null, 1));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // Anything else at the top level is refused the same way: an event that did
  // not make it under the key, or a key nothing reads. Each is its own
  // violation, naming the key; the events under "hooks" are still checked,
  // and pass.
  for (const [what, extra] of [
    ['an event left outside', { SessionEnd: [{ hooks: [entry('session-start')] }] }],
    ['a key nothing reads', { matcher: 'Edit' }],
    ['an empty event', { PreToolUse: [] }],
  ]) {
    const root = makeRoot();
    write(root, HOOKS, wrapped(EVENTS, extra));
    const key = Object.keys(extra)[0];
    const violations = checkHooksExecForm(root);
    check(`a hooks.json with ${what} ("${key}") at the top level is reported, once, by name`,
      violations.length === 1 && violations[0].kind === 'hooks-exec-form'
      && violations[0].details.includes(`"${key}" is declared at the top level`),
      JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  const several = makeRoot();
  write(several, HOOKS, wrapped(EVENTS, { SessionEnd: [], matcher: 'Edit' }));
  const violations = checkHooksExecForm(several);
  check('every stray top-level key is its own violation',
    violations.length === 2
    && ['SessionEnd', 'matcher'].every((key) => violations.some((v) => v.details.includes(`"${key}" is declared at the top level`))),
    JSON.stringify(violations, null, 1));
  rmSync(several, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // A description may sit beside the events. Nothing else may.
  const root = makeRoot();
  write(root, HOOKS, wrapped(EVENTS, { description: 'The hooks the Ulysses plugin registers.' }));
  check('a description beside the "hooks" key is allowed', JSON.stringify(checkHooksExecForm(root)) === '[]',
    JSON.stringify(checkHooksExecForm(root)));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // A "modules" list names hooks modules: function hooks the engine runs
  // in-process, beside the command hooks under "hooks". Each entry is a
  // relative path to a module file in hooks/.
  const root = makeRoot();
  write(root, join(PLUGIN, 'hooks', 'register.tsx'), 'export const register = () => {}\n');
  write(root, HOOKS, wrapped(EVENTS, { modules: ['./register.tsx'] }));
  check('a hooks.json with "modules" naming an existing ./register.tsx reports nothing',
    JSON.stringify(checkHooksExecForm(root)) === '[]', JSON.stringify(checkHooksExecForm(root)));

  write(root, HOOKS, wrapped(EVENTS, { modules: ['./register.tsx', './missing.tsx'] }));
  const missing = checkHooksExecForm(root);
  check('a "modules" entry naming a missing file is reported, once, by name',
    missing.length === 1 && missing[0].kind === 'hooks-exec-form' && missing[0].details.includes('./missing.tsx'),
    JSON.stringify(missing, null, 1));

  for (const modules of ['./register.tsx', [], [42], ['../outside.tsx'], ['./register.md'], ['/abs/register.tsx']]) {
    write(root, HOOKS, wrapped(EVENTS, { modules }));
    const violations = checkHooksExecForm(root);
    check(`"modules" of ${JSON.stringify(modules)} is reported`,
      violations.length === 1 && violations[0].kind === 'hooks-exec-form' && violations[0].details.includes('"modules"')
      && !violations[0].details.includes('outside the "hooks" object'),
      JSON.stringify(violations, null, 1));
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // The key must hold the events, an object. Anything else is no registration.
  for (const hooks of [[], 'SessionStart', null]) {
    const root = makeRoot();
    write(root, HOOKS, { hooks });
    const violations = checkHooksExecForm(root);
    check(`a "hooks" key holding ${JSON.stringify(hooks)} is reported once`,
      violations.length === 1 && kinds(violations).join() === 'hooks-exec-form' && /"hooks" must be an object/.test(violations[0].details),
      JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

{
  // No hooks.json: the plugin registers nothing, and nothing says so.
  const root = makeRoot();
  rmSync(join(root, HOOKS));
  check('a missing hooks.json is reported', kinds(checkHooksExecForm(root)).join() === 'hooks-exec-form' && /hooks\.json/.test(checkHooksExecForm(root)[0].details),
    JSON.stringify(checkHooksExecForm(root)));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // One that does not parse, or parses to no event map.
  for (const content of ['{ not json', 'null', '[]']) {
    const root = makeRoot();
    write(root, HOOKS, `${content}\n`);
    check(`a hooks.json holding ${content} is reported once`, kinds(checkHooksExecForm(root)).join() === 'hooks-exec-form',
      JSON.stringify(checkHooksExecForm(root)));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
    write(root, HOOKS, wrapped({
      SessionStart: [{ hooks: [bad, entry('bash-output-advisory', { timeout: 5 })] }],
      PreToolUse: EVENTS.PreToolUse,
    }));
    const violations = checkHooksExecForm(root);
    check(`${what}: reported against SessionStart's first entry, and nothing else`,
      violations.length >= 1
      && violations.every((v) => v.kind === 'hooks-exec-form' && /SessionStart hook #0\b/.test(v.details))
      && violations.some((v) => pattern.test(v.details)),
      JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // Every rule an entry breaks is reported, so a fix does not reveal the next
  // problem one publish later.
  const root = makeRoot();
  write(root, HOOKS, wrapped({
    SessionStart: [{ hooks: [entry('session-start', { command: 'sh', args: ['x; y'], timeout: 5000 })] }],
  }));
  const all = checkHooksExecForm(root);
  check('an entry that breaks all four rules gets four violations',
    all.length === 4 && [/command/, /args\[0\]/, /timeout/, /shell text/].every((re) => all.some((v) => re.test(v.details))),
    JSON.stringify(all, null, 1));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // A group that is not shaped like { hooks: [...] } is reported, not skipped.
  const root = makeRoot();
  write(root, HOOKS, wrapped({ SessionStart: [entry('session-start')], PreToolUse: EVENTS.PreToolUse }));
  check('a group holding an entry directly is reported', kinds(checkHooksExecForm(root)).join() === 'hooks-exec-form',
    JSON.stringify(checkHooksExecForm(root)));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // An event that is not an array, and a group whose hooks is not an array.
  for (const events of [{ SessionStart: EVENTS.SessionStart[0] }, { SessionStart: [{ hooks: entry('session-start') }] }]) {
    const root = makeRoot();
    write(root, HOOKS, wrapped(events));
    check(`a hooks.json of shape ${JSON.stringify(events).slice(0, 40)}… is reported`, kinds(checkHooksExecForm(root)).join() === 'hooks-exec-form',
      JSON.stringify(checkHooksExecForm(root)));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

{
  // What a valid entry may carry besides the required fields: a status
  // message, a matcher, an asynchronous flag, a second argument.
  const root = makeRoot();
  write(root, HOOKS, wrapped({
    SessionStart: [{ matcher: 'startup|resume', hooks: [
      entry('session-start', { statusMessage: 'Syncing workspace...', async: true, args: ['${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs', '--flag'] }),
    ] }],
  }));
  check('a status message, a matcher, an async flag and a second argument are allowed', JSON.stringify(checkHooksExecForm(root)) === '[]',
    JSON.stringify(checkHooksExecForm(root)));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // The limits of the timeout range are inclusive.
  for (const timeout of [1, 60]) {
    const root = makeRoot();
    write(root, HOOKS, wrapped({ SessionStart: [{ hooks: [entry('session-start', { timeout })] }] }));
    check(`a timeout of ${timeout} is allowed`, JSON.stringify(checkHooksExecForm(root)) === '[]', JSON.stringify(checkHooksExecForm(root)));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

console.log('# checkSettingsHasNoHooks');

{
  // The template's settings.json registers no hooks now that the plugin does.
  const root = makeRoot();
  check('a settings.json with no hooks key reports nothing', JSON.stringify(checkSettingsHasNoHooks(root)) === '[]',
    JSON.stringify(checkSettingsHasNoHooks(root)));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

console.log('# checkNoLegacyPaths');

// The plugin's own markdown: one skill, a supporting file beside its SKILL.md,
// one agent, and /workspace-update. Each clean file carries one anchor line,
// which a case replaces with the sentence under test; the line the check
// names is then read back off the result, so a case cannot pass by pointing
// at the wrong line.
const SKILL = join(PLUGIN, 'skills', 'aside', 'SKILL.md');
const SKILL_SUPPORT = join(PLUGIN, 'skills', 'aside', 'reference.md');
const AGENT = join(PLUGIN, 'agents', 'researcher.md');
const UPDATE_SKILL = join(PLUGIN, 'skills', 'workspace-update', 'SKILL.md');
const UPDATE_SUPPORT = join(PLUGIN, 'skills', 'workspace-update', 'reference.md');
const MIGRATE_SKILL = join(PLUGIN, 'skills', 'migrate-sessions', 'SKILL.md');
const INIT_SKILL = join(PLUGIN, 'skills', 'workspace-init', 'SKILL.md');
const INIT_SUPPORT = join(PLUGIN, 'skills', 'workspace-init', 'reference.md');
const NESTED = join(PLUGIN, 'skills', 'aside', 'checklists', 'review.md');
const RECIPE = join(PLUGIN, 'recipes', 'migrate-from-notion.md');
const RULE = join('template', '_claude', 'rules', 'git-conventions.md');
const RULE_SKIP = join('template', '_claude', 'rules', 'config-review.md.skip');
const TMPL = join('template', 'CLAUDE.md.tmpl');
const ANCHOR = 'ANCHOR: the next section goes here';
const PLUGIN_ROOT = '${CLAUDE_PLUGIN_ROOT}';

const clean = {
  [SKILL]: [
    '---',
    'name: aside',
    '---',
    '# Aside',
    '',
    '```bash',
    `node "${PLUGIN_ROOT}/scripts/capture-context.mjs" --print-only`,
    '```',
    '',
    '- `subagent_type`: use the `ulysses:aside-researcher` agent',
    '- The adapter lives at `.claude/skills/ulysses/scripts/trackers/interface.mjs`',
    '- Its hooks are registered by `.claude/skills/ulysses/hooks/hooks.json`',
    '',
    ANCHOR,
    '',
  ].join('\n'),
  [SKILL_SUPPORT]: `The plugin root is \`.claude/skills/ulysses/\`; its scripts are under \`scripts/\`.\n\n${ANCHOR}\n`,
  [AGENT]: `---\nname: researcher\n---\n\nFollow the conventions in .claude/rules/.\n\n${ANCHOR}\n`,
  [UPDATE_SKILL]: [
    '---',
    'name: workspace-update',
    '---',
    '',
    '```bash',
    'node {payload}/.claude/skills/ulysses/scripts/classify-update.mjs --root .',
    '```',
    '',
    ANCHOR,
    '',
  ].join('\n'),
  // The other kinds of text the scan covers. /workspace-init is read as a
  // file — the session-start hook sends a fresh --init workspace to the
  // payload's copy — so its clean form names scripts by workspace path.
  [UPDATE_SUPPORT]: `# Reference\n\n${ANCHOR}\n`,
  [MIGRATE_SKILL]: `---\nname: migrate-sessions\n---\n\n${ANCHOR}\n`,
  [INIT_SKILL]: [
    '---', 'name: workspace-init', '---', '', '```bash',
    'node .claude/skills/ulysses/scripts/repo-remotes.mjs --root .',
    '```', '', ANCHOR, '',
  ].join('\n'),
  [INIT_SUPPORT]: `# Reference\n\n${ANCHOR}\n`,
  [NESTED]: `# Review checklist\n\n${ANCHOR}\n`,
  [RECIPE]: `# Migrate from Notion\n\n${ANCHOR}\n`,
  [RULE]: `# Git Conventions\n\n${ANCHOR}\n`,
  [RULE_SKIP]: `# Config Review\n\n${ANCHOR}\n`,
  [TMPL]: `## Workspace: demo\n\n${ANCHOR}\n`,
};

// A root holding the clean markdown, with `over` applied on top of it.
function makeMarkdownRoot(over = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'legacy-paths-')));
  const files = { ...clean, ...over };
  for (const [rel, content] of Object.entries(files)) {
    if (content !== undefined) write(root, rel, content);
  }
  return root;
}

const inPlaceOf = (anchorFile, sentence) => clean[anchorFile].replace(ANCHOR, sentence);
// The 1-based line a sentence sits on in a file's content.
const lineOf = (content, sentence) => content.slice(0, content.indexOf(sentence)).split('\n').length;
const shown = (rel) => rel.split(sep).join('/').replace(`${REPORTED_PLUGIN}/`, '');
// One violation, of this kind, filed against this file at the sentence's line,
// and matching what the case says it says.
const at = (violations, kind, file, content, sentence, pattern = /./) => {
  const v = violations[0];
  return violations.length === 1 && v.kind === kind && v.details.includes(`${shown(file)}:${lineOf(content, sentence)}`) && pattern.test(v.details);
};

{
  const root = makeMarkdownRoot();
  check('markdown that names only plugin paths reports nothing', JSON.stringify(checkNoLegacyPaths(root)) === '[]',
    JSON.stringify(checkNoLegacyPaths(root), null, 1));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // Each place the machinery used to sit, wherever a skill says it: in
  // prose, in SKILL.md or in a file beside it, in an agent.
  for (const [file, label] of [[SKILL, 'a skill'], [SKILL_SUPPORT, 'a supporting file under a skill'], [AGENT, 'an agent']]) {
    for (const legacy of ['.claude/scripts/task-pr.mjs', '.claude/hooks/session-start.mjs', '.claude/lib/freshness.mjs', '.claude/agents/reviewer.md']) {
      const content = inPlaceOf(file, `Read ${legacy} before going on.`);
      const root = makeMarkdownRoot({ [file]: content });
      const violations = checkNoLegacyPaths(root);
      check(`${label} naming ${legacy} is flagged, at its line`,
        at(violations, 'legacy-path', file, content, legacy), JSON.stringify(violations, null, 1));
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

{
  // A command is a command wherever it sits: the same legacy path inside a
  // fenced block of /workspace-update is flagged like anywhere else.
  const content = clean[UPDATE_SKILL].replace('{payload}/.claude/skills/ulysses/scripts/classify-update.mjs', '{payload}/.claude/scripts/classify-update.mjs');
  const root = makeMarkdownRoot({ [UPDATE_SKILL]: content });
  const violations = checkNoLegacyPaths(root);
  check('a legacy path in a fenced command of /workspace-update is flagged',
    at(violations, 'legacy-path', UPDATE_SKILL, content, '{payload}/.claude/scripts/classify-update.mjs'), JSON.stringify(violations, null, 1));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // /workspace-update is the one skill whose prose may name the layout an
  // update replaces — it is the procedure that retires those files.
  const sentence = 'Detect old `.sh` hooks in `.claude/hooks/` and offer to replace them.';
  const content = inPlaceOf(UPDATE_SKILL, sentence);
  const allowed = makeMarkdownRoot({ [UPDATE_SKILL]: content });
  check('prose in /workspace-update may describe the old layout', JSON.stringify(checkNoLegacyPaths(allowed)) === '[]',
    JSON.stringify(checkNoLegacyPaths(allowed), null, 1));
  rmSync(allowed, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  const elsewhereContent = inPlaceOf(SKILL, sentence);
  const elsewhere = makeMarkdownRoot({ [SKILL]: elsewhereContent });
  check('the same sentence in another skill is flagged', at(checkNoLegacyPaths(elsewhere), 'legacy-path', SKILL, elsewhereContent, sentence),
    JSON.stringify(checkNoLegacyPaths(elsewhere), null, 1));
  rmSync(elsewhere, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // An agent that ships in the plugin is addressed through its namespace: a
  // bare subagent_type names an agent that is no longer found there.
  for (const line of [
    'subagent_type: researcher',
    '  subagent_type: reviewer',
    '- subagent_type: implementer',
    'subagent_type=aside-researcher',
    '`subagent_type`: use the `aside-researcher` agent',
    '"subagent_type": "reviewer"',
  ]) {
    const content = inPlaceOf(SKILL, line);
    const root = makeMarkdownRoot({ [SKILL]: content });
    const violations = checkNoLegacyPaths(root);
    check(`a bare subagent_type ("${line}") is flagged, naming the namespaced form`,
      at(violations, 'bare-subagent-type', SKILL, content, line, /ulysses:[a-z-]+/), JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  for (const line of [
    'subagent_type: ulysses:researcher',
    'subagent_type: general-purpose',
    'subagent_type: Explore',
    '- subagent_type: <type>',
  ]) {
    const root = makeMarkdownRoot({ [SKILL]: inPlaceOf(SKILL, line) });
    check(`a subagent_type of "${line}" is not a shipped agent named bare, and is left alone`,
      JSON.stringify(checkNoLegacyPaths(root)) === '[]', JSON.stringify(checkNoLegacyPaths(root), null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

{
  // /workspace-update runs from the payload on a workspace that has no
  // plugin yet, where nothing substitutes the plugin root: it names its
  // scripts by path instead.
  const sentence = 'Set root="${CLAUDE_PLUGIN_ROOT}" first.';
  for (const file of [UPDATE_SKILL, UPDATE_SUPPORT]) {
    const content = inPlaceOf(UPDATE_SKILL, sentence);
    const root = makeMarkdownRoot({ [file]: content });
    const violations = checkNoLegacyPaths(root);
    check(`${PLUGIN_ROOT} in ${shown(file)} is flagged`, at(violations, 'plugin-root-substitution', file, content, sentence),
      JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  const other = makeMarkdownRoot({ [SKILL]: inPlaceOf(SKILL, sentence) });
  check(`${PLUGIN_ROOT} in another skill is how plugin skills reach their scripts, and is left alone`,
    JSON.stringify(checkNoLegacyPaths(other)) === '[]', JSON.stringify(checkNoLegacyPaths(other), null, 1));
  rmSync(other, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // Claude Code substitutes the plugin root only when it loads a plugin
  // skill's SKILL.md as a skill. Everywhere else the text is read as a file,
  // as written, and a command in it runs as /scripts/... and fails.
  const command = `Run \`node "${PLUGIN_ROOT}/scripts/chat-record.mjs" --list\` first.`;
  for (const [file, label] of [
    [UPDATE_SKILL, 'skills/workspace-update/SKILL.md'],
    [UPDATE_SUPPORT, 'a supporting file under /workspace-update'],
    [INIT_SKILL, 'skills/workspace-init/SKILL.md'],
    [INIT_SUPPORT, 'a supporting file under /workspace-init'],
    [NESTED, 'a checklist under a skill'],
    [RECIPE, 'a recipe'],
    [RULE, 'an active rule'],
    [RULE_SKIP, 'an optional rule'],
    [TMPL, 'CLAUDE.md.tmpl'],
  ]) {
    const content = inPlaceOf(file, command);
    const root = makeMarkdownRoot({ [file]: content });
    const violations = checkNoLegacyPaths(root);
    check(`${PLUGIN_ROOT} in ${label} is flagged, at its line`,
      at(violations, 'plugin-root-substitution', file, content, command, /\/scripts\/\.\.\./),
      JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  // Any other skill's SKILL.md keeps it.
  const keep = makeMarkdownRoot({ [SKILL]: inPlaceOf(SKILL, command) });
  check(`${PLUGIN_ROOT} in any other skill's SKILL.md is left alone`,
    JSON.stringify(checkNoLegacyPaths(keep)) === '[]', JSON.stringify(checkNoLegacyPaths(keep), null, 1));
  rmSync(keep, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // An agent that ships in the plugin is addressed as ulysses:<name>. A bare
  // name as a dispatch target — a backticked agent in prose, an `agent:`
  // field — names an agent that is not found.
  for (const [sentence, name] of [
    ['Dispatch the `researcher` agent when the map is missing.', 'researcher'],
    ['Review with one `reviewer` subagent, read-only.', 'reviewer'],
    ['Hand the task to the `implementer` agent.', 'implementer'],
    ['Park it with an `aside-researcher` subagent.', 'aside-researcher'],
    ['agent: researcher', 'researcher'],
    ['agent: "reviewer"', 'reviewer'],
    ["agent: 'implementer'", 'implementer'],
    ['subagent: aside-researcher', 'aside-researcher'],
  ]) {
    const content = inPlaceOf(SKILL, sentence);
    const root = makeMarkdownRoot({ [SKILL]: content });
    const violations = checkNoLegacyPaths(root);
    check(`a bare "${name}" as a dispatch target ("${sentence}") is flagged, naming the namespaced form`,
      at(violations, 'bare-agent-name', SKILL, content, sentence, new RegExp(`ulysses:${name}`)),
      JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  for (const sentence of [
    'Dispatch the `ulysses:researcher` agent when the map is missing.',
    'agent: ulysses:reviewer',
    'agent: "ulysses:implementer"',
    'Three researchers run in parallel, one per question.',
    'researcher-style agents, spawned fresh each phase.',
    'The agency: researchers own the map.',
  ]) {
    const root = makeMarkdownRoot({ [SKILL]: inPlaceOf(SKILL, sentence) });
    check(`"${sentence}" is no bare shipped agent, and is left alone`,
      JSON.stringify(checkNoLegacyPaths(root)) === '[]', JSON.stringify(checkNoLegacyPaths(root), null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  // One dispatch target, one violation: a subagent_type whose prose repeats
  // the bare name is reported once, as the subagent_type it is.
  const twice = inPlaceOf(SKILL, '`subagent_type`: use the `aside-researcher` agent');
  const once = makeMarkdownRoot({ [SKILL]: twice });
  check('a subagent_type and the same bare name in its prose are one violation',
    checkNoLegacyPaths(once).length === 1 && checkNoLegacyPaths(once)[0].kind === 'bare-subagent-type',
    JSON.stringify(checkNoLegacyPaths(once), null, 1));
  rmSync(once, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // hooks.json is data, not text a session reads and acts on: outside the check.
  const root = makeMarkdownRoot({ [HOOKS]: '{ "hooks": { "SessionStart": "node .claude/hooks/x.mjs" } }\n' });
  check('hooks.json is outside the check', JSON.stringify(checkNoLegacyPaths(root)) === '[]',
    JSON.stringify(checkNoLegacyPaths(root), null, 1));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // A template skill named where it sat before the plugin, at the top of
  // .claude/skills/, and the recipes where they sat, at the top of .claude/:
  // nothing is there any more.
  for (const legacy of [
    '.claude/recipes/migrate-from-notion.md',
    '.claude/skills/build-docs-site/scripts/leak-grep.mjs',
    '.claude/skills/workspace-init/SKILL.md',
  ]) {
    const content = inPlaceOf(SKILL, `Read ${legacy} before going on.`);
    const root = makeMarkdownRoot({ [SKILL]: content });
    const violations = checkNoLegacyPaths(root);
    check(`a skill naming ${legacy} is flagged, at its line`,
      at(violations, 'legacy-path', SKILL, content, legacy), JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  // Not a location: a glob over a workspace's own skills, a placeholder for
  // any skill, a path into the plugin itself.
  for (const fine of [
    '.claude/skills/*/SKILL.md',
    '.claude/skills/{name}/SKILL.md',
    '.claude/skills/**',
    '.claude/skills/ulysses/scripts/x.mjs',
    '.claude/skills/ulysses/skills/build-docs-site/scripts/leak-grep.mjs',
  ]) {
    const root = makeMarkdownRoot({ [SKILL]: inPlaceOf(SKILL, `It covers ${fine} too.`) });
    check(`"${fine}" names no pre-plugin location, and is left alone`,
      JSON.stringify(checkNoLegacyPaths(root)) === '[]', JSON.stringify(checkNoLegacyPaths(root), null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

{
  // The scan covers every markdown file the plugin ships — a checklist beside
  // a SKILL.md, a recipe — and the rules and CLAUDE.md.tmpl beside the
  // plugin: all of it is read as a file, and each rule applies in all of it.
  for (const [file, label] of [
    [NESTED, 'a checklist under a skill'], [RECIPE, 'a recipe'], [RULE, 'an active rule'],
    [RULE_SKIP, 'an optional rule'], [TMPL, 'CLAUDE.md.tmpl'],
  ]) {
    for (const [kind, sentence, pattern] of [
      ['legacy-path', 'See .claude/scripts/task-pr.mjs for the details.', /\.claude\/scripts\//],
      ['plugin-root-substitution', `Run \`node "${PLUGIN_ROOT}/scripts/chat-record.mjs" --list\` first.`, /\/scripts\/\.\.\./],
      ['bare-agent-name', 'Dispatch the `researcher` agent when the map is missing.', /ulysses:researcher/],
    ]) {
      const content = inPlaceOf(file, sentence);
      const root = makeMarkdownRoot({ [file]: content });
      const violations = checkNoLegacyPaths(root);
      check(`${label}: ${kind} is flagged there, at its line`,
        at(violations, kind, file, content, sentence, pattern), JSON.stringify(violations, null, 1));
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

{
  // /migrate-sessions, like /workspace-update, is a procedure for work a
  // workspace is moving off: its prose may name the layout it drains, and
  // its commands may not use it.
  const prose = 'Sessions left under `.claude/scripts/migrate-sessions.mjs` are drained first.';
  const allowed = makeMarkdownRoot({ [MIGRATE_SKILL]: inPlaceOf(MIGRATE_SKILL, prose) });
  check('prose in /migrate-sessions may describe the old layout', JSON.stringify(checkNoLegacyPaths(allowed)) === '[]',
    JSON.stringify(checkNoLegacyPaths(allowed), null, 1));
  rmSync(allowed, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  const fenced = clean[MIGRATE_SKILL].replace(ANCHOR, '```bash\nnode .claude/scripts/migrate-sessions.mjs --inventory\n```');
  const flagged = makeMarkdownRoot({ [MIGRATE_SKILL]: fenced });
  check('a legacy path in a fenced command of /migrate-sessions is flagged',
    at(checkNoLegacyPaths(flagged), 'legacy-path', MIGRATE_SKILL, fenced, '.claude/scripts/migrate-sessions.mjs'),
    JSON.stringify(checkNoLegacyPaths(flagged), null, 1));
  rmSync(flagged, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // /workspace-update's own bootstrap location: --upgrade installs the skill
  // at .claude/skills/workspace-update/ on a workspace that has no plugin
  // yet, so the procedure may name it — in prose and in the command that
  // restores it. In any other skill that path is a skill left at the top of
  // .claude/skills/.
  const prose = '`--upgrade` replaced `.claude/skills/workspace-update/` in the launcher.';
  const inProse = makeMarkdownRoot({ [UPDATE_SKILL]: inPlaceOf(UPDATE_SKILL, prose) });
  check('/workspace-update may name its bootstrap location in prose', JSON.stringify(checkNoLegacyPaths(inProse)) === '[]',
    JSON.stringify(checkNoLegacyPaths(inProse), null, 1));
  rmSync(inProse, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  const fenced = clean[UPDATE_SKILL].replace(ANCHOR, '```bash\ngit -C {launcher} checkout -- .claude/skills/workspace-update/\n```');
  const inACommand = makeMarkdownRoot({ [UPDATE_SKILL]: fenced });
  check('/workspace-update may name its bootstrap location in a command',
    JSON.stringify(checkNoLegacyPaths(inACommand)) === '[]', JSON.stringify(checkNoLegacyPaths(inACommand), null, 1));
  rmSync(inACommand, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  const elsewhere = inPlaceOf(SKILL, prose);
  const other = makeMarkdownRoot({ [SKILL]: elsewhere });
  check('the same path in another skill is flagged', at(checkNoLegacyPaths(other), 'legacy-path', SKILL, elsewhere, prose),
    JSON.stringify(checkNoLegacyPaths(other), null, 1));
  rmSync(other, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // An inline code span that is a command — it starts with `node ` — is held
  // to the rule for a fenced command: the prose exemption is for prose.
  const command = 'Once installed, `node .claude/scripts/classify-update.mjs --root .` is equivalent.';
  const content = inPlaceOf(UPDATE_SKILL, command);
  const root = makeMarkdownRoot({ [UPDATE_SKILL]: content });
  check('a legacy path in an inline command of /workspace-update is flagged',
    at(checkNoLegacyPaths(root), 'legacy-path', UPDATE_SKILL, content, '.claude/scripts/classify-update.mjs'),
    JSON.stringify(checkNoLegacyPaths(root), null, 1));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  const notACommand = inPlaceOf(UPDATE_SKILL, 'It prunes with `{payload}/.claude/skills/ulysses/scripts/classify-update.mjs`.');
  const fine = makeMarkdownRoot({ [UPDATE_SKILL]: notACommand });
  check("an inline span that is not a command keeps the prose exemption for the plugin's own paths",
    JSON.stringify(checkNoLegacyPaths(fine)) === '[]', JSON.stringify(checkNoLegacyPaths(fine), null, 1));
  rmSync(fine, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log('# checkNoInlineNode');

{
  const root = makeMarkdownRoot();
  check('markdown with no inline node program reports nothing', JSON.stringify(checkNoInlineNode(root)) === '[]',
    JSON.stringify(checkNoInlineNode(root), null, 1));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // An inline program in a command is flagged at its line, wherever the
  // command sits: a fenced block in a skill or a rule, or an inline span.
  const fenced = (command) => '```bash\n' + command + '\n```';
  const cases = [
    [SKILL, fenced('node --input-type=module -e "console.log(1)"'), 'node --input-type=module', 'a fenced --input-type program in a skill'],
    [RULE, fenced("node -e 'console.log(1)'"), "node -e", 'a fenced node -e in a rule'],
    [RULE_SKIP, fenced('node --no-warnings --eval "1"'), 'node --no-warnings --eval', 'node --eval after another option, in an optional rule'],
    [AGENT, 'Run `node -p 1+1` to check.', 'node -p', 'an inline node -p span in an agent'],
    [TMPL, fenced('NODE_OPTIONS=x node -e "1"'), 'node -e', 'node -e after an environment assignment'],
    [SKILL, fenced('node -pe "1+1"'), 'node -pe', 'combined -pe'],
    [SKILL, fenced('node --eval="1"'), 'node --eval=', '--eval= with its program joined'],
    [SKILL, fenced('node -r ./setup.js -e "1"'), 'node -r', 'an option with a separate value before -e'],
    [SKILL, fenced('node.exe -e "1"'), 'node.exe', 'the Windows spelling node.exe'],
    [SKILL, fenced('"node" -e "1"'), '"node"', 'a quoted node'],
    [SKILL, fenced("node --input-type=module - <<'EOF'\nconsole.log(1)\nEOF"), 'node --input-type=module -', 'an --input-type heredoc'],
    [SKILL, fenced('node \\\n  --no-warnings \\\n  -e "1"'), 'node \\', 'a command continued over lines, reported at its first'],
    [AGENT, 'Run `cd x && node -e "1"` there.', 'cd x', 'an inline span where node is not first'],
  ];
  for (const [file, sentence, needle, label] of cases) {
    const content = inPlaceOf(file, sentence);
    const root = makeMarkdownRoot({ [file]: content });
    const violations = checkNoInlineNode(root);
    check(`${label} is flagged, at its line`, at(violations, 'inline-node', file, content, needle), JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

{
  // A script call, even one whose own flags look alike, and prose naming the
  // pattern it warns against, are not inline programs.
  const fenced = (command) => '```bash\n' + command + '\n```';
  for (const [sentence, label] of [
    [fenced('node "${CLAUDE_PLUGIN_ROOT}/scripts/tracker-setup.mjs" --root . --epic \'auth\' -e'), 'a script call with an -e argument of its own'],
    [fenced('node scripts/run.mjs --eval-mode fast'), 'a script flag that starts with --eval'],
    ['Never write a node -e one-liner in a skill.', 'prose naming node -e outside a command'],
    ['Never write a `node -e` one-liner in a skill.', 'a backticked node -e with no program'],
    ['`node --input-type=module` breaks on Windows.', 'a backticked --input-type with nothing after it'],
    [fenced('ts-node -e "1"'), 'another tool whose name ends in node'],
    [fenced('node scripts/x.mjs --input-type foo'), 'a script flag named --input-type'],
  ]) {
    const root = makeMarkdownRoot({ [SKILL]: inPlaceOf(SKILL, sentence) });
    const violations = checkNoInlineNode(root);
    check(`${label} is not flagged`, violations.length === 0, JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

console.log('# checkHooksRegistered');

// A plugin hooks/ directory: two shipped hooks, both registered, beside a
// helper and a test that are not hooks the plugin registers.
function makeHooksRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hooks-registered-')));
  for (const name of ['session-start', 'repo-write-detection', '_utils', 'session-start.test']) {
    write(root, join(PLUGIN, 'hooks', `${name}.mjs`), '// hook\n');
  }
  write(root, HOOKS, wrapped({
    SessionStart: [{ hooks: [entry('session-start')] }],
    PreToolUse: [{ hooks: [entry('repo-write-detection')] }],
  }));
  return root;
}

{
  const root = makeHooksRoot();
  check('every shipped hook registered reports nothing', JSON.stringify(checkHooksRegistered(root)) === '[]',
    JSON.stringify(checkHooksRegistered(root), null, 1));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // A hook the plugin ships and never registers never runs.
  const root = makeHooksRoot();
  write(root, join(PLUGIN, 'hooks', 'never-registered.mjs'), '// hook\n');
  const violations = checkHooksRegistered(root);
  check('a shipped hook that hooks.json does not register is reported, by name',
    violations.length === 1 && violations[0].kind === 'hook-not-registered' && violations[0].details.includes('hooks/never-registered.mjs'),
    JSON.stringify(violations, null, 1));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // An event dropped from the registration orphans its hook; every other one
  // is still accounted for.
  const root = makeHooksRoot();
  write(root, HOOKS, wrapped({ SessionStart: [{ hooks: [entry('session-start')] }] }));
  const violations = checkHooksRegistered(root);
  check('a hook whose event was dropped is reported, and only it',
    violations.length === 1 && violations[0].details.includes('hooks/repo-write-detection.mjs'),
    JSON.stringify(violations, null, 1));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // Registered on two events is fine — at least once is the rule — and the
  // helper and the test beside the hooks are never demanded.
  const root = makeHooksRoot();
  write(root, HOOKS, wrapped({
    SessionStart: [{ hooks: [entry('session-start'), entry('session-start')] }],
    PreToolUse: [{ hooks: [entry('repo-write-detection')] }],
  }));
  check('a hook registered more than once is fine, and _*.mjs and *.test.mjs are not shipped hooks',
    JSON.stringify(checkHooksRegistered(root)) === '[]', JSON.stringify(checkHooksRegistered(root), null, 1));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  // A registration Claude Code cannot read registers nothing.
  for (const [what, content] of [['missing', undefined], ['unwrapped', JSON.stringify(EVENTS)]]) {
    const root = makeHooksRoot();
    if (content === undefined) rmSync(join(root, HOOKS)); else write(root, HOOKS, content);
    const violations = checkHooksRegistered(root);
    check(`a ${what} hooks.json is reported once, naming every shipped hook`,
      violations.length === 1 && violations[0].kind === 'hook-not-registered'
      && ['session-start.mjs', 'repo-write-detection.mjs'].every((name) => violations[0].details.includes(name)),
      JSON.stringify(violations, null, 1));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

console.log('# the plugin this repo ships');

{
  // The registration, pinned: the events, their order, the hook each entry
  // runs, its timeout in seconds, and the status message Claude Code shows
  // while it runs. A change here is a change to what every workspace runs.
  const document = JSON.parse(readFileSync(join(REPO_ROOT, HOOKS), 'utf8'));
  // Claude Code reads the events from under one "hooks" key. Anywhere else,
  // the plugin is rejected and loads with no hooks at all. Beside it sit the
  // hooks module and, optionally, a description.
  check('the shipped hooks.json holds its events under the "hooks" key, with the hooks module beside it',
    isPlainObject(document) && isPlainObject(document.hooks)
    && Object.keys(document).every((key) => ['hooks', 'modules', 'description'].includes(key))
    && JSON.stringify(document.modules) === JSON.stringify(['./register.tsx']),
    JSON.stringify(Object.keys(document)));
  const hooks = document.hooks ?? {};
  // Each event's groups, each with its matcher (null for none) and its
  // entries: the hook it runs, its timeout in seconds, its status message.
  const shape = Object.fromEntries(Object.entries(hooks).map(([event, groups]) => [event, groups.map((g) => [g.matcher ?? null, g.hooks.map((h) => [
    h.args[0].replace('${CLAUDE_PLUGIN_ROOT}/hooks/', ''), h.timeout, h.statusMessage ?? null,
  ])])]));
  check('hooks.json registers the nine hooks on their events, in order, with timeouts in seconds',
    JSON.stringify(shape) === JSON.stringify({
      SessionStart: [[null, [
        ['workspace-update-check.mjs', 5, 'Checking for workspace updates...'],
        ['session-start.mjs', 30, 'Syncing workspace...'],
        ['version-freshness-check.mjs', 5, 'Checking template freshness...'],
      ]]],
      SubagentStart: [[null, [['subagent-start.mjs', 5, 'Loading shared context...']]]],
      PreCompact: [[null, [['pre-compact.mjs', 5, 'Asking the summary to list uncaptured work...']]]],
      PostCompact: [[null, [['post-compact.mjs', 5, null]]]],
      // The hooks module gives the workspace-update-check notice before every
      // tool call and judges Edit and Write for repo-write-detection; the
      // command hook of the latter is left the Bash half alone.
      PreToolUse: [
        [null, [['bash-output-advisory.mjs', 5, null]]],
        ['Bash', [['repo-write-detection.mjs', 5, null]]],
      ],
      SessionEnd: [[null, [['session-end.mjs', 15, 'Saving session state...']]]],
    }),
    JSON.stringify(shape, null, 1));

  // Every hook the plugin ships is registered, and nothing else is.
  const shipped = readdirSync(join(REPO_ROOT, PLUGIN, 'hooks')).filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && !name.startsWith('_'));
  const registered = Object.values(hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.args[0].split('/').pop())));
  check('every shipped hook file is registered, and only shipped hook files are',
    JSON.stringify([...new Set(registered)].sort()) === JSON.stringify(shipped.sort()), `shipped ${shipped}; registered ${registered}`);

  // Every check passes against the real tree.
  for (const [name, fn] of [['checkPluginManifest', checkPluginManifest], ['checkHooksExecForm', checkHooksExecForm], ['checkHooksRegistered', checkHooksRegistered], ['checkSettingsHasNoHooks', checkSettingsHasNoHooks], ['checkNoLegacyPaths', checkNoLegacyPaths], ['checkNoInlineNode', checkNoInlineNode]]) {
    const violations = fn(REPO_ROOT);
    check(`${name} passes on this repository`, violations.length === 0, JSON.stringify(violations, null, 1));
  }
  check('the plugin manifest is at .claude-plugin/plugin.json', existsSync(join(REPO_ROOT, MANIFEST)));
  check('no enabledPlugins entry for ulysses in the template settings',
    !JSON.parse(readFileSync(join(REPO_ROOT, SETTINGS), 'utf8')).enabledPlugins?.ulysses);
}

console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
