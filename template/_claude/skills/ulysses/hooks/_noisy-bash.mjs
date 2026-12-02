// Pattern detection for the bash-output-advisory check, which the hooks module
// (register.tsx) runs before each Bash call. No imports, so the module's
// sandbox can load it.
//
// It never modifies the command: the advisory is a one-line nudge so the model
// can choose to scope the command before running it. Patterns are
// deliberately narrow — false positives train the model to ignore the hint.
// Add patterns sparingly. The cost of a missed nudge is one bloated tool
// result; the cost of crying wolf is a permanently-ignored advisory.

export function detectNoisyPattern(command) {
  // Already piped to a bounding command — caller knows what they're doing.
  if (/\|\s*(head|tail|grep|rg|wc|less|more)\b/.test(command)) return null;
  // Output already redirected to a file — not consuming context.
  if (/(?:^|\s)(?:>|>>|\|\s*tee)\s+\S/.test(command)) return null;

  // 1. Bare test runners with no scope.
  // Matches `npm test`, `npm run test`, `yarn test`, `pnpm test`, `bun test`, `cargo test`
  // followed by nothing, or only by recognized flags that don't constrain output.
  const testRunner = /^(?:npm(?:\s+run)?|yarn|pnpm|bun)\s+test\b(.*)$/.exec(command)
    || /^cargo\s+test\b(.*)$/.exec(command);
  if (testRunner) {
    const tail = testRunner[1];
    // A scope is any non-flag positional arg (path, filename, or test-name filter).
    // Flags that don't constrain output (--coverage, --watch, --verbose, --bail) don't count.
    const hasScope = tail.split(/\s+/).some(arg => arg && !arg.startsWith('-'));
    if (!hasScope) {
      return 'Bare test-runner invocation will produce all-tests output.';
    }
  }

  // 2. Recursive grep without an include filter.
  // Note: ripgrep (`rg`) is recursive by default and respects .gitignore, so a
  // bare `rg pattern .` is usually fine. We only flag classic `grep -r`.
  if (/^grep\s+(?:-\w*r\w*|-r\b|--recursive\b)/.test(command)
      && !/--include[=\s]|--exclude[=\s]/.test(command)) {
    return 'Recursive grep without --include can return thousands of matches.';
  }

  // 3. find on a home/root anchor without a name/path constraint.
  if (/^find\s+(?:\/|~|\$HOME|\$\{HOME\})(?:\s|$)/.test(command)
      && !/-(?:name|iname|path|ipath|regex)\b/.test(command)) {
    return 'find on a broad anchor without -name/-path enumerates the whole tree.';
  }

  // 4. cat on log-shaped files.
  if (/^cat\s+\S*\.(?:log|jsonl|ndjson)\b/.test(command)) {
    return 'Log-shaped files are often large.';
  }

  return null;
}
