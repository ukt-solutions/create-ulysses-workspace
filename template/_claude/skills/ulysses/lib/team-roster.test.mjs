#!/usr/bin/env node
// Unit tests for team-roster.mjs
// Run: node template/_claude/skills/ulysses/lib/team-roster.test.mjs

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeRoster,
  lookup,
  suggestUser,
  sanitizeName,
  attributionHandle,
  quoteArg,
  identityFindings,
  sessionStartLines,
  folderFindings,
  listTeamFolders,
  readGitEmail,
  readForgeLogin,
  isGitHubLogin,
  readActiveGhLogin,
} from './team-roster.mjs';

let failed = 0;
let passed = 0;

function assert(cond, msg) {
  if (cond) { passed++; } else { failed++; console.error(`  FAIL: ${msg}`); }
}

function assertEq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { passed++; } else {
    failed++;
    console.error(`  FAIL: ${msg}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

const codes = (findings) => findings.map((f) => f.code);

// The shape that motivated gh:133: one person, two folders.
const TEAM = {
  sam: { name: 'Sam Example', forge: 'sam-example', gitEmails: ['sam@example.com', 'SAM@work.example.com'] },
  alex: { name: 'Alex Example', forge: 'alex-example', gitEmails: ['alex@example.com'], aliases: ['alexw'] },
};

// ---------- normalizeRoster ----------

{
  assertEq(normalizeRoster(undefined).present, false, 'absent team → no roster');
  assertEq(normalizeRoster({}).present, false, 'empty team → no roster (an upgrade adding {} must not switch checks on)');
  const bad = normalizeRoster([]);
  assertEq(bad.present, false, 'array team → no roster');
  assertEq(bad.problems[0].severity, 'issue', 'array team → issue');
}

{
  const r = normalizeRoster(TEAM);
  assert(r.present, 'roster present');
  assertEq(r.problems, [], 'clean roster has no problems');
  assertEq(r.members.map((m) => m.key), ['sam', 'alex'], 'members keep key order');
  assertEq(r.members[0].forge, ['sam-example'], 'string forge becomes a list');
  assertEq(r.members[1].aliases, ['alexw'], 'aliases kept');
}

{
  const r = normalizeRoster({ 'bad name': {}, ok: 'nope' });
  assertEq(r.problems.filter((p) => p.severity === 'issue').length, 2, 'bad key and non-object entry are issues');
  assertEq(r.members, [], 'invalid members are dropped');
}

{
  const r = normalizeRoster({ alex: { gitEmail: 'a@example.com', forge: 7, name: '' } });
  const warnings = r.problems.filter((p) => p.severity === 'warning').map((p) => p.message);
  assert(warnings.some((m) => m.includes('unknown field "gitEmail"')), 'typo field warned');
  assert(warnings.some((m) => m.includes('forge must be')), 'non-string forge warned');
  assert(warnings.some((m) => m.includes('name must be')), 'empty name warned');
  assertEq(r.members.length, 1, 'member with ignored fields still listed');
}

{
  const r = normalizeRoster({
    a: { forge: 'Same', gitEmails: ['x@example.com'], aliases: ['b', 'shared'] },
    b: { forge: 'same', gitEmails: ['X@EXAMPLE.COM'], aliases: ['shared'] },
  });
  const issues = r.problems.filter((p) => p.severity === 'issue').map((p) => p.message);
  assert(issues.some((m) => m.includes('alias "b" is also a member')), 'alias colliding with a member key');
  assert(issues.some((m) => m.startsWith('alias "shared"')), 'alias claimed twice');
  assert(issues.some((m) => m.startsWith('forge login')), 'forge login claimed twice, case-insensitively');
  assert(issues.some((m) => m.startsWith('git email')), 'git email claimed twice, case-insensitively');
}

{
  const r = normalizeRoster({ a: { aliases: ['a', 'bad/alias'] } });
  assert(r.problems.some((p) => p.severity === 'warning' && p.message.includes('itself')), 'self-alias warned');
  assert(r.problems.some((p) => p.severity === 'issue' && p.message.includes('bad/alias')), 'invalid alias is an issue');
  assertEq(r.members[0].aliases, [], 'bad aliases dropped');
}

// ---------- lookup / suggest / handle ----------

const roster = normalizeRoster(TEAM);

{
  assertEq(lookup(roster, 'alex')?.via, 'key', 'lookup by key');
  assertEq(lookup(roster, 'alexw')?.member.key, 'alex', 'lookup resolves an alias to its owner');
  assertEq(lookup(roster, 'nobody'), null, 'unknown name');
  assertEq(lookup(normalizeRoster(undefined), 'alex'), null, 'no roster → no lookup');
}

{
  assertEq(suggestUser(roster, { forgeLogin: 'ALEX-EXAMPLE', osUser: 'whoever' }).user, 'alex', 'forge login wins');
  assertEq(suggestUser(roster, { forgeLogin: 'nobody', gitEmail: 'sam@work.example.com' }).source, 'git-email',
    'git email is second');
  const os = suggestUser(roster, { osUser: 'alexw' });
  assertEq([os.user, os.source], ['alex', 'os-alias'], 'an OS username that is an alias suggests its owner');
  assertEq(suggestUser(roster, { osUser: 'jane.doe' }).user, 'jane-doe', 'OS username is sanitized');
  assertEq(suggestUser(normalizeRoster(undefined), { osUser: 'zed' }), { user: 'zed', source: 'os', member: null },
    'no roster → OS username');
  assertEq(suggestUser(roster, {}).user, null, 'nothing known → no suggestion');
  assertEq(sanitizeName('...'), null, 'unsanitizable name');
}

{
  assertEq(attributionHandle(roster, { user: 'alex', forgeLogin: 'live' }), 'alex-example', 'handle from the roster');
  assertEq(attributionHandle(roster, { user: 'alexw' }), 'alex-example', 'handle through an alias');
  assertEq(attributionHandle(normalizeRoster({ zed: {} }), { user: 'zed', forgeLogin: 'zed-live' }), 'zed-live',
    'no roster login → live login');
  assertEq(attributionHandle(normalizeRoster(undefined), { user: 'zed' }), 'zed', 'nothing else → workspace.user');
}

// ---------- quoteArg ----------

// A finding's commands are pasted into a shell, so a value must arrive as
// the one argument it is whatever it holds. A plain value stays bare, which
// every shell — cmd.exe included — reads as itself. Anything else is
// single-quoted, literal in POSIX shells and in PowerShell alike; ' itself is
// the one character they escape differently, hence the close-quote-reopen form.
{
  assertEq(quoteArg('sam@example.com'), 'sam@example.com', 'a plain email is left bare, so cmd.exe reads it too');
  assertEq(quoteArg('sam-example_2'), 'sam-example_2', 'a plain login is left bare');
  assertEq(quoteArg(''), `''`, 'an empty value is still one argument');
  assertEq(quoteArg('=foo'), `'=foo'`, 'a leading = is quoted (zsh expands =word)');
  assertEq(quoteArg('@foo'), `'@foo'`, 'a leading @ is quoted (PowerShell splatting)');
  assertEq(quoteArg('-x'), `'-x'`, 'a leading - is quoted');
  assertEq(quoteArg('a,b@example.com'), `'a,b@example.com'`, 'a comma is quoted (PowerShell array)');
  assertEq(quoteArg('a%USER%@example.com'), `'a%USER%@example.com'`, 'a % is quoted');
  assertEq(quoteArg('sam+ci@example.com'), 'sam+ci@example.com', 'a plus-addressed email stays bare');
  assertEq(quoteArg('Sam Example <sam@example.com>; rm -rf x'), `'Sam Example <sam@example.com>; rm -rf x'`,
    'spaces and metacharacters stay inside the quotes, unexpanded');
  assertEq(quoteArg("it's"), `'it'"'"'s'`, "an embedded ' reads the same to sh and to PowerShell");
  assertEq(quoteArg("a'$HOME"), `'a'"'"'$HOME'`, 'only the quote is closed and reopened; the rest stays single-quoted');
}

// ---------- identityFindings ----------

{
  assertEq(identityFindings(normalizeRoster(undefined), { user: 'alexw' }), [], 'no roster → no findings');
  assertEq(identityFindings(roster, {}), [], 'no workspace.user → no findings (setup hint covers it)');
  assertEq(identityFindings(roster, { user: 'alex', forgeLogin: 'alex-example', gitEmail: 'alex@example.com' }), [],
    'consistent identity → no findings');
  assertEq(identityFindings(roster, { user: 'sam', gitEmail: 'SAM@EXAMPLE.COM' }), [],
    'a case variant of a recorded email is that email');
}

{
  const f = identityFindings(roster, { user: 'alexw', gitEmail: 'alex@example.com' });
  assertEq(codes(f), ['user-alias'], 'alias user warned; matching email is not a mismatch through the alias');
  assert(f[0].message.endsWith("--set-user alex --root ."), 'alias warning names the fix');
}

{
  const f = identityFindings(roster, { user: 'zed' });
  assertEq(codes(f), ['user-unknown'], 'unknown user warned');
  assertEq(f[0].message.split('\n'), [
    'workspace.user "zed" is not in the team roster (workspace.team).',
    "    If you already have an entry, switch to it: node .claude/skills/ulysses/scripts/team-roster.mjs --set-user <name> --root .",
    "    If you are new, add yourself in your next change: node .claude/skills/ulysses/scripts/team-roster.mjs --add zed --detect --root .",
  ], 'unknown-user warning names both fixes, each on its own line');
  assert(identityFindings(roster, { user: 'zed q' })[0].message.includes("--add 'zed q' --detect"),
    'an unknown user with a space in it is quoted');
}

{
  const f = identityFindings(roster, { user: 'sam', forgeLogin: 'alex-example', gitEmail: 'alex@example.com' });
  assertEq(codes(f), ['forge-mismatch', 'email-mismatch'], 'someone else’s login and email both flagged');
  assert(f.every((x) => x.severity === 'warning'), 'mismatches are warnings');
}

// An email another member owns is a mismatch, full stop: it is theirs to
// explain, not an address to offer a fix for.
{
  assertEq(codes(identityFindings(roster, { user: 'sam', gitEmail: 'alex@example.com' })), ['email-mismatch'],
    'another member’s email is a mismatch, not an unknown email');
}

// With no roster entry to check against, there is nothing for an email or a
// login to be outside of: only the unknown user is reported.
{
  assertEq(codes(identityFindings(roster, { user: 'zed', forgeLogin: 'new-login', gitEmail: 'laptop@example.com' })),
    ['user-unknown'], 'an unknown user gets no email or login finding');
}

// An email nobody claims, from a member who has recorded emails: most likely
// a wrong git config, so it is a warning that offers the fix first. The two
// fixes are alternatives, so each is on its own line: copying a line copies
// one command.
{
  const f = identityFindings(roster, { user: 'sam', forgeLogin: 'new-login', gitEmail: 'laptop@example.com' });
  assertEq(codes(f), ['forge-unrecorded', 'email-unknown'], 'unclaimed login suggested; unknown email warned');
  assertEq(f.map((x) => x.severity), ['info', 'warning'], 'an unknown email from a member with emails is a warning');
  assert(f[0].message.endsWith("--add sam --forge new-login --root ."), 'the login is recorded by a quoted command');
  const [head, ...fixes] = f[1].message.split('\n');
  assert(head.includes('(sam@example.com, SAM@work.example.com)'), 'the warning lists the recorded emails');
  assertEq(fixes, [
    "    If that's a mistake: git config user.email sam@example.com",
    "    If it's a new address of yours: node .claude/skills/ulysses/scripts/team-roster.mjs --add sam --email laptop@example.com --root .",
  ], 'each fix sits on its own indented line, the config fix first');
}

// The same email from a member with no recorded emails: the roster just
// hasn't been told yet, so recording it is an info suggestion.
{
  const bare = normalizeRoster({ sam: { forge: 'sam-example' } });
  const f = identityFindings(bare, { user: 'sam', gitEmail: 'laptop@example.com' });
  assertEq(codes(f), ['email-unrecorded'], 'no recorded emails → suggest recording');
  assertEq(f[0].severity, 'info', 'recording suggestion is info');
  assert(f[0].message.endsWith("--add sam --email laptop@example.com --root ."), 'suggestion names the command');
}

// An email that is only whitespace is no email: the entry has none to fix
// git with, so this is the unrecorded case too.
{
  const blank = normalizeRoster({ sam: { gitEmails: ['  '] } });
  assertEq(blank.members[0].gitEmails, [], 'a whitespace-only email is not recorded');
  const f = identityFindings(blank, { user: 'sam', gitEmail: 'laptop@example.com' });
  assertEq(f.map((x) => [x.code, x.severity]), [['email-unrecorded', 'info']],
    'a roster whose only email is whitespace falls back to the unrecorded suggestion');
  assert(!f[0].message.includes('git config user.email'), 'and offers no config fix from an empty list');
}

// Whatever a value holds, it reaches its command quoted. An email can carry a
// name typed into the wrong setting; bare, it would split into arguments or
// be read as a redirection.
{
  const f = identityFindings(roster, { user: 'sam', gitEmail: 'Sam Example <sam@example.com>' });
  assert(f[0].message.endsWith("--email 'Sam Example <sam@example.com>' --root ."),
    'an email with spaces is quoted in the command that records it');
  const quoted = identityFindings(roster, { user: 'sam', gitEmail: "it's@example.com" })[0].message;
  assert(quoted.includes(`--email 'it'"'"'s@example.com'`), 'an email holding a quote survives the same way');
  const spaced = normalizeRoster({ sam: { gitEmails: ['sam example@example.com'] }, alex: { gitEmails: ['alex@example.com'] } });
  const fix = identityFindings(spaced, { user: 'sam', gitEmail: 'laptop@example.com' })[0].message.split('\n')[1];
  assertEq(fix, "    If that's a mistake: git config user.email 'sam example@example.com'",
    'a recorded email with a space is quoted in the config fix');
  const login = identityFindings(normalizeRoster({ sam: {}, alex: {} }), { user: 'sam', forgeLogin: 'sam example' });
  assertEq(codes(login), ['forge-unrecorded'], 'a login with a space is merely unrecorded');
  assert(login[0].message.endsWith("--add sam --forge 'sam example' --root ."),
    'and is quoted in the command that records it');
}

// ---------- sessionStartLines ----------

{
  const lines = sessionStartLines(roster, { user: 'alexw', gitEmail: 'sam@example.com' });
  assertEq(lines.length, 2, 'alias and email mismatch both printed');
  assert(lines.every((l) => l.startsWith('Team identity: ')), 'lines are labelled');
  assert(lines[0].endsWith("--set-user alex --root ."), 'a closing command is left copyable (no trailing period)');
  assertEq(sessionStartLines(normalizeRoster({ sam: {} }), { user: 'sam', gitEmail: 'laptop@example.com' }), [],
    'infos are not printed at session start');
  const unknown = sessionStartLines(roster, { user: 'sam', gitEmail: 'laptop@example.com' });
  assertEq(unknown.length, 1, 'an email outside the member’s recorded ones is printed at session start, as one finding');
  assertEq(unknown[0].split('\n').slice(1), [
    "    If that's a mistake: git config user.email sam@example.com",
    "    If it's a new address of yours: node .claude/skills/ulysses/scripts/team-roster.mjs --add sam --email laptop@example.com --root .",
  ], 'its fixes follow on their own lines, the config fix first');
  assertEq(sessionStartLines(normalizeRoster(undefined), { user: 'alexw' }), [], 'no roster → silent');
}

// ---------- folderFindings ----------

{
  assertEq(folderFindings(normalizeRoster(undefined), ['x']), [], 'no roster → no folder findings');
  const f = folderFindings(roster, ['alex', 'alexw', 'sam', 'stray']);
  assertEq(f.map((x) => [x.folder, x.code]), [['alexw', 'alias-folder'], ['stray', 'orphan-folder']],
    'alias and orphan folders found; member folders pass');
  assert(f[0].message.endsWith("--merge-alias alexw --root ."), 'alias-folder finding names the merge');
}

// Names that differ only in case are one folder on macOS and Windows.
{
  const issues = (team) => normalizeRoster(team).problems.filter((p) => p.severity === 'issue').map((p) => p.message);
  assert(issues({ alex: { aliases: ['Alex'] } }).some((m) => m.includes('only in case')), 'case-only self-alias is an issue');
  assert(issues({ alex: {}, Alex: {} }).some((m) => m.startsWith('member name "alex"')), 'two keys differing in case');
  assert(issues({ alex: { aliases: ['SAM'] }, sam: {} }).some((m) => m.includes('is also a member')),
    'an alias equal to another member ignoring case');
  assert(issues({ a: { aliases: ['X'] }, b: { aliases: ['x'] } }).some((m) => m.startsWith('alias "x"')),
    'one alias claimed twice ignoring case');
  assertEq(issues(TEAM), [], 'the fixture roster stays clean');
}

// ---------- readers ----------

{
  const root = mkdtempSync(join(tmpdir(), 'team-roster-'));
  const tm = join(root, 'workspace-context', 'team-member');
  mkdirSync(join(tm, 'alice', 'sub'), { recursive: true });
  writeFileSync(join(tm, 'alice', 'sub', 'note.md'), 'x');
  mkdirSync(join(tm, 'empty', 'deeper'), { recursive: true });
  writeFileSync(join(tm, 'README.md'), 'not a folder');
  assertEq(listTeamFolders(root), ['alice'], 'folders with files only; files and empty dirs skipped');
  assertEq(listTeamFolders(join(root, 'nope')), [], 'missing team-member dir');
  if (process.platform !== 'win32') {
    // A link loop must not hang the walk; a symlinked folder is not a folder.
    mkdirSync(join(tm, 'looped'));
    symlinkSync(join(tm, 'looped'), join(tm, 'looped', 'self'));
    symlinkSync(join(tm, 'alice'), join(tm, 'linked'));
    assertEq(listTeamFolders(root), ['alice', 'looped'], 'symlinks are content, never descended into');
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

{
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push([cmd, ...args, opts?.env?.GITLAB_HOST || '']);
    if (cmd === 'git') return { status: 0, stdout: 'me@example.com\n' };
    if (cmd === 'gh') return { status: 0, stdout: 'me-gh\n' };
    if (cmd === 'glab') return { status: 0, stdout: JSON.stringify({ username: 'me-gl' }) };
    return { status: 1 };
  };
  assertEq(readGitEmail('/r', { spawnFn: spawn }), 'me@example.com', 'git email read');
  assertEq(readForgeLogin({}, { spawnFn: spawn }), 'me-gh', 'GitHub by default');
  assertEq(readForgeLogin({ forge: { type: 'gitlab', host: 'gl.example' } }, { spawnFn: spawn }), 'me-gl', 'GitLab login');
  assert(calls.some((c) => c[0] === 'glab' && c.includes('gl.example') && c[c.length - 1] === 'gl.example'),
    'GitLab host passed as --hostname and GITLAB_HOST');
  assertEq(readForgeLogin({ forge: false }, { spawnFn: spawn }), null, 'forge disabled → null');
  const failing = () => ({ status: 1, stdout: '' });
  assertEq(readForgeLogin({}, { spawnFn: failing }), null, 'signed-out CLI → null');
  assertEq(readGitEmail('/r', { spawnFn: failing }), null, 'no git email → null');
  const throwing = () => { throw new Error('ENOENT'); };
  assertEq(readForgeLogin({}, { spawnFn: throwing }), null, 'missing CLI → null');
}

// ---------- the gh account a workspace runs as (gh:278) ----------

// A GitHub login is what `account` takes and what gh's answer has to look
// like. It begins with a letter or a digit and goes on with letters, digits,
// underscores and single hyphens, and it does not end in a hyphen: the shape
// GitHub requires of a username, and of the login of a managed user, which
// is the handle, an underscore and the enterprise's shortcode (alice_acme).
// So an underscore may follow the first character, and 100 characters fit.
// Neither an empty string nor a value of another type is a login; a caller
// reads null and undefined as "no account".
{
  for (const login of [
    'octocat', 'octo-cat', 'a', 'A1-b2', 'a'.repeat(100),
    'alice_acme', 'a_b-c_d', 'alice_acme-2', 'alice__acme', 'alice_acme_',
  ]) {
    assert(isGitHubLogin(login), `${login} is a GitHub login`);
  }
  for (const notLogin of [
    '', '   ', '-x', 'x-', 'alice_acme-', 'a--b', 'a_--b', '_alice', 'octo cat', '/octo', 'a'.repeat(101), ' token\n',
    42, null, undefined, false, true, ['octocat'], { login: 'octocat' },
  ]) {
    assert(!isGitHubLogin(notLogin), `${JSON.stringify(notLogin)} is not a GitHub login`);
  }
  // No login is shaped like one of GitHub's tokens — the classic 40 hex
  // characters, or the ghp_, gho_, ghu_, ghs_, ghr_ and github_pat_ prefixes
  // — so one pasted as an account, or printed where a login was asked for,
  // is refused like any other value that is not a login.
  for (const token of [
    '0123456789abcdef0123456789abcdef01234567',
    'ghp_'.padEnd(40, 'aB9'),
    'ghs_'.padEnd(40, 'aB9'),
    'github_pat_'.padEnd(93, 'aB9_'),
  ]) {
    assert(!isGitHubLogin(token), `a token is not a login: ${token.slice(0, 11)}…`);
  }
}

// readActiveGhLogin asks gh's config file — no network — for github.com's
// active user, and answers null for anything that is not a login.
{
  const calls = [];
  const answering = (status, stdout) => (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { status, stdout, stderr: '' };
  };
  assertEq(readActiveGhLogin({ spawnFn: answering(0, 'octo-work\n') }), 'octo-work', "gh's answer, trimmed, is the active login");
  assertEq(readActiveGhLogin({ spawnFn: answering(0, 'octo-work\r\n') }), 'octo-work', 'a Windows line ending is trimmed the same');
  assertEq(calls.map((c) => [c.cmd, ...c.args]), [
    ['gh', 'config', 'get', '-h', 'github.com', 'user'],
    ['gh', 'config', 'get', '-h', 'github.com', 'user'],
  ], 'asked as an argv array: gh config get -h github.com user');
  const opts = calls[0].opts;
  assert(opts.timeout === 3000 && opts.windowsHide === true && opts.shell === false,
    'bounded to three seconds, hidden on Windows, no shell');
  readActiveGhLogin({ spawnFn: answering(0, 'octo-work\n'), timeoutMs: 250 });
  assert(calls.at(-1).opts.timeout === 250, 'and the timeout is a parameter');
  assertEq(readActiveGhLogin({ spawnFn: answering(0, '') }), null, 'signed out — an empty answer — is null');
  assertEq(readActiveGhLogin({ spawnFn: answering(0, '  \n') }), null, 'whitespace alone is null');
  assertEq(readActiveGhLogin({ spawnFn: answering(1, 'octo-work\n') }), null, 'a non-zero exit is null, whatever it printed');
  assertEq(readActiveGhLogin({ spawnFn: () => ({ error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null, stdout: '' }) }),
    null, 'a timeout is null');
  assertEq(readActiveGhLogin({ spawnFn: () => ({ error: new Error('spawnSync gh ENOENT'), status: null, stdout: '' }) }),
    null, 'a gh that cannot start is null');
  assertEq(readActiveGhLogin({ spawnFn: () => { throw new Error('ENOENT'); } }), null, 'a spawn that throws is null');
  // gh is asked for a login and prints one. Anything else it might print —
  // a token, which never has a login's shape; more than a login's 100
  // characters; a second line; a sentence — is not echoed into a session's
  // context.
  for (const out of [
    '0123456789abcdef0123456789abcdef01234567\n',
    'ghp_'.padEnd(40, 'aB9') + '\n',
    'x'.repeat(101) + '\n',
    'alice_acme\nother\n',
    'not logged in to any GitHub account: please run `gh auth login`\n',
  ]) {
    assertEq(readActiveGhLogin({ spawnFn: answering(0, out) }), null, `an answer that is not one login is never echoed: ${JSON.stringify(out.slice(0, 24))}`);
  }
  assertEq(readActiveGhLogin({ spawnFn: answering(0, 'alice_acme\n') }), 'alice_acme', 'and the login of a managed user is one');
}

console.log('');
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
