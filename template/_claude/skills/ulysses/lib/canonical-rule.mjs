// Where the generated canonical sits in a workspace, and how a generated one is
// told from a file of the workspace's own (gh:315).
//
// scripts/build-workspace-context.mjs writes canonical; the update classifier,
// the maintenance audit and the team roster only need to know about it. They
// read it from here and not from the builder, because a workspace may keep an
// older builder it has edited while an update brings the rest: a name that
// builder does not export would stop every one of them at import.

import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Where canonical is written: among the rules, which load without an import.
// Root-relative and posix, the way every path here is reported.
export const CANONICAL_RULE_PATH = '.claude/rules/canonical.md';
// Where the builder wrote canonical before it was a rule. A CLAUDE.md that
// imports it still loads it, so the file moves only once the rule is written.
export const LEGACY_CANONICAL_PATH = 'workspace-context/canonical.md';

// How a generated canonical is told from a file of the workspace's own at the
// same path. Every version of the generator has opened the file with this
// line, under either folder; the frontmatter above it has varied (`type:
// canonical`, once a `generated:` stamp, `budget:` and `status:` under a
// budget), so the frontmatter proves nothing. Only the top of the file is
// read: a rule that quotes the line further down describes the file and is
// not it.
const GENERATED_CANONICAL_HEADER = /^>\s*Auto-generated concatenation of\s+`(?:workspace-context\/)?shared\/locked\/\*\.md`/;
const GENERATED_CANONICAL_SCAN_LINES = 20;

/**
 * Whether the regular file at `absPath` is one the builder wrote: blank, or
 * carrying the generator's header near its top. False for everything else —
 * an absent path, a directory, a symbolic link (lstat, so wherever it
 * points), an unreadable file, or one of the workspace's own.
 */
export function isGeneratedCanonical(absPath) {
  let st;
  try { st = lstatSync(absPath); } catch { return false; }
  if (!st.isFile()) return false;
  let text;
  try { text = readFileSync(absPath, 'utf8'); } catch { return false; }
  // A blank file holds nothing of anyone's, so writing over it loses nothing.
  if (text.trim() === '') return true;
  return text
    .split(/\r?\n/, GENERATED_CANONICAL_SCAN_LINES)
    .some((line) => GENERATED_CANONICAL_HEADER.test(line));
}

// What is said of a file in the way at each path: `reason` goes into the JSON
// as it stands, and follows the path in every sentence that spells it out.
const BLOCKED_CANONICAL = {
  [CANONICAL_RULE_PATH]: {
    reason: 'is the workspace\u0027s own file, not the generated canonical',
    fix: 'rename it',
  },
  [LEGACY_CANONICAL_PATH]: {
    reason: 'is a hand-written file, not the generated canonical',
    fix: 'move it, or delete it if it is no longer wanted',
  },
};

/**
 * Where canonical stands in the workspace at `workspaceRoot`:
 *   blocked  — [{ path, reason }], one for each of the rule's path and the old
 *              one that holds something the builder did not write. Nothing is
 *              ever written over either.
 *   leftover — the old path still holds a generated canonical. A CLAUDE.md
 *              that imports it loads it beside the rule wherever both exist,
 *              so --write deletes it once the rule is written.
 * A path is judged by lstat, so a symbolic link is a file in the way and is
 * never followed.
 */
export function canonicalPlacement(workspaceRoot) {
  const blocked = [];
  let leftover = false;
  for (const rel of [CANONICAL_RULE_PATH, LEGACY_CANONICAL_PATH]) {
    const abs = join(workspaceRoot, ...rel.split('/'));
    let there = false;
    try { lstatSync(abs); there = true; } catch { /* absent: nothing in the way */ }
    if (!there) continue;
    if (isGeneratedCanonical(abs)) {
      if (rel === LEGACY_CANONICAL_PATH) leftover = true;
      continue;
    }
    blocked.push({ path: rel, reason: BLOCKED_CANONICAL[rel].reason });
  }
  return { blocked, leftover };
}

/** What to do about a file `canonicalPlacement` reports as in the way. */
export function blockedCanonicalFix(relPath) {
  return BLOCKED_CANONICAL[relPath].fix;
}
