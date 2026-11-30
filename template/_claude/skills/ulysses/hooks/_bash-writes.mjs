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
// see — quotes, `;`/`&&`/`||`/`|`/newline separators, heredoc bodies (data,
// not commands), `NAME=value` assignments and `$NAME`/`${NAME}` uses, and
// `cd` — and it ignores what it cannot: an unexpanded variable, a program it
// does not know (a node or python script may write anything; the Edit and
// Write tools are judged by path elsewhere). Paths come back as written,
// resolved against the directory each segment runs in.

import { resolve, isAbsolute } from 'node:path';

// Programs whose every non-option argument is written (created, changed or
// removed).
const WRITES_ALL_ARGS = new Set(['rm', 'rmdir', 'unlink', 'touch', 'mkdir', 'truncate', 'tee', 'chmod', 'chown']);
// Programs that write their last non-option argument (a destination).
const WRITES_LAST_ARG = new Set(['cp', 'ln', 'install', 'rsync']);
// Wrappers that run the rest of the segment as the command.
const WRAPPERS = new Set(['env', 'command', 'time', 'nohup', 'sudo', 'exec', 'xargs']);
// git subcommands that change a repository's working tree, index or branch.
// pull, fetch, push, tag, log, status, diff, show, worktree and the like do
// not; neither does discarding local changes (`checkout -- path`, `restore`,
// `clean`), which puts a checkout back as it was — the sanctioned clean-up
// steps the update and release flows run at the launcher.
const GIT_WRITES = new Set(['add', 'commit', 'rm', 'mv', 'merge', 'rebase', 'cherry-pick', 'revert', 'stash', 'apply', 'am', 'switch', 'reset']);
const NPM_WRITES = new Set(['version', 'install', 'i', 'ci', 'uninstall', 'update', 'link']);

/** The command with heredoc bodies removed: their lines are data. */
export function stripHeredocs(command) {
  const out = [];
  let tag = null;
  let dashed = false;
  for (const line of String(command).split(/\r?\n/)) {
    if (tag !== null) {
      if ((dashed ? line.trim() : line) === tag) tag = null;
      continue;
    }
    out.push(line);
    const m = /<<(-?)\s*(['"]?)([A-Za-z_][\w]*)\2/.exec(line);
    if (m) { tag = m[3]; dashed = m[1] === '-'; }
  }
  return out.join('\n');
}

/** The command split into segments at unquoted `;`, `&&`, `||`, `|`, `&` and newlines. */
export function segments(command) {
  const text = stripHeredocs(command);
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

// Shell words of one segment, quotes removed; redirect operators stay as
// their own words (`>`, `>>`, `2>`, `&>` …), with an attached target split
// off (`>file` becomes `>`, `file`).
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
    if (/\s/.test(ch)) { push(); continue; }
    if (ch === '>' || (/[0-9&]/.test(ch) && segment[i + 1] === '>' && !started)) {
      push();
      let op = ch;
      while (segment[i + 1] === '>' || (op.endsWith('>') && segment[i + 1] === '&')) op += segment[++i];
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

function expand(word, vars) {
  return word.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => {
    const name = a ?? b;
    return Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : m;
  });
}

const isOption = (w) => w.startsWith('-') && w !== '-';
const unresolved = (p) => p.includes('$') || p.includes('`') || p === '';

/**
 * What a Bash command writes: { paths, repos }. `paths` are the files and
 * directories it creates, changes or removes; `repos` the directories whose
 * git working tree, index or branch it changes. Both are absolute, resolved
 * from `cwd` (the directory the command starts in) through every `cd`.
 */
export function bashWrites(command, cwd) {
  // A backslash before a path character is a Windows separator, not an
  // escape that matters here: read it as `/` so `.claude\rules\x.md`
  // is the path it names on every platform.
  command = String(command).replace(/\\(?=[\w.~-])/g, '/');
  const vars = { PWD: cwd };
  const paths = [];
  const repos = [];
  let dir = cwd;
  const at = (p) => (isAbsolute(p) ? resolve(p) : resolve(dir, p));
  const addPath = (p) => { if (!unresolved(p)) paths.push(at(p)); };

  for (const seg of segments(command)) {
    let ws = words(seg).map((w) => expand(w, vars));
    // Redirects: the word after an output operator is written, unless it
    // duplicates a descriptor (2>&1) or is /dev/null.
    const rest = [];
    for (let i = 0; i < ws.length; i++) {
      if (/^[0-9&]?>>?&?$/.test(ws[i])) {
        const target = ws[i + 1];
        i++;
        if (target === undefined || ws[i - 1].endsWith('&') || /^&?\d*$/.test(target) || target === '/dev/null') continue;
        addPath(target);
        continue;
      }
      rest.push(ws[i]);
    }
    ws = rest;
    // Leading assignments: a segment of nothing else sets them for what
    // follows; before a command they still name what it touches.
    while (ws.length > 0 && ASSIGNMENT.test(ws[0])) {
      const [, name, value] = ASSIGNMENT.exec(ws[0]);
      vars[name] = value;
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
      if (plain[0] && !unresolved(plain[0])) { dir = at(plain[0]); vars.PWD = dir; }
      continue;
    }
    if (WRITES_ALL_ARGS.has(prog)) {
      const targets = prog === 'chmod' || prog === 'chown' ? plain.slice(1) : plain;
      targets.forEach(addPath);
      continue;
    }
    if (prog === 'mv') { plain.forEach(addPath); continue; }
    if (WRITES_LAST_ARG.has(prog)) { if (plain.length > 1) addPath(plain[plain.length - 1]); continue; }
    if (prog === 'sed' || prog === 'perl') {
      if (!args.some((a) => /^-[a-z]*i/.test(a))) continue;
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
        if (args[i] === '-C' && args[i + 1] !== undefined) { if (!unresolved(args[i + 1])) repo = resolve(repo, args[i + 1]); i += 2; continue; }
        if (args[i] === '-c' || args[i] === '--git-dir' || args[i] === '--work-tree') { i += 2; continue; }
        i += 1;
      }
      const sub = args[i];
      const subArgs = args.slice(i + 1);
      const switchesBranch = sub === 'checkout' && !subArgs.includes('--') && subArgs.some((a) => !isOption(a));
      if (GIT_WRITES.has(sub) || switchesBranch) repos.push(repo);
      continue;
    }
    if ((prog === 'npm' || prog === 'pnpm' || prog === 'yarn') && NPM_WRITES.has(plain[0])) {
      paths.push(resolve(dir, 'package.json'));
      continue;
    }
    // Anything else — a node or python script, gh, curl, a build tool — is
    // not judged: what it writes cannot be read off its words.
  }
  return { paths, repos };
}
