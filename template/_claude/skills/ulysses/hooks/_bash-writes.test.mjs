#!/usr/bin/env node
// Tests for _bash-writes.mjs (gh:245). Run: node _bash-writes.test.mjs

import { bashWrites, segments, stripHeredocs } from './_bash-writes.mjs';
import { resolve } from 'node:path';

let passed = 0;
let failed = 0;
function assertEq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) passed++;
  else { failed++; console.error(`  FAIL: ${label}\n    expected: ${e}\n    actual:   ${a}`); }
}

const ROOT = resolve('/ws');
const at = (...p) => resolve(ROOT, ...p);

// Heredoc bodies are data, not commands.
assertEq(stripHeredocs("cat > f <<'EOF'\nrm -rf repos/x\nEOF\necho done"), "cat > f <<'EOF'\necho done", 'a quoted heredoc body is dropped');
assertEq(stripHeredocs('cat <<-END\n\trm x\n\tEND\nls'), 'cat <<-END\nls', 'a <<- body ends at an indented terminator');

// Segments split at unquoted separators only.
assertEq(segments('a && b || c; d | e\nf'), ['a', 'b', 'c', 'd', 'e', 'f'], 'every separator splits');
assertEq(segments(`echo "a && b"; echo 'c;d'`), ['echo "a && b"', "echo 'c;d'"], 'quoted separators do not split');
assertEq(segments('cmd 2>&1 | tee log'), ['cmd 2>&1', 'tee log'], 'a 2>&1 redirect is not a separator');

// What is written.
assertEq(bashWrites('rm -rf a b', ROOT), { paths: [at('a'), at('b')], repos: [] }, 'rm writes every argument');
assertEq(bashWrites('cp src dest', ROOT).paths, [at('dest')], 'cp writes its destination only');
assertEq(bashWrites('mv a b', ROOT).paths, [at('a'), at('b')], 'mv writes both ends');
assertEq(bashWrites('echo x > out.txt 2>/dev/null', ROOT).paths, [at('out.txt')], 'a redirect writes its target, /dev/null does not count');
assertEq(bashWrites('echo x >>log', ROOT).paths, [at('log')], 'an attached append redirect is read');
assertEq(bashWrites('cmd 2>&1', ROOT).paths, [], 'a descriptor duplication writes nothing');
assertEq(bashWrites("sed -i '' 's/a/b/' f.md", ROOT).paths, [at('f.md')], 'sed -i writes its files, not its script');
assertEq(bashWrites("sed -e 's/a/b/' f.md", ROOT).paths, [], 'sed without -i writes nothing');
assertEq(bashWrites('R=repos/app; rm -rf $R/src ${R}/lib', ROOT).paths, [at('repos/app/src'), at('repos/app/lib')], 'assignments expand in later segments');
assertEq(bashWrites('rm -rf $UNKNOWN/x', ROOT).paths, [], 'an unexpanded variable is not guessed');
assertEq(bashWrites('cd sub && touch f', ROOT).paths, [at('sub', 'f')], 'cd moves the directory for what follows');
assertEq(bashWrites('env FOO=1 touch f', ROOT).paths, [at('f')], 'a wrapper runs the rest');
assertEq(bashWrites('node script.mjs --out x; gh issue create; curl -o y z', ROOT), { paths: [], repos: [] }, 'unknown programs are not judged');
assertEq(bashWrites('npm version 1.0.0', ROOT).paths, [at('package.json')], 'npm version writes package.json');
assertEq(bashWrites('rm -rf .claude\\rules\\x.md', ROOT).paths, [at('.claude/rules/x.md')], 'a Windows-spelled path reads as the same path');

// Which repositories git changes.
assertEq(bashWrites('git -C repos/app commit -m x', ROOT).repos, [at('repos/app')], 'git -C names the repo');
assertEq(bashWrites('git commit -am x', ROOT).repos, [ROOT], 'without -C the repo is the current directory');
assertEq(bashWrites('git -C repos/app checkout -b feature/x', ROOT).repos, [at('repos/app')], 'switching branches changes the repo');
assertEq(bashWrites('git checkout -- .claude/x && git clean -f -- .claude/x', ROOT), { paths: [], repos: [] }, 'discarding changes is not work');
assertEq(bashWrites('git pull --ff-only && git fetch && git push origin v1 && git tag v1 && git status', ROOT).repos, [], 'pull, fetch, push, tag and reads change nothing to judge');

// Review of #171.
assertEq(bashWrites('cd "$(mktemp -d)" && git add . && rm -rf x', ROOT), { paths: [], repos: [] }, 'after an unresolved cd nothing relative is judged');
assertEq(bashWrites('cd $NOPE; rm /abs/x', ROOT).paths, [resolve('/abs/x')], 'but an absolute path still is');
assertEq(bashWrites('git -C "$WT" commit -m x', ROOT).repos, [], 'an unresolved -C target is not the launcher');
assertEq(bashWrites('git -C repos/a \\\n commit -m x', ROOT).repos, [at('repos/a')], 'a backslash-newline continuation is joined');
assertEq(bashWrites('if true; then rm a; fi', ROOT).paths, [at('a')], 'control-flow words are not the program');
assertEq(bashWrites('( cd sub && rm y )', ROOT).paths, [at('sub', 'y')], 'a subshell is read');
assertEq(bashWrites('rm repos/a\\ b', ROOT).paths, [at('repos/a b')], 'an escaped space stays in the word');
assertEq(stripHeredocs('tee x <<< hi\nrm y'), 'tee x <<< hi\nrm y', 'a <<< here-string is not a heredoc');
assertEq(stripHeredocs('git commit -m "about <<EOF"\nrm y'), 'git commit -m "about <<EOF"\nrm y', 'a quoted <<EOF is text');
assertEq(stripHeredocs('cat <<\\EOF\nbody\nEOF\nls'), 'cat <<\\EOF\nls', 'a <<\\EOF heredoc is detected');
assertEq(bashWrites('find .claude -name x -delete', ROOT).paths, [at('.claude')], 'find -delete writes under its starts');
assertEq(bashWrites('find . -name "*.tmp" -exec rm {} +', ROOT).paths, [ROOT], 'find -exec rm too');
assertEq(bashWrites('chmod -x f && chmod 755 g', ROOT).paths, [at('f'), at('g')], 'chmod writes its files, mode either way');
assertEq(bashWrites('cp -t dest a b', ROOT).paths, [at('dest')], 'cp -t names the destination');
assertEq(bashWrites('git stash list && git stash push -m x && git stash drop', ROOT).repos, [], 'stash moves work aside, writing nothing to judge');
assertEq(bashWrites('git apply --check p && git apply p', ROOT).repos, [ROOT], 'apply --check reads, apply writes');

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
