#!/usr/bin/env node
// Unit tests for _utils.mjs: where a hook finds its workspace and when it is
// switched off, the config summary line the session-start hook injects, and
// the legacy-session detection the nudge, the audit and /workspace-update
// share.
// Run: node template/_claude/skills/ulysses/hooks/_utils.test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import {
  configSummary,
  getWorkspaceRoot,
  hookOutput,
  isHookDisabled,
  listLegacySessions,
} from './_utils.mjs';

let failed = 0;
let passed = 0;

function assertEq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${msg}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

// getWorkspaceRoot: the project directory the hook's caller names
//
// Claude Code hands a hook its workspace as CLAUDE_PROJECT_DIR. Anything else
// that runs a hook — a test, a shell — sets no such variable, and the hook
// falls back to the directory it was started in. The hook's own location is
// never consulted: it says nothing about where the workspace is.
{
  const saved = process.env.CLAUDE_PROJECT_DIR;
  try {
    process.env.CLAUDE_PROJECT_DIR = '/x/ws';
    assertEq(getWorkspaceRoot(), resolve('/x/ws'), 'CLAUDE_PROJECT_DIR is the workspace');

    for (const blank of ['', '   ']) {
      process.env.CLAUDE_PROJECT_DIR = blank;
      assertEq(getWorkspaceRoot(), process.cwd(), `a blank CLAUDE_PROJECT_DIR (${JSON.stringify(blank)}) falls back to the cwd`);
    }

    delete process.env.CLAUDE_PROJECT_DIR;
    assertEq(getWorkspaceRoot(), process.cwd(), 'with no CLAUDE_PROJECT_DIR the cwd is the workspace');
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = saved;
  }
}

// isHookDisabled: the workspace's switch for a hook the Ulysses plugin
// registers. The list lives in workspace.json, and it counts only while the
// plugin's own registration is running (CLAUDE_PLUGIN_ROOT is set) — a
// workspace that registers the same hook file in its own settings.json keeps
// that registration. Bad input always means "not disabled": the guards stay on.
{
  const roots = [];
  // A root whose workspace.json holds the given `workspace` object.
  const rootWith = (workspace) => {
    const root = mkdtempSync(join(tmpdir(), 'utils-disabled-'));
    roots.push(root);
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace, repos: {} }));
    return root;
  };
  const PLUGIN = { CLAUDE_PLUGIN_ROOT: '/p' };
  const HOOK = 'bash-output-advisory';
  try {
    // disabledHooksListed: under the plugin registration, a listed hook is
    // off and an unlisted one keeps running.
    const listed = rootWith({ disabledHooks: [HOOK] });
    assertEq(isHookDisabled(listed, HOOK, PLUGIN), true, 'a listed hook is disabled when the plugin registration runs it');
    assertEq(isHookDisabled(listed, 'session-start', PLUGIN), false, 'a hook that is not listed keeps running');
    assertEq(isHookDisabled(listed, `${HOOK}.mjs`, PLUGIN), false, 'an entry is the bare name — the same name with .mjs is another hook');

    // disabledHooksOnlyForPluginRuns: the same list with no plugin in the
    // environment switches nothing off.
    assertEq(isHookDisabled(listed, HOOK, {}), false, 'a listed hook keeps running without CLAUDE_PLUGIN_ROOT');
    assertEq(isHookDisabled(listed, HOOK, { CLAUDE_PLUGIN_ROOT: '' }), false, 'and with an empty CLAUDE_PLUGIN_ROOT');
    assertEq(isHookDisabled(listed, HOOK, { CLAUDE_PLUGIN_ROOT: '   ' }), false, 'and with a blank CLAUDE_PLUGIN_ROOT');

    // With no env given, the process's own environment decides — and a test
    // process, like a workspace's own settings.json registration, has none.
    assertEq(isHookDisabled(listed, HOOK), false, 'the default is the process environment, where no plugin registration is running');

    // No list, or an empty one: nothing is disabled.
    assertEq(isHookDisabled(rootWith({}), HOOK, PLUGIN), false, 'a workspace without the key disables nothing');
    assertEq(isHookDisabled(rootWith({ disabledHooks: [] }), HOOK, PLUGIN), false, 'an empty list disables nothing');

    // disabledHooksBadInput: each of these leaves the hook running.
    const missing = mkdtempSync(join(tmpdir(), 'utils-disabled-'));
    roots.push(missing);
    assertEq(isHookDisabled(missing, HOOK, PLUGIN), false, 'no workspace.json at all');

    const broken = mkdtempSync(join(tmpdir(), 'utils-disabled-'));
    roots.push(broken);
    writeFileSync(join(broken, 'workspace.json'), '{not json');
    assertEq(isHookDisabled(broken, HOOK, PLUGIN), false, 'a workspace.json that does not parse');

    assertEq(isHookDisabled(rootWith({ disabledHooks: HOOK }), HOOK, PLUGIN), false, 'a string where the list should be');
    assertEq(isHookDisabled(rootWith({ disabledHooks: [42] }), HOOK, PLUGIN), false, 'a list holding something that is not a hook name');
    assertEq(isHookDisabled(rootWith({ disabledHooks: { 0: HOOK } }), HOOK, PLUGIN), false, 'an object where the list should be');
    assertEq(isHookDisabled(rootWith({ disabledHooks: null }), HOOK, PLUGIN), false, 'a null in place of the list');
    assertEq(isHookDisabled(rootWith('not an object'), HOOK, PLUGIN), false, 'a workspace block that is not an object');
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// configSummary leaves sessionModel out of the line, whatever the file holds
{
  // What the line says when tracker, forge and repos are all absent.
  const BARE = 'tracker: off | forge: auto (from origin) | repos: none';

  // A scaffolded workspace prints the bare line, whether or not its file
  // carries the key.
  assertEq(
    configSummary({ workspace: { sessionModel: 'task' }, repos: {} }),
    BARE,
    'a scaffolded workspace prints tracker, forge and repos, and no sessionModel',
  );
  assertEq(configSummary({ workspace: {} }), BARE, 'an absent sessionModel changes nothing');
  assertEq(configSummary({}), BARE, 'a config with no workspace object degrades to the same line');
  assertEq(configSummary(null), BARE, 'a null config degrades to the same line');

  // Why the key is left out: nothing routes on it, and an older workspace
  // still holds "session" — printed, that would be read as the lifecycle in
  // use. The line never carries it, whatever the value.
  for (const sessionModel of ['session', 'task', '', '   ', null, 5]) {
    assertEq(
      configSummary({ workspace: { sessionModel } }),
      BARE,
      `sessionModel ${JSON.stringify(sessionModel)} is not in the line`,
    );
  }
  assertEq(
    configSummary({ workspace: { sessionModel: 'session', tracker: { type: 'github-issues' } } }),
    'tracker: github-issues | forge: auto (from origin) | repos: none',
    'a legacy value leaves the rest of the line untouched',
  );
}

// listLegacySessions counts what the sessions directory holds, and nothing else
{
  const roots = [];
  // A root with a workspace.json of the given workspace block (or none).
  const rootWith = (workspace) => {
    const root = mkdtempSync(join(tmpdir(), 'utils-legacy-'));
    roots.push(root);
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ workspace, repos: {} }));
    return root;
  };
  try {
    // The four cases the nudge is specified by.
    const missing = rootWith({});
    const archived = rootWith({});
    mkdirSync(join(archived, 'work-sessions', '.archived', 'old--20260101T000000', 'workspace'), { recursive: true });
    writeFileSync(join(archived, 'work-sessions', '.archived', 'old--20260101T000000', 'workspace', 'session.md'), '---\n---\n');
    writeFileSync(join(archived, 'work-sessions', '.DS_Store'), '');
    const real = rootWith({});
    mkdirSync(join(real, 'work-sessions', 'fix-auth', 'workspace'), { recursive: true });
    const custom = rootWith({ workSessionsDir: 'legacy-sessions' });
    mkdirSync(join(custom, 'work-sessions', 'ignored-because-unconfigured'), { recursive: true });

    assertEq(listLegacySessions(missing), [], 'a missing sessions directory is no legacy session and no error');
    assertEq(listLegacySessions(archived), [], 'an archive and a dotfile alone are no legacy session');
    assertEq(listLegacySessions(real), ['fix-auth'], 'one real entry is one legacy session');
    assertEq(listLegacySessions(custom), [], 'a custom workSessionsDir that does not exist is no legacy session');

    // The custom directory is the one that counts, not the default name.
    mkdirSync(join(custom, 'legacy-sessions', 'beta'), { recursive: true });
    mkdirSync(join(custom, 'legacy-sessions', 'alpha'), { recursive: true });
    mkdirSync(join(custom, 'legacy-sessions', '.archived'), { recursive: true });
    assertEq(listLegacySessions(custom), ['alpha', 'beta'], 'a custom workSessionsDir is honoured, sorted, dot entries aside');

    // Every non-dot entry counts whatever it holds: an orphan shell with no
    // worktree is still something the operator has to drain or remove.
    mkdirSync(join(real, 'work-sessions', 'empty-shell', 'workspace'), { recursive: true });
    writeFileSync(join(real, 'work-sessions', 'stray.txt'), 'not a folder\n');
    assertEq(listLegacySessions(real), ['empty-shell', 'fix-auth', 'stray.txt'], 'shells and stray entries count — the inventory says which is which');

    // Detection never keys on sessionModel, in either direction: the value
    // cannot hide a session that is there, and cannot summon one that is not.
    for (const sessionModel of ['session', 'task', '', undefined]) {
      const typed = rootWith({ sessionModel, workSessionsDir: 'legacy-sessions' });
      const empty = rootWith({ sessionModel, workSessionsDir: 'legacy-sessions' });
      mkdirSync(join(typed, 'legacy-sessions', 'alpha'), { recursive: true });
      mkdirSync(join(empty, 'legacy-sessions'), { recursive: true });
      assertEq(listLegacySessions(typed), ['alpha'], `sessionModel ${JSON.stringify(sessionModel)} does not hide a session that is there`);
      assertEq(listLegacySessions(empty), [], `sessionModel ${JSON.stringify(sessionModel)} does not invent a session`);
    }

    // A workspace.json that does not parse reads as no configuration at all:
    // the default directory is used, and nothing is thrown.
    const broken = mkdtempSync(join(tmpdir(), 'utils-legacy-'));
    roots.push(broken);
    writeFileSync(join(broken, 'workspace.json'), '{ not json\n');
    mkdirSync(join(broken, 'work-sessions', 'alpha'), { recursive: true });
    assertEq(listLegacySessions(broken), ['alpha'], 'an unparseable workspace.json falls back to the default directory');
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// hookOutput: the shape Claude Code reads context in (gh:239). The events
// that take context get it under hookSpecificOutput with their own name;
// nothing to say is {}; context for any other event is refused (gh:241),
// since printing it would put it where nothing reads it.
{
  for (const event of ['SessionStart', 'PreToolUse', 'SubagentStart']) {
    assertEq(JSON.stringify(hookOutput('note', event)),
      JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: 'note' } }),
      `${event} context is nested under hookSpecificOutput, naming the event`);
  }
  assertEq(JSON.stringify(hookOutput('', 'PreToolUse')), '{}', 'nothing to say is an empty object');
  assertEq(JSON.stringify(hookOutput(undefined, 'SessionStart')), '{}', 'and so is no argument');
  for (const event of ['PreCompact', 'PostCompact', undefined]) {
    let threw = null;
    try { hookOutput('note', event); } catch (e) { threw = e.message; }
    assertEq(threw !== null && threw.includes('has no context channel'), true,
      `context for ${event ?? 'no event'} is refused, not printed where nothing reads it`);
  }
  assertEq(JSON.stringify(hookOutput('', 'PostCompact')), '{}', 'though nothing to say is still {} for any event');
}

console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
