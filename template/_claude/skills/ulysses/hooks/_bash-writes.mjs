// What a Bash command writes, for repo-write-detection (gh:245).
//
// The hook used to warn when a command merely mentioned repos/, .claude/ or
// workspace-context/ — in a heredoc body, in a read, in a script path — and
// pass any command whose first word looked read-only, `git status && rm -rf
// repos/x` included. Once hook context reached the model (gh:239), that
// warned on nearly every command from the launcher. This module judges what
// a command does instead: the paths it writes, and the repositories whose
// working tree or branch a git command changes.
//
// It is a reading of the command text, not a shell. It follows what it can
// see: quotes and backslash escapes, `\`-newline continuations, the
// separators `;` `&&` `||` `|` `&` and newlines, control-flow words (`if`,
// `then`, `do`, `{`, `(` …), heredoc bodies (data, not commands),
// `NAME=value` assignments with `$NAME`/`${NAME}` uses, `~`, and `cd`. It
// ignores what it cannot read: a value it cannot resolve (a command
// substitution, an unknown variable) and a program it does not know — a
// node or python script may write anything, and the Edit and Write tools are
// judged by path elsewhere. After a `cd` or `git -C` it cannot resolve, the
// directory is unknown, and nothing relative is judged until a `cd` it can
// resolve. Paths come back absolute in one spelling on every platform:
// forward slashes, `.` and `..` folded, the drive letter upper-cased
// (_paths.mjs).
//
// The hooks module runs it in-process, where there is no Node: the home
// directory and the one existence check it needs are handed in, and nothing
// is imported beyond _paths.mjs.

import { fold, isAbsolutePath, joinPath } from './_paths.mjs';

// Programs whose every non-option argument is written (created, changed or
// removed).
const WRITES_ALL_ARGS = new Set(['rm', 'rmdir', 'unlink', 'touch', 'mkdir', 'truncate', 'tee']);
// Programs that write their last non-option argument (a destination).
const WRITES_LAST_ARG = new Set(['cp', 'ln', 'install', 'rsync']);
// Wrappers that run the rest of the segment as the command.
const WRAPPERS = new Set(['env', 'command', 'time', 'nohup', 'sudo', 'exec']);
// Shell keywords that lead or close a command without being one.
const LEADING_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '(']);
const CLOSING_WORDS = new Set(['fi', 'done', '}', ')', 'esac']);
// git subcommands that change a repository's committed state, index or
// branch. Reads, pull, fetch, push, tag and worktree do not; neither does
// discarding local changes (`checkout -- path`, `checkout path`, `restore`,
// `clean`), which puts a checkout back as it was — the sanctioned clean-up
// steps of the update and release flows. Nor does `stash`, which only moves
// uncommitted work aside: /start-work's carry-over runs it at a source clone.
const GIT_WRITES = new Set(['add', 'commit', 'rm', 'mv', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'switch', 'reset']);
const NPM_WRITES = new Set(['version', 'install', 'i', 'ci', 'uninstall', 'update', 'link']);
const MODE = /^(?:[0-7]{3,4}|[ugoa]*[-+=][rwxXst]+(?:,[ugoa]*[-+=][rwxXst]+)*)$/;

// Where a `<<TAG` heredoc opens on a line: not a `<<<` here-string, and not
// inside quotes (a commit message that mentions <<EOF is text).
function heredocOn(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) { if (ch === quote) quote = null; else if (ch === '\\' && quote === '"') i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '\\') { i++; continue; }
    if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<' && line[i - 1] !== '<') {
      const m = /^<<(-?)\s*\\?(['"]?)([A-Za-z_]\w*)\2/.exec(line.slice(i));
      if (m) return { tag: m[3], dashed: m[1] === '-' };
    }
  }
  return null;
}

/** The command with heredoc bodies removed: their lines are data. */
export function stripHeredocs(command) {
  const out = [];
  let open = null;
  for (const line of String(command).split(/\r?\n/)) {
    if (open !== null) {
      if ((open.dashed ? line.trim() : line) === open.tag) open = null;
      continue;
    }
    out.push(line);
    open = heredocOn(line);
  }
  return out.join('\n');
}

/** The command split into segments at unquoted `;`, `&&`, `||`, `|`, `&` and newlines. */
export function segments(command) {
  const text = stripHeredocs(String(command).replace(/\\\r?\n/g, ' '));
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < text.length) cur += text[++i];
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === '\\' && i + 1 < text.length) { cur += ch + text[++i]; continue; }
    // A `>&` or `&>` belongs to a redirect, not a separator.
    if (ch === '&' && (text[i - 1] === '>' || text[i + 1] === '>')) { cur += ch; continue; }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '&') {
      if ((ch === '|' || ch === '&') && text[i + 1] === ch) i++;
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

// Shell words of one segment, quotes and escapes removed; redirect operators
// stay as their own words (`>`, `>>`, `2>`, `&>` …), with an attached target
// split off (`>file` becomes `>`, `file`). A leading `(` or trailing `)` is
// its own word, so a subshell's commands are read.
function words(segment) {
  const out = [];
  let cur = '';
  let quote = null;
  let started = false;
  const push = () => { if (started) out.push(cur); cur = ''; started = false; };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < segment.length) cur += segment[++i];
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue; }
    if (ch === '\\' && i + 1 < segment.length) { cur += segment[++i]; started = true; continue; }
    if (/\s/.test(ch)) { push(); continue; }
    if ((ch === '(' || ch === ')') && !started) { out.push(ch); continue; }
    if (ch === ')' && segment.slice(i + 1).trim() === '') { push(); out.push(ch); continue; }
    if (ch === '>' || (/[0-9&]/.test(ch) && segment[i + 1] === '>' && !started)) {
      push();
      let op = ch;
      while (segment[i + 1] === '>' || segment[i + 1] === '|' || (op.endsWith('>') && segment[i + 1] === '&')) op += segment[++i];
      out.push(op.includes('>') ? op : `${op}>`);
      continue;
    }
    cur += ch;
    started = true;
  }
  push();
  return out;
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

function expand(word, vars, home) {
  const tilde = home && (word === '~' || word.startsWith('~/')) ? home + word.slice(1) : word;
  return tilde.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => {
    const name = a ?? b;
    return Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== null ? vars[name] : m;
  });
}

const isOption = (w) => w.startsWith('-') && w !== '-';
// A leading ~ is still there only when no home was known.
const unresolved = (p) => p === '' || p.includes('$') || p.includes('`') || p.includes('(') || p === '~' || p.startsWith('~/');

/**
 * What a Bash command writes: { paths, repos }. `paths` are the files and
 * directories it creates, changes or removes; `repos` the directories whose
 * git committed state, index or branch it changes. Both are absolute,
 * resolved from `cwd` (where the command starts) through every `cd`.
 *
 * `env.home` is the home directory for `~`, `$HOME` and a bare `cd`; empty
 * when unknown, and then none of those is judged. `env.exists(path)` tells a
 * `git checkout` of paths (which discards changes) from one of a branch; it
 * may answer with a promise.
 */
export async function bashWrites(command, cwd, env) {
  const home = env.home ? fold(env.home) : '';
  // A backslash before a path character is a Windows separator, not an
  // escape that matters here: read it as `/` so `.claude\rules\x.md` is the
  // path it names on every platform. `<<\EOF` keeps its backslash.
  command = String(command).replace(/(?<!<<)\\(?=[\w.~-])/g, '/');
  cwd = fold(cwd);
  const vars = { PWD: cwd, HOME: home || null };
  const paths = [];
  const repos = [];
  let dir = cwd; // null once a cd goes somewhere this reading cannot follow
  const at = (p) => {
    if (unresolved(p)) return null;
    if (isAbsolutePath(p)) return fold(p);
    return dir === null ? null : joinPath(dir, p);
  };
  const addPath = (p) => { const abs = at(p); if (abs) paths.push(abs); };

  for (const seg of segments(command)) {
    let ws = words(seg).map((w) => expand(w, vars, home));
    // Redirects: the word after an output operator is written, unless it
    // duplicates a descriptor (2>&1) or is /dev/null.
    const rest = [];
    for (let i = 0; i < ws.length; i++) {
      if (/^[0-9&]?>>?[&|]?$/.test(ws[i])) {
        const op = ws[i];
        const target = ws[++i];
        if (target === undefined || target === '/dev/null') continue;
        if (op.endsWith('&') && /^\d+$|^-$/.test(target)) continue;
        addPath(target);
        continue;
      }
      rest.push(ws[i]);
    }
    ws = rest;
    while (ws.length > 0 && LEADING_KEYWORDS.has(ws[0])) ws.shift();
    while (ws.length > 0 && CLOSING_WORDS.has(ws[ws.length - 1])) ws.pop();
    // Leading assignments: a segment of nothing else sets them for what
    // follows; before a command they still name what it touches.
    while (ws.length > 0 && ASSIGNMENT.test(ws[0])) {
      const [, name, value] = ASSIGNMENT.exec(ws[0]);
      vars[name] = unresolved(value) ? null : value;
      ws.shift();
    }
    while (ws.length > 0 && WRAPPERS.has(ws[0])) {
      ws.shift();
      while (ws.length > 0 && (isOption(ws[0]) || ASSIGNMENT.test(ws[0]))) ws.shift();
    }
    if (ws.length === 0) continue;
    const [prog, ...args] = ws;
    const plain = args.filter((a) => !isOption(a));

    if (prog === 'cd' || prog === 'pushd') {
      const target = plain[0] ?? (home || '~');
      dir = target === '-' ? null : at(target);
      vars.PWD = dir;
      continue;
    }
    if (WRITES_ALL_ARGS.has(prog)) { plain.forEach(addPath); continue; }
    if (prog === 'chmod' || prog === 'chown') {
      // The first word is the mode or owner, unless a mode was spelled like
      // an option (`chmod -x f`).
      const modeAsOption = prog === 'chmod' && args.some((a) => isOption(a) && MODE.test(a));
      (modeAsOption ? plain : plain.slice(1)).forEach(addPath);
      continue;
    }
    if (prog === 'mv') { plain.forEach(addPath); continue; }
    if (WRITES_LAST_ARG.has(prog)) {
      const t = args.indexOf('-t');
      if (t !== -1 && args[t + 1] !== undefined) addPath(args[t + 1]);
      else if (prog === 'install' && args.includes('-d')) plain.forEach(addPath);
      else if (plain.length > 1) addPath(plain[plain.length - 1]);
      continue;
    }
    if (prog === 'find') {
      // `find <starts> … -delete` or `-exec rm …` removes under its starts.
      const deletes = args.includes('-delete') || args.some((a, k) => (a === '-exec' || a === '-execdir') && /(^|\/)rm$/.test(args[k + 1] ?? ''));
      if (deletes) {
        const starts = [];
        for (const a of args) { if (isOption(a) || a === '!' || a === '(') break; starts.push(a); }
        (starts.length > 0 ? starts : ['.']).forEach(addPath);
      }
      continue;
    }
    if (prog === 'sed' || prog === 'perl') {
      if (!args.some((a) => /^-[a-z]*i/.test(a) || a.startsWith('--in-place'))) continue;
      // The files are the non-option words, less the script: the word after
      // -e or -f, or — with neither given — the first non-option word.
      const files = [];
      let scriptGiven = false;
      for (let k = 0; k < args.length; k++) {
        if (args[k] === '-e' || args[k] === '-f') { scriptGiven = true; k++; continue; }
        // BSD sed takes the backup suffix as its own word after a bare -i:
        // `sed -i '' …` or `sed -i .bak …`.
        if (args[k] === '-i' && (args[k + 1] === '' || /^\.\w*$/.test(args[k + 1] ?? ''))) { k++; continue; }
        if (!isOption(args[k])) files.push(args[k]);
      }
      (scriptGiven ? files : files.slice(1)).forEach(addPath);
      continue;
    }
    if (prog === 'git') {
      let repo = dir;
      let i = 0;
      while (i < args.length && isOption(args[i])) {
        if (args[i] === '-C' && args[i + 1] !== undefined) {
          const next = args[i + 1];
          repo = unresolved(next) || repo === null && !isAbsolutePath(next) ? null : joinPath(repo ?? '/', next);
          i += 2;
          continue;
        }
        if (args[i] === '-c' || args[i] === '--git-dir' || args[i] === '--work-tree') { i += 2; continue; }
        i += 1;
      }
      if (repo === null) continue;
      const sub = args[i];
      const subArgs = args.slice(i + 1);
      // A checkout naming only paths discards changes; one naming anything
      // else switches the branch.
      const named = subArgs.includes('--') ? [] : subArgs.filter((a) => !isOption(a));
      let switchesBranch = false;
      if (sub === 'checkout') {
        for (const a of named) {
          if (!(await env.exists(joinPath(repo, a)))) { switchesBranch = true; break; }
        }
      }
      const appliesPatch = sub === 'apply' && !subArgs.some((a) => a === '--check' || a === '--stat' || a === '--numstat');
      if (GIT_WRITES.has(sub) || switchesBranch || appliesPatch) repos.push(repo);
      continue;
    }
    if ((prog === 'npm' || prog === 'pnpm' || prog === 'yarn') && NPM_WRITES.has(plain[0])) {
      if (dir !== null) paths.push(joinPath(dir, 'package.json'));
      continue;
    }
    // Anything else — a node or python script, gh, curl, xargs, a build tool
    // — is not judged: what it writes cannot be read off its words.
  }
  return { paths, repos };
}
