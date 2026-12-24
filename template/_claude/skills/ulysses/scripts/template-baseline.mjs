#!/usr/bin/env node
// Template baseline: the sha256 of every verbatim-installed file the template
// last shipped, recorded at <root>/.claude/.template-baseline.json. It is the
// third input of /workspace-update's three-way classification (workspace vs
// payload vs baseline), so a file the template changed since the installed
// version reads as an update to apply in batch — not a local edit to negotiate
// file by file (gh:183).
//
// Shape:
//   { "templateVersion": "0.21.0",
//     "activatedRules": "tracked",
//     "files": { ".claude/skills/workspace-update/SKILL.md": "<sha256>", … } }
// Keys are root-relative posix paths covering the verbatim-installed roots
// (.claude/**, .mcp.json, .claudeignore). The file is committed with the
// workspace — every machine that pulls gets the same template files, so it
// gets the same baseline.
//
// `activatedRules` is the mark of a baseline whose entries for optional
// rules — the `.md.skip` files, which a workspace may hold activated as
// `{name}.md` — were kept with the active file in mind. A baseline written
// before the mark has no field, and its .skip entries lie: that writer
// looked for the rule at the .skip path, found nothing in a workspace that
// had activated it, and recorded the payload's hash, so the entry is that of
// the last payload while the active file may hold content from several
// updates back. Such an entry is believed only under the mark
// (activatedRuleBase, below). Under it a rule is believed while the
// workspace holds it under its active name alone, its writer having held the
// active file against the entry. One state nothing on disk can show is the
// known limit of the mark: the marked baselines 1.0.0-rc.10 and rc.11 wrote
// kept the entry of a rule with a .skip still beside it against that .skip,
// so a pair of theirs whose .skip was deleted by hand before the next update
// now sits alone under an entry that may describe the .skip that was, and is
// believed. A pair whose .skip is still there is not taken at its entry's
// word: there it counts only while the active file is exactly what it
// records. A reconstructed baseline is never believed about one either,
// mark or no mark: it is the installed version's template, but a workspace
// that had no baseline never had its activated rules updated by the updates
// before it, so the rule may hold an older version than that. The first
// update that rewrites an unbelieved baseline writes a marked one, so the
// doubt lasts one update — for a pair, as long as the stray stays beside the
// rule.
//
// Written by `--init` scaffolding (lib/init.mjs), by /workspace-init once the
// remaining components are installed, and at the end of every /workspace-update
// (classify-update.mjs --write-baseline). Interactive scaffolding writes it
// from the template tree (lib/scaffold.mjs), and --upgrade builds one from
// the installed version's tarball for a workspace that has none. Each goes
// through buildBaseline, and each carries the mark: a reconstructed .skip
// entry is that version's own template .skip.
//
// The rule every entry follows: record the hash of the payload's content —
// what the template last shipped — never the workspace's on-disk bytes. A
// file the user kept despite a template change therefore keeps the PAYLOAD
// hash: the next update sees workspace ≠ baseline with payload == baseline
// and reports the file as a purely local edit (informational, not re-asked
// per file) until the template touches it again, and a deliberate divergence
// is never silently adopted as the new baseline. One exception: an unapplied
// update — the workspace still holds the OLD baseline content while the
// payload ships something new (the user declined the `updated` batch) — keeps
// the old entry, so the file re-presents as `updated` next time instead of
// being filed away as a local edit. An activated optional rule takes the
// exception too, in a baseline that tracks them (`activatedRules`, below):
// the workspace holds it under its active name, `.md`, while the baseline
// records the payload's `.md.skip`, so it is the active file that is held
// against the .skip entry — never a .skip installed beside it. The
// invariant that matters either way: a file the user never touched
// (workspace == baseline) is never reported as a local edit.
//
// All hashes are CRLF-normalized for text files (see hashBytes): a Windows
// autocrlf checkout stores CRLF where the payload carries LF, and byte-exact
// hashing would read every such file as locally modified. Files containing
// NUL bytes hash byte-exact.
//
// Not covered: *.test.mjs (the tarball never ships them; a workspace's test
// files came from a dev checkout and age independently — classify-update
// reports them as staleTests instead), machine-local files
// (.claude/settings.local.json, .claude/.active-session.json), and anything
// under .claude/worktrees/.

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
// Where a file sat before the plugin. A file that moved into it left its old
// baseline entry under the old path.
import { legacyPath } from './plugin-move.mjs';

export const BASELINE_PATH = '.claude/.template-baseline.json';

// What `activatedRules` holds in a baseline whose .skip entries may be
// believed about a rule the workspace activated — see the shape above.
export const ACTIVATED_RULES_TRACKED = 'tracked';

// Where --upgrade stages a RECONSTRUCTED baseline (built from the installed
// version's npm tarball) inside the payload. It never lands in the launcher:
// with a remote, /workspace-update classifies inside a task worktree that
// cannot see launcher-only files, and an untracked launcher baseline would
// also dirty the launcher against the incoming PR. The payload travels to
// the worktree by absolute path, so the baseline rides along.
export const RECONSTRUCTED_BASELINE_NAME = '.template-baseline.reconstructed.json';

// [source name, installed name] pairs for the verbatim-installed roots. The
// staged payload carries the live names; the template tree stores .claude/ and
// .mcp.json under the inert names _claude/ and _mcp.json, so scaffold passes
// the inert pairs.
export const LIVE_PAIRS = [
  ['.claude', '.claude'],
  ['.mcp.json', '.mcp.json'],
  ['.claudeignore', '.claudeignore'],
];
export const INERT_PAIRS = [
  ['_claude', '.claude'],
  ['_mcp.json', '.mcp.json'],
  ['.claudeignore', '.claudeignore'],
];

// Machine-local or per-workspace files that never belong in the baseline.
const OWNED_PATHS = new Set([
  '.claude/settings.local.json',
  '.claude/.active-session.json',
  BASELINE_PATH,
]);

// Entire nested worktrees live under .claude/worktrees/ — never walked.
const SKIP_DIRS = new Set(['worktrees']);

/**
 * The content hash used by the baseline and by classification: sha256 with
 * CRLF normalized to LF for text files, byte-exact for binary (anything
 * containing a NUL byte — git's own text/binary heuristic). Both the payload
 * and the workspace side hash through this, so a git autocrlf checkout that
 * stores CRLF where the payload ships LF classifies as identical instead of
 * reading every file as locally modified.
 */
export function hashBytes(bytes) {
  let body = bytes;
  if (!bytes.includes(0)) {
    // latin1 round-trips bytes 1:1 — safe on text that isn't valid UTF-8 too.
    body = Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  }
  return createHash('sha256').update(body).digest('hex');
}

/**
 * Whether a file's bytes are text stored with CRLF — a Windows checkout of
 * a file the template ships with LF. A NUL-bearing (binary) file is not
 * text, whatever line endings it happens to hold.
 */
export function isCrlfText(bytes) {
  return !bytes.includes(0) && bytes.includes('\r\n');
}

function* walkFiles(dir, prefix = '') {
  let entries;
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of entries) {
    if (prefix === '.claude' && SKIP_DIRS.has(name)) continue;
    const rel = prefix ? `${prefix}/${name}` : name;
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) yield* walkFiles(full, rel);
    else if (st.isFile()) yield rel;
  }
}

/**
 * Read a baseline JSON file at an explicit path. Returns
 * { templateVersion, activatedRules, files, reconstructed } or null when
 * absent or unparseable — a corrupt baseline is treated exactly like a
 * missing one (gh:186) so classification falls back to the two-way behavior
 * rather than failing the update, and reconstruction is not blocked by a
 * broken file. `activatedRules` is ACTIVATED_RULES_TRACKED in a baseline
 * that carries the mark and null in any other, a baseline written before it
 * or one whose value is not the mark.
 */
export function readBaselineFile(path) {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.files !== 'object' || parsed.files === null) {
      return null;
    }
    return {
      templateVersion: typeof parsed.templateVersion === 'string' ? parsed.templateVersion : null,
      activatedRules: parsed.activatedRules === ACTIVATED_RULES_TRACKED && parsed.reconstructed !== true
        ? ACTIVATED_RULES_TRACKED
        : null,
      files: parsed.files,
      reconstructed: parsed.reconstructed === true,
    };
  } catch {
    return null;
  }
}

/**
 * Read the baseline at <root>/.claude/.template-baseline.json. Returns the
 * parsed baseline or null when absent (workspaces older than the baseline's
 * introduction) or unparseable.
 */
export function readBaseline(root) {
  return readBaselineFile(join(resolve(root), BASELINE_PATH));
}

/**
 * Build a baseline from a template source directory (a staged payload with
 * live names, or the template tree via INERT_PAIRS). `version` overrides the
 * payload manifest's templateVersion — pass it when the source has no
 * .manifest.json (the template tree).
 *
 * Every baseline is built here, so every one is marked as tracking activated
 * rules: from this writer on, the entries it holds for a rule the workspace
 * may have activated are kept with the active file in mind (writeBaseline
 * below), and the mark is true of all it builds.
 */
export function buildBaseline(sourceDir, { pairs = LIVE_PAIRS, version = null } = {}) {
  const absSource = resolve(sourceDir);
  const files = {};
  for (const [sourceName, installedName] of pairs) {
    const src = join(absSource, sourceName);
    if (!existsSync(src)) continue;
    let st;
    try { st = statSync(src); } catch { continue; }
    if (st.isFile()) {
      if (!OWNED_PATHS.has(installedName) && !installedName.endsWith('.test.mjs')) {
        files[installedName] = hashBytes(readFileSync(src));
      }
      continue;
    }
    for (const rel of walkFiles(src, installedName)) {
      if (OWNED_PATHS.has(rel) || rel.endsWith('.test.mjs')) continue;
      files[rel] = hashBytes(readFileSync(join(absSource, sourceName, rel.slice(installedName.length + 1))));
    }
  }
  let templateVersion = version;
  if (templateVersion === null) {
    try {
      const manifest = JSON.parse(readFileSync(join(absSource, '.manifest.json'), 'utf8'));
      if (typeof manifest.templateVersion === 'string') templateVersion = manifest.templateVersion;
    } catch {
      // No manifest (or unreadable) — caller should pass `version`.
    }
  }
  return {
    templateVersion,
    activatedRules: ACTIVATED_RULES_TRACKED,
    files: Object.fromEntries(Object.keys(files).sort().map((k) => [k, files[k]])),
  };
}

// Where a workspace holds an optional rule it activated: the active name of
// a rule the payload ships as .claude/rules/{name}.md.skip — the same test
// classify-update.mjs makes for an activated rule — or null for any other
// file.
function activatedRulePath(rel) {
  if (!rel.startsWith('.claude/rules/') || !rel.endsWith('.md.skip')) return null;
  return rel.slice(0, -'.skip'.length);
}

/**
 * The baseline entry that is the ancestor of an optional rule the workspace
 * activated — the payload's {name}.md.skip, which it holds as {name}.md.
 * Returns { path, hash }: `path` the entry's key, which is also where the
 * rule's staged base sits, and `hash` what it records, undefined when the
 * baseline has no entry there. Or null, when nothing in this baseline can
 * be trusted to be that ancestor's record.
 *
 * `pair` is passed only when the .skip is installed beside the active file.
 * It carries { activeHash }, the active file's hash, and it narrows the
 * first rule below. The baselines 1.0.0-rc.10 and rc.11 wrote carry the mark
 * but kept such a pair's .skip entry against the .skip, never the active
 * file: an update could take the .skip from v1 to v2 and record v2 with the
 * active file still at v1. So the entry counts only while the active file is
 * exactly what it records — the match itself proves the file an untouched
 * template copy. Believed otherwise, it would call a fix the workspace
 * missed a local edit of its own, or pass for the ancestor of a merge that
 * keeps the miss (gh:309).
 *
 * Which entry it is, in order:
 *   - the .skip entry, under the mark (`activatedRules: "tracked"`) — and,
 *     for a pair, only on that match. Such a baseline's writer held the
 *     active file against the entry, so it is what the template last shipped
 *     here — or what the workspace still holds, if it declined;
 *   - failing that, the entry for the active path itself. That is the record
 *     of a version that shipped the rule as a mandatory .md, before demoting
 *     it to an optional .skip, and an in-place entry is trustworthy in any
 *     baseline, marked or not: it was always kept against the file;
 *   - a marked baseline with neither has nothing recorded for the rule, and
 *     says so — the .skip path, with no hash — for the caller to treat as no
 *     entry, as it would a file the baseline does not know;
 *   - nothing else can vouch for the rule: null. An unmarked baseline's
 *     .skip entry is the hash of the last payload, not of the active file,
 *     and a marked one's says nothing of a pair's active file it does not
 *     match. Taken for an ancestor, either would call a fix the workspace
 *     missed an edit of its own to keep — or, while the template leaves the
 *     rule alone, a local edit never to ask about (gh:306).
 */
export function activatedRuleBase(baseline, skip, active, pair = null) {
  const tracked = baseline?.activatedRules === ACTIVATED_RULES_TRACKED;
  const files = baseline?.files ?? {};
  const skipEntry = typeof files[skip] === 'string' ? files[skip] : undefined;
  if (tracked && skipEntry !== undefined && (pair === null || pair.activeHash === skipEntry)) {
    return { path: skip, hash: skipEntry };
  }
  if (typeof files[active] === 'string') return { path: active, hash: files[active] };
  if (tracked && skipEntry === undefined) return { path: skip, hash: undefined };
  return null;
}

/**
 * Write the baseline for the workspace at `root`. Returns the written object.
 *
 * Refuses to write an empty baseline: a missing source directory or one that
 * yields zero verbatim files throws rather than clobbering an existing good
 * baseline with `{files:{}}` (which would make the next update classify every
 * template change as a local edit).
 *
 * Before writing, entries carried over from the previous baseline are kept as
 * they were for unapplied updates: a file whose workspace content still
 * matches the old baseline while the payload ships something new (a declined
 * `updated` batch) keeps the OLD entry, so the next update still offers the
 * change instead of filing the file away as a local edit. The old entry is
 * read under the file's own path, or — for a file that moved into the
 * plugin, when the previous baseline is one from before the move — under the
 * path it had then, and the workspace's content is read at that same path.
 *
 * An optional rule the workspace activated is the exception on both counts:
 * it is installed under its active name while the payload ships the .skip,
 * and the previous baseline knows it by whichever entry activatedRuleBase
 * trusts for it — its .skip entry in a baseline that carries the mark, or
 * the in-place entry a demoted rule left at the active path, which counts
 * in any baseline. It is the active file that is held against that entry, a
 * .skip installed beside it or not; a .skip is compared in place only where
 * no active file is. From a baseline that vouches for none of the rule's
 * entries nothing is carried: its .skip entry was recorded without a look at
 * the active file, so a hash match with it is no evidence of a declined
 * update — and neither is one with a pair's entry the active file does not
 * match. A file installed nowhere is not compared, as any other missing file
 * is not. The previous baseline defaults to
 * <root>/.claude/.template-baseline.json; pass opts.previous to override
 * (the worktree flow reads the payload's reconstructed baseline when the
 * root has none of its own).
 */
export function writeBaseline(root, sourceDir, opts = {}) {
  const absRoot = resolve(root);
  const baseline = buildBaseline(sourceDir, opts);
  if (Object.keys(baseline.files).length === 0) {
    throw new Error(
      `No verbatim template files found under ${resolve(sourceDir)} — refusing to write an empty baseline`,
    );
  }
  const previous = 'previous' in opts ? opts.previous : readBaseline(absRoot);
  if (previous) {
    for (const rel of Object.keys(baseline.files)) {
      // The entry the previous baseline holds for the file, and where the
      // workspace holds the file.
      let oldHash = previous.files[rel] ?? previous.files[legacyPath(rel) ?? rel];
      let heldAt = rel;
      const active = activatedRulePath(rel);
      const activeFile = active === null ? null : join(absRoot, active);
      if (activeFile !== null && existsSync(activeFile)) {
        // From a baseline that vouches for none of the rule's entries — one
        // written before the mark, or whose .skip entry a pair's active file
        // does not match — nothing is carried: a hash match with that entry
        // is no evidence of a declined update.
        const pair = existsSync(join(absRoot, rel))
          ? { activeHash: hashBytes(readFileSync(activeFile)) }
          : null;
        const ruleBase = activatedRuleBase(previous, rel, active, pair);
        if (ruleBase === null) continue;
        oldHash = ruleBase.hash;
        heldAt = active;
      }
      if (typeof oldHash !== 'string' || oldHash === baseline.files[rel]) continue;
      if (existsSync(join(absRoot, heldAt)) && hashBytes(readFileSync(join(absRoot, heldAt))) === oldHash) {
        // Unapplied update: the workspace never took the payload's change.
        baseline.files[rel] = oldHash;
      }
    }
  }
  const dest = join(absRoot, BASELINE_PATH);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, JSON.stringify(baseline, null, 2) + '\n');
  return baseline;
}
