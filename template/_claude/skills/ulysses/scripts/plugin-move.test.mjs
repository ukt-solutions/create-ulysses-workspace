#!/usr/bin/env node
// Unit tests for plugin-move.mjs — the map between the layout a workspace had
// before the plugin and the layout it moves to.
// Run: node template/_claude/skills/ulysses/scripts/plugin-move.test.mjs
import {
  PLUGIN_ROOT,
  legacyPath,
  pluginPath,
  rewriteRegistryKeys,
  rewriteLegacyPaths,
  hookNameFromCommand,
  rewriteHookPath,
} from './plugin-move.mjs';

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
  if (cond) passed++;
  else { failed++; console.error(`  FAIL: ${msg}`); }
}

console.log('# plugin-move');

// 1. Where the plugin installs
assertEq(PLUGIN_ROOT, '.claude/skills/ulysses', 'the plugin installs at .claude/skills/ulysses');

// 2. legacyPath: a plugin path to the path it had before the plugin — one
//    path of each kind, and the nested ones.
{
  const cases = [
    ['a skill', '.claude/skills/ulysses/skills/aside/SKILL.md', '.claude/skills/aside/SKILL.md'],
    ['a file beside a skill', '.claude/skills/ulysses/skills/build-docs-site/checklists/review.md', '.claude/skills/build-docs-site/checklists/review.md'],
    ['an agent', '.claude/skills/ulysses/agents/reviewer.md', '.claude/agents/reviewer.md'],
    ['a hook', '.claude/skills/ulysses/hooks/session-start.mjs', '.claude/hooks/session-start.mjs'],
    ['a hook helper', '.claude/skills/ulysses/hooks/_utils.mjs', '.claude/hooks/_utils.mjs'],
    ['a script', '.claude/skills/ulysses/scripts/task-pr.mjs', '.claude/scripts/task-pr.mjs'],
    ['a script in a subfolder', '.claude/skills/ulysses/scripts/trackers/github-issues.mjs', '.claude/scripts/trackers/github-issues.mjs'],
    ['a lib module', '.claude/skills/ulysses/lib/freshness.mjs', '.claude/lib/freshness.mjs'],
    ['a recipe', '.claude/skills/ulysses/recipes/migrate-from-notion.md', '.claude/recipes/migrate-from-notion.md'],
  ];
  for (const [what, plugin, legacy] of cases) {
    assertEq(legacyPath(plugin), legacy, `legacyPath of ${what}`);
  }
}

// 3. legacyPath: what never had an old location
{
  const nulls = [
    ['.claude/skills/ulysses/.claude-plugin/plugin.json', 'the plugin manifest, new with the plugin'],
    ['.claude/skills/ulysses/hooks/hooks.json', 'the hook registration, new with the plugin'],
    ['.claude/skills/ulysses/README.md', 'a file the plugin added later'],
    ['.claude/skills/ulysses', 'the plugin folder itself'],
    ['.claude/skills/ulysses/', 'the plugin folder with a trailing slash'],
    ['.claude/skills/ulysses/skills', 'the skills folder, no skill named'],
    ['.claude/skills/ulysses/skills/aside', 'a skill folder, no file named'],
    ['.claude/skills/aside/SKILL.md', "a workspace's own skill, outside the plugin"],
    ['.claude/skills/ulysses-other/skills/aside/SKILL.md', 'a folder that merely begins like the plugin'],
    ['.claude/hooks/session-start.mjs', 'already a legacy path'],
    ['.claude/rules/coherent-revisions.md', 'a rule, which never moved'],
    ['skills/ulysses/scripts/x.mjs', 'a registry key, not workspace-relative'],
    [undefined, 'undefined'],
    [null, 'null'],
    [42, 'a number'],
  ];
  for (const [value, what] of nulls) {
    assertEq(legacyPath(value), null, `legacyPath of ${what} is null`);
  }
}

// 4. pluginPath: the inverse, and the two agree in both directions
{
  const cases = [
    ['.claude/skills/aside/SKILL.md', '.claude/skills/ulysses/skills/aside/SKILL.md'],
    ['.claude/skills/build-docs-site/scripts/leak-grep.mjs', '.claude/skills/ulysses/skills/build-docs-site/scripts/leak-grep.mjs'],
    ['.claude/agents/reviewer.md', '.claude/skills/ulysses/agents/reviewer.md'],
    ['.claude/hooks/session-start.mjs', '.claude/skills/ulysses/hooks/session-start.mjs'],
    ['.claude/hooks/_utils.mjs', '.claude/skills/ulysses/hooks/_utils.mjs'],
    ['.claude/scripts/trackers/github-issues.mjs', '.claude/skills/ulysses/scripts/trackers/github-issues.mjs'],
    ['.claude/lib/freshness.mjs', '.claude/skills/ulysses/lib/freshness.mjs'],
    ['.claude/recipes/migrate-from-notion.md', '.claude/skills/ulysses/recipes/migrate-from-notion.md'],
  ];
  for (const [legacy, plugin] of cases) {
    assertEq(pluginPath(legacy), plugin, `pluginPath of ${legacy}`);
    assertEq(pluginPath(legacyPath(plugin)), plugin, `round trip from the plugin side: ${plugin}`);
    assertEq(legacyPath(pluginPath(legacy)), legacy, `round trip from the legacy side: ${legacy}`);
  }

  const nulls = [
    ['.claude/skills/ulysses/skills/aside/SKILL.md', 'already a plugin path'],
    ['.claude/skills/ulysses', 'the plugin folder itself'],
    ['.claude/skills/ulysses/', 'the plugin folder with a trailing slash'],
    ['.claude/skills/ulysses/hooks/hooks.json', 'the hook registration'],
    ['.claude/hooks/hooks.json', 'nothing a legacy workspace had'],
    ['.claude/skills', 'the skills folder, no skill named'],
    ['.claude/skills/my-skill', 'a skill folder, no file named'],
    ['.claude/scripts', 'a root, no file named'],
    ['.claude/rules/coherent-revisions.md', 'a rule'],
    ['.claude/settings.json', 'settings'],
    ['.claude/template-modifications.json', 'the registry'],
    ['skills/aside/SKILL.md', 'a registry key, not workspace-relative'],
    ['CLAUDE.md', 'a root file'],
    [undefined, 'undefined'],
    [null, 'null'],
  ];
  for (const [value, what] of nulls) {
    assertEq(pluginPath(value), null, `pluginPath of ${what} is null`);
  }
}

// 5. rewriteRegistryKeys: the registry follows the move
{
  // A key is rewritten only for a file this update moves, named among the
  // moved paths. Sitting under one of the five roots is not enough: a script
  // of the workspace's own sits under scripts/ too, a workspace's own skill
  // under skills/, and so does a file the template used to ship and has
  // dropped — all of them stay exactly where they are, and so must the
  // reasons recorded for them. localFiles is never rewritten; an entry that
  // matched a moved path is reported, because from now on it excludes
  // nothing.
  const registry = {
    localFiles: ['skills/my-skill/**', 'rules/our-own.md', 'scripts/our-helper.mjs', 'hooks/*-start.mjs'],
    modifications: {
      'scripts/task-pr.mjs': 'our PR title format',
      'hooks/session-start.mjs': 'an extra setup line',
      'lib/freshness.mjs': 'a longer TTL',
      'agents/reviewer.md': 'our review checklist',
      'recipes/migrate-from-notion.md': 'the old export',
      'skills/start-work/SKILL.md': 'our issue flow',
      'skills/my-skill/SKILL.md': 'ours',
      'rules/core.md': 'our stricter lint gate',
      'skills/ulysses/scripts/chat-record.mjs': 'already at the plugin path',
    },
  };
  const movedFrom = [
    '.claude/scripts/task-pr.mjs',
    '.claude/scripts/classify-update.mjs',
    '.claude/hooks/session-start.mjs',
    '.claude/lib/freshness.mjs',
    '.claude/agents/reviewer.md',
    '.claude/recipes/migrate-from-notion.md',
    '.claude/skills/start-work/SKILL.md',
  ];
  const before = JSON.stringify(registry);
  const out = rewriteRegistryKeys(registry, { movedFrom });
  assertEq(out.registry.modifications, {
    'skills/ulysses/scripts/task-pr.mjs': 'our PR title format',
    'skills/ulysses/hooks/session-start.mjs': 'an extra setup line',
    'skills/ulysses/lib/freshness.mjs': 'a longer TTL',
    'skills/ulysses/agents/reviewer.md': 'our review checklist',
    'skills/ulysses/recipes/migrate-from-notion.md': 'the old export',
    'skills/ulysses/skills/start-work/SKILL.md': 'our issue flow',
    'skills/my-skill/SKILL.md': 'ours',
    'rules/core.md': 'our stricter lint gate',
    'skills/ulysses/scripts/chat-record.mjs': 'already at the plugin path',
  }, 'each moved key is rewritten where it sits, and every other key keeps its place');
  assertEq(out.registry.localFiles, registry.localFiles, 'localFiles is never rewritten');
  assertEq(out.rewritten, [
    ['agents/reviewer.md', 'skills/ulysses/agents/reviewer.md'],
    ['hooks/session-start.mjs', 'skills/ulysses/hooks/session-start.mjs'],
    ['lib/freshness.mjs', 'skills/ulysses/lib/freshness.mjs'],
    ['recipes/migrate-from-notion.md', 'skills/ulysses/recipes/migrate-from-notion.md'],
    ['scripts/task-pr.mjs', 'skills/ulysses/scripts/task-pr.mjs'],
    ['skills/start-work/SKILL.md', 'skills/ulysses/skills/start-work/SKILL.md'],
  ], 'every rewrite is reported as the old key and the new one, sorted');
  assertEq(out.localFilesHits, ['hooks/*-start.mjs'], 'a localFiles entry that matched a moved path is reported');
  assertEq(JSON.stringify(registry), before, 'the registry handed in is not changed');

  // The registry comes back with its keys in the plugin's layout: each
  // rewritten key names the plugin path of the file it described.
  for (const [oldKey, newKey] of out.rewritten) {
    assertEq(pluginPath(`.claude/${oldKey}`), `.claude/${newKey}`, `${oldKey} was rewritten to its plugin path`);
  }

  // ownScriptKeyNotRewritten / droppedScriptKeepsReason — keys under a moved
  // root for files that did not move. The workspace's own script was never
  // shipped; the dropped one was shipped once and is no longer, so it stays
  // put and is offered as a removal. Neither key follows anything.
  const stayed = rewriteRegistryKeys({
    localFiles: [],
    modifications: {
      'scripts/mine.mjs': 'ours, never shipped',
      'scripts/gone.mjs': 'shipped in 0.29, dropped in 0.30',
      'scripts/task-pr.mjs': 'moved',
    },
  }, { movedFrom: ['.claude/scripts/task-pr.mjs'] });
  assertEq(stayed.registry.modifications, {
    'scripts/mine.mjs': 'ours, never shipped',
    'scripts/gone.mjs': 'shipped in 0.29, dropped in 0.30',
    'skills/ulysses/scripts/task-pr.mjs': 'moved',
  }, 'a key under scripts/ is rewritten only when its file is among the moved paths');
  assertEq(stayed.rewritten, [['scripts/task-pr.mjs', 'skills/ulysses/scripts/task-pr.mjs']],
    'and only that rewrite is reported');

  // With nothing moved to match against, nothing is rewritten — not a key
  // under a moved root, and not a skill key.
  const alone = rewriteRegistryKeys({
    localFiles: ['hooks/**'],
    modifications: { 'scripts/x.mjs': 'a', 'skills/start-work/SKILL.md': 'b' },
  });
  assertEq(alone, {
    registry: { localFiles: ['hooks/**'], modifications: { 'scripts/x.mjs': 'a', 'skills/start-work/SKILL.md': 'b' } },
    rewritten: [],
    localFilesHits: [],
  }, 'with nothing moved to match against');

  // A key whose new path is already taken is left as it is, so no recorded
  // reason is lost.
  const taken = rewriteRegistryKeys({
    localFiles: [],
    modifications: { 'scripts/x.mjs': 'the old reason', 'skills/ulysses/scripts/x.mjs': 'the newer reason' },
  }, { movedFrom: ['.claude/scripts/x.mjs'] });
  assertEq(taken.registry.modifications, { 'scripts/x.mjs': 'the old reason', 'skills/ulysses/scripts/x.mjs': 'the newer reason' },
    'a key whose new path is already registered is left alone');
  assertEq(taken.rewritten, [], 'and is not reported as rewritten');

  // An exact localFiles entry counts like a glob; one naming a file that
  // stayed is no hit.
  const exact = rewriteRegistryKeys(
    { localFiles: ['hooks/session-start.mjs', 'hooks/never-moved.mjs', 'skills/start-work/**'], modifications: {} },
    { movedFrom: ['.claude/hooks/session-start.mjs'] },
  );
  assertEq(exact.localFilesHits, ['hooks/session-start.mjs'], 'an exact entry and a glob are both matched against the moved paths, and only what moved counts');

  // An empty registry is an empty job.
  assertEq(rewriteRegistryKeys({ localFiles: [], modifications: {} }, { movedFrom: ['.claude/scripts/x.mjs'] }),
    { registry: { localFiles: [], modifications: {} }, rewritten: [], localFilesHits: [] }, 'an empty registry stays empty');
}

// 6. rewriteLegacyPaths: for a skill kept at its old path as a shadow, whose
//    text still names the machinery where it used to be
{
  const cases = [
    ['node .claude/scripts/x.mjs --root .', 'node .claude/skills/ulysses/scripts/x.mjs --root .', 'a script'],
    ['`.claude/hooks/session-start.mjs`', '`.claude/skills/ulysses/hooks/session-start.mjs`', 'a hook'],
    ['import x from "./.claude/lib/freshness.mjs"', 'import x from "./.claude/skills/ulysses/lib/freshness.mjs"', 'a lib module'],
    ['`.claude/agents/reviewer.md`', '`.claude/skills/ulysses/agents/reviewer.md`', 'an agent'],
    ['`.claude/recipes/migrate-from-notion.md`', '`.claude/skills/ulysses/recipes/migrate-from-notion.md`', 'a recipe'],
    ['a .claude/scripts/a.mjs then .claude/hooks/b.mjs', 'a .claude/skills/ulysses/scripts/a.mjs then .claude/skills/ulysses/hooks/b.mjs', 'two in one line'],
    ['a .claude/scripts/a.mjs\nb .claude/lib/b.mjs\n', 'a .claude/skills/ulysses/scripts/a.mjs\nb .claude/skills/ulysses/lib/b.mjs\n', 'two on two lines, line endings kept'],
  ];
  for (const [text, expected, what] of cases) {
    assertEq(rewriteLegacyPaths(text), expected, `rewriteLegacyPaths rewrites ${what}`);
  }
  const untouched = [
    'Nothing to see here.\n',
    'node .claude/skills/ulysses/scripts/x.mjs',
    'node "${CLAUDE_PLUGIN_ROOT}/scripts/x.mjs"',
    '`.claude/skills/aside/SKILL.md`',
    '`.claude/rules/core.md`',
    '`.claude/settings.json`',
    '.claude/other-thing/x.mjs',
    '',
  ];
  for (const text of untouched) {
    assertEq(rewriteLegacyPaths(text), text, `rewriteLegacyPaths leaves ${JSON.stringify(text)} as it is`);
  }
  // A set of the files the plugin holds, as their old paths: a reference is
  // followed only when what it names is one of them — a file by its path, a
  // family of files or a bare folder by the folder holding one. What the
  // plugin does not hold is the workspace's own, or something the template
  // dropped: it is still where the text says, and the text stays as it is.
  const known = new Set([
    '.claude/scripts/chat-record.mjs',
    '.claude/scripts/trackers/github-issues.mjs',
    '.claude/hooks/session-start.mjs',
    '.claude/agents/reviewer.md',
  ]);
  const followed = [
    ['node .claude/scripts/chat-record.mjs --root .', 'node .claude/skills/ulysses/scripts/chat-record.mjs --root .', 'a file the plugin holds, and only its path'],
    ['`.claude/scripts/my-helper.mjs`', '`.claude/scripts/my-helper.mjs`', "a script of the workspace's own"],
    ['`.claude/agents/reviewer.md`', '`.claude/skills/ulysses/agents/reviewer.md`', 'an agent the plugin holds'],
    ['`.claude/agents/my-agent.md`', '`.claude/agents/my-agent.md`', "an agent of the workspace's own"],
    ['`.claude/recipes/migrate-from-notion.md`', '`.claude/recipes/migrate-from-notion.md`', 'a file the template dropped'],
    ['`.claude/scripts/trackers/{type}.mjs`', '`.claude/skills/ulysses/scripts/trackers/{type}.mjs`', 'a family of files, by the folder that holds one'],
    ['`.claude/scripts/forges/{type}.mjs`', '`.claude/scripts/forges/{type}.mjs`', 'a family in a folder the plugin holds nothing in'],
    ['the hooks in `.claude/hooks/`', 'the hooks in `.claude/skills/ulysses/hooks/`', 'a bare folder the plugin holds'],
    ['`.claude/recipes/`', '`.claude/recipes/`', 'a bare folder the plugin holds nothing in'],
    ['`.claude/agents/*.md` and `.claude/lib/**`', '`.claude/skills/ulysses/agents/*.md` and `.claude/lib/**`', 'a glob, like the bare folder it names'],
    ['Run node .claude/scripts/chat-record.mjs.', 'Run node .claude/skills/ulysses/scripts/chat-record.mjs.', 'a sentence ending right after the path'],
    ['see .claude/scripts/chat-record.mjs:12 and .claude/agents/reviewer.md’s dispatch', 'see .claude/skills/ulysses/scripts/chat-record.mjs:12 and .claude/skills/ulysses/agents/reviewer.md’s dispatch', 'a line number after the path, and a possessive'],
    ['x .claude/scripts/gone.mjs, .claude/hooks/session-start.mjs; y', 'x .claude/scripts/gone.mjs, .claude/skills/ulysses/hooks/session-start.mjs; y', 'two on one line, one followed and one not'],
    ['a .claude/scripts/chat-record.mjs\r\nb .claude/scripts/my-helper.mjs\r\n', 'a .claude/skills/ulysses/scripts/chat-record.mjs\r\nb .claude/scripts/my-helper.mjs\r\n', 'two on two CRLF lines, the line endings kept'],
    ['node .claude/skills/ulysses/scripts/chat-record.mjs', 'node .claude/skills/ulysses/scripts/chat-record.mjs', 'a path already under the plugin'],
  ];
  for (const [text, expected, what] of followed) {
    assertEq(rewriteLegacyPaths(text, known), expected, `rewriteLegacyPaths, given the held files, rewrites ${what}`);
  }
  // Without the set, or with an empty one, every reference is followed or
  // none is — the whole text, one way or the other.
  const several = 'a .claude/scripts/x.mjs, `.claude/hooks/y.mjs`, .claude/lib/z.mjs\n';
  assertEq(rewriteLegacyPaths(several, new Set()), several, 'rewriteLegacyPaths with nothing held follows no reference');
  for (const text of [several, ...followed.map(([text]) => text)]) {
    assertEq(rewriteLegacyPaths(text, null), rewriteLegacyPaths(text), 'rewriteLegacyPaths given null follows every reference, as the one-argument form does');
  }
  assertEq(rewriteLegacyPaths('', known), '', 'rewriteLegacyPaths of empty text is empty');

  // ---- rewriteFollowsAnchoredReference ----
  // A reference with an anchor is looked up without the anchor, which stays
  // in the text.
  for (const [text, expected, what] of [
    ['see .claude/scripts/chat-record.mjs#L10', 'see .claude/skills/ulysses/scripts/chat-record.mjs#L10', 'a held file with a line anchor'],
    ['`.claude/scripts/trackers/#adapters`', '`.claude/skills/ulysses/scripts/trackers/#adapters`', 'a held folder with an anchor'],
    ['`.claude/scripts/gone.mjs#L10`', '`.claude/scripts/gone.mjs#L10`', "a file the plugin does not hold, anchor or not"],
  ]) {
    assertEq(rewriteLegacyPaths(text, known), expected, `rewriteFollowsAnchoredReference: ${what}`);
  }

  // ---- rewriteFollowsSlashlessFolder ----
  // A folder named without its trailing slash is a folder all the same when
  // a held file lies in it.
  for (const [text, expected, what] of [
    ['the adapters in `.claude/scripts/trackers`', 'the adapters in `.claude/skills/ulysses/scripts/trackers`', 'a folder holding a held file'],
    ['`.claude/scripts/forges`', '`.claude/scripts/forges`', 'a folder holding none'],
    ['`.claude/scripts/chat-record`', '`.claude/scripts/chat-record`', 'the start of a held file\'s name, which is no folder'],
  ]) {
    assertEq(rewriteLegacyPaths(text, known), expected, `rewriteFollowsSlashlessFolder: ${what}`);
  }

  // ---- rewriteLeavesVariableReference ----
  // A reference completed by a shell variable names no file the set can
  // know, and stays as it is.
  for (const [text, what] of [
    ['node .claude/scripts/$NAME.mjs', 'a shell variable'],
    ['node ".claude/scripts/${name}.mjs"', 'a braced one'],
    ['node "$DIR"/.claude/scripts/$NAME.mjs', 'beside a variable before the path'],
  ]) {
    assertEq(rewriteLegacyPaths(text, known), text, `rewriteLeavesVariableReference: ${what}`);
    assertEq(rewriteLegacyPaths(text), text.replace('.claude/scripts/', '.claude/skills/ulysses/scripts/'),
      `rewriteLeavesVariableReference: without the set the reference is followed, ${what}`);
  }
}

// 7. hookNameFromCommand: the hook an old registration runs
{
  // The command the old settings.json carried, with its cygpath fork for Git
  // Bash on Windows.
  const old = 'node "$(if command -v cygpath >/dev/null 2>&1; then cygpath -u "${CLAUDE_PROJECT_DIR:-$PWD}"; else echo "${CLAUDE_PROJECT_DIR:-$PWD}"; fi)"/.claude/hooks/session-start.mjs';
  assertEq(hookNameFromCommand(old), 'session-start', 'the old template command, cygpath fork and all');
  assertEq(hookNameFromCommand('node .claude/hooks/bash-output-advisory.mjs'), 'bash-output-advisory', 'a plain command');
  assertEq(hookNameFromCommand('node "/abs/ws/.claude/hooks/workspace-update-check.mjs" --flag'), 'workspace-update-check', 'an absolute path with a flag');
  // A Windows workspace spells the path with backslashes.
  assertEq(hookNameFromCommand('node "C:\\ws\\.claude\\hooks\\session-start.mjs"'), 'session-start', 'a backslash-separated path');
  assertEq(hookNameFromCommand('node .claude\\hooks/subagent-start.mjs'), 'subagent-start', 'mixed separators');
  for (const [cmd, what] of [
    ['node .claude/scripts/x.mjs', 'a script'],
    ['echo hi', 'no path at all'],
    ['node .claude/hooks/_utils.mjs', 'a helper, which is no hook'],
    ['node .claude/hooks/Hook.mjs', 'an uppercase name'],
    ['node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs"', "the plugin's own registration"],
    [undefined, 'undefined'],
    [null, 'null'],
    [42, 'a number'],
    ['', 'an empty string'],
  ]) {
    assertEq(hookNameFromCommand(cmd), null, `hookNameFromCommand of ${what} is null`);
  }
  // Given the registration itself, the script is also looked for in the
  // elements of `args` — the exec form, where the command is the program and
  // the script is an argument. The command is read first.
  for (const [entry, expected, what] of [
    [{ type: 'command', command: 'node', args: ['.claude/hooks/session-start.mjs', '--verbose'] }, 'session-start', 'an exec-form registration'],
    [{ command: 'node', args: ['--flag', '$CLAUDE_PROJECT_DIR/.claude/hooks/session-start.mjs'] }, 'session-start', 'the script behind another argument'],
    [{ command: 'node .claude/hooks/a.mjs', args: ['.claude/hooks/b.mjs'] }, 'a', 'a command that names a script before the args do'],
    [{ command: 'echo hi', args: [42, null, '.claude/hooks/subagent-start.mjs'] }, 'subagent-start', 'args that hold other things than strings'],
    [{ command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs'] }, null, "the plugin's own registration"],
    [{ command: 'node', args: 'not-an-array' }, null, 'args that are no array'],
    [{ command: 'echo hi' }, null, 'no args at all'],
    [[], null, 'an array'],
    [undefined, null, 'undefined'],
  ]) {
    assertEq(hookNameFromCommand(entry), expected, `hookNameFromCommand of ${what}`);
  }
  // The first script named is the hook, whatever follows it in the command.
  assertEq(hookNameFromCommand('node .claude/hooks/a.mjs && node .claude/hooks/b.mjs'), 'a', 'hookNameFromCommand of a command naming two scripts');
}

// 8. rewriteHookPath: a registration with its script's path followed to the
//    plugin's copy, and nothing else about it touched
{
  const PLUGIN = '.claude/skills/ulysses';
  const cygpath = 'node "$(if command -v cygpath >/dev/null 2>&1; then cygpath -u "${CLAUDE_PROJECT_DIR:-$PWD}"; else echo "${CLAUDE_PROJECT_DIR:-$PWD}"; fi)"/';
  for (const [entry, expected, what] of [
    // The string form: the path segment alone changes, inside the command.
    [{ type: 'command', command: `${cygpath}.claude/hooks/session-end.mjs`, timeout: 60000 },
      { type: 'command', command: `${cygpath}.claude/skills/ulysses/hooks/session-end.mjs`, timeout: 60000 }, 'the 0.29 command, cygpath fork and timeout kept'],
    [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/session-end.mjs" --verbose' },
      { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/skills/ulysses/hooks/session-end.mjs" --verbose' }, 'the arguments after the script kept'],
    [{ command: 'node $CLAUDE_PROJECT_DIR/.claude/hooks/session-start.mjs' },
      { command: 'node $CLAUDE_PROJECT_DIR/.claude/skills/ulysses/hooks/session-start.mjs' }, 'an unquoted project directory before the path'],
    [{ command: 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/session-start.mjs --flag' },
      { command: 'node "$CLAUDE_PROJECT_DIR"/.claude/skills/ulysses/hooks/session-start.mjs --flag' }, 'a quoted one, the slash outside the quotes'],
    [{ command: 'node "C:\\ws\\.claude\\hooks\\session-start.mjs"', statusMessage: 'Starting' },
      { command: 'node "C:\\ws\\.claude\\skills\\ulysses\\hooks\\session-start.mjs"', statusMessage: 'Starting' }, 'a backslash-separated path, separators and key order kept'],
    [{ command: 'node .claude\\hooks/subagent-start.mjs' },
      { command: 'node .claude\\skills\\ulysses\\hooks/subagent-start.mjs' }, 'mixed separators, each kept where it was and the inserted ones taken from the first'],
    // The exec form: the matching args element alone changes.
    [{ type: 'command', command: 'node', args: ['$CLAUDE_PROJECT_DIR/.claude/hooks/session-start.mjs', '--verbose'], timeout: 30 },
      { type: 'command', command: 'node', args: ['$CLAUDE_PROJECT_DIR/.claude/skills/ulysses/hooks/session-start.mjs', '--verbose'], timeout: 30 }, 'the exec form, the other arguments and the timeout kept'],
    [{ command: 'node', args: ['--trace-warnings', '.claude/hooks/session-start.mjs', '.claude/hooks/session-start.mjs'] },
      { command: 'node', args: ['--trace-warnings', '.claude/skills/ulysses/hooks/session-start.mjs', '.claude/skills/ulysses/hooks/session-start.mjs'] }, 'each element that names the script'],
    // Every occurrence, and in every string of the registration.
    [{ command: 'node .claude/hooks/session-start.mjs && node .claude/hooks/session-start.mjs' },
      { command: 'node .claude/skills/ulysses/hooks/session-start.mjs && node .claude/skills/ulysses/hooks/session-start.mjs' }, 'a path named twice in one command'],
    [{ command: 'node', args: ['.claude/hooks/session-start.mjs; .claude\\hooks\\subagent-start.mjs', '--hook', '.claude/hooks/session-start.mjs'] },
      { command: 'node', args: ['.claude/skills/ulysses/hooks/session-start.mjs; .claude\\skills\\ulysses\\hooks\\subagent-start.mjs', '--hook', '.claude/skills/ulysses/hooks/session-start.mjs'] }, 'every occurrence in an element, and every element'],
    [{ type: 'command', command: 'node .claude/hooks/session-start.mjs', args: ['--hook', '.claude/hooks/subagent-start.mjs'] },
      { type: 'command', command: 'node .claude/skills/ulysses/hooks/session-start.mjs', args: ['--hook', '.claude/skills/ulysses/hooks/subagent-start.mjs'] }, 'the command and the args alike'],
    // Nothing to follow: the registration comes back as it went in.
    [{ type: 'command', command: 'node', args: [`${PLUGIN}/hooks/session-start.mjs`] }, null, 'a registration already pointed at the plugin'],
    [{ type: 'command', command: 'echo hi' }, null, 'a registration naming no script'],
    [{ type: 'command', command: 'node', args: [42] }, null, 'args that name no script'],
  ]) {
    if (expected === null) {
      assertEq(rewriteHookPath(entry), entry, `rewriteHookPath returns the registration as it is: ${what}`);
    } else {
      const before = JSON.stringify(entry);
      assertEq(JSON.stringify(rewriteHookPath(entry)), JSON.stringify(expected), `rewriteHookPath: ${what}`);
      assertEq(JSON.stringify(entry), before, `rewriteHookPath leaves the registration handed in unchanged: ${what}`);
    }
  }
  assertEq(rewriteHookPath('echo hi'), 'echo hi', 'rewriteHookPath of a string is that string');
}

console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
