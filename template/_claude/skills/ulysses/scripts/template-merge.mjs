#!/usr/bin/env node
// Three-way merge for the `differs` files of an upgrade payload (gh:193).
//
// classify-update.mjs files a payload file as `differs` when the workspace
// copy and the template's new copy both left the baseline — a local edit
// meeting a template change. Picking one side whole loses the other, so this
// script merges instead, using the template files of the version being
// upgraded FROM as the common ancestor. `--upgrade` stages those at
// .workspace-update/.template-base/ under live names (lib/upgrade.mjs owns
// the staging) whenever it could fetch the installed version's npm tarball;
// offline or unpublished, the base is absent and every file reports noBase.
//
// Usage:
//   node template-merge.mjs --root <dir> --payload <dir> [--baseline <file>]
//                           [--out <dir>] [--files a,b]
//
// --root     the workspace root (the update worktree in the remote flow);
//            defaults to the current working directory, never derived from
//            this script's location
// --payload  the staged payload; defaults to <root>/.workspace-update
// --baseline the baseline base content is validated against; resolves
//            exactly like classify-update's (the root's baseline first,
//            then the payload's reconstructed one) when omitted
// --out      where merged text lands, mirroring each path; defaults to
//            <payload>/.merged — NEVER the workspace file itself
// --files    a comma-separated subset of the differs list to process
//
// A file that moved into the plugin and differs on both sides (a `moved`
// entry of kind differs) is merged the same way, with its sides where the
// move puts them: the workspace's copy and the base's copy at the old path,
// the template's at the new one. It is reported under the new path.
//
// So is an optional rule the workspace activated, then edited, that the
// template changed too (an `activated` entry of kind differs, gh:306). Its
// sides sit at two names: the workspace's copy at the active path, and the
// base's and the template's at the .skip path the payload ships the rule
// under. It is reported under the active path — the one `--files` names it
// by — and nothing is written under the .skip one.
//
// An activated rule's base is held to one condition more than the hash check
// below. The workspace's baseline must carry the mark of one that tracks
// activated rules, `activatedRules: "tracked"`. A baseline written before the
// mark recorded the rule's .skip without a look at the active file: its entry
// is the hash of the last payload, so the staged base hashes to it and passes
// the check while being no ancestor — the active file may hold content from
// several updates back. Nor does the mark vouch for a rule with a .skip still
// installed beside it (gh:309) unless the active file is exactly what the
// entry records: the marked baselines 1.0.0-rc.10 and rc.11 wrote kept such
// an entry against the .skip, not the active file. Either way the rule
// reports noBase and is never merged. Which entry can be believed is
// activatedRuleBase's to say (template-baseline.mjs), given the pair when
// the rule has one. One other can: the in-place entry of a rule the
// template has demoted from mandatory to optional, left at the active path by
// the version that shipped the rule as a .md. Its base is read at the active
// path too, and checked against that entry.
//
// For each differs file, the base at <payload>/.template-base/<path> must
// exist and, when the baseline records the path, hash (template-baseline's
// hashBytes) to the baseline's entry — otherwise the file reports noBase: a
// base the baseline disproves is not this workspace's ancestor, and merging
// against it would fabricate conflicts or silently drop local edits. For a
// moved file the path here is the old one; for an activated rule, the .skip
// one. With a base, `git merge-file` merges local vs base vs template; its
// exit status is the conflict count
// (0 = clean merge, >0 = conflicts, anything else = error). The merged bytes pass through untouched — a file that isn't
// valid UTF-8 survives a clean merge byte-exact — and a CRLF local copy is
// folded to LF for the merge and restored to CRLF after, so a Windows
// checkout neither conflicts wholesale nor loses its line-ending style.
//
// Prints JSON:
//   { "merged":       [{ path, conflicts: 0, out }],
//     "conflicted":   [{ path, conflicts: N, out }],
//     "noBase":       [path],
//     "errors":       [{ path, message }],
//     "out":          "<resolved output dir>",
//     "templateBase": "<resolved base dir, or null when none was staged>" }
//
// A differs file registered in .claude/template-modifications.json carries
// its recorded reason (gh:194): merged/conflicted entries gain a `reason`
// field, and a noBase path becomes { path, reason } — unregistered entries
// keep the plain shapes above, so the skill can show WHY a file differs at
// each per-file decision.
//
// Merged text — conflict markers `<<<<<<< local` / `>>>>>>> template`
// included — lands ONLY in the output dir. Applying an approved result is
// /workspace-update's job: copying the file into the workspace one
// operator-approved file at a time, never silently.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { classifyUpdate, resolveBaseline } from './classify-update.mjs';
import { hashBytes, isCrlfText, activatedRuleBase } from './template-baseline.mjs';
import { wantsHelp, printUsage } from '../lib/usage.mjs';

export const TEMPLATE_BASE_DIR = '.template-base';
export const MERGED_DIR = '.merged';

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch { return false; }
}

function parseArgs(argv) {
  const args = { root: process.cwd(), payload: null, baseline: null, out: null, files: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') args.root = argv[++i];
    else if (a === '--payload') args.payload = argv[++i];
    else if (a === '--baseline') args.baseline = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--files') args.files = argv[++i];
    else throw new Error(`Unknown arg: ${a}`);
  }
  return args;
}

// git merge-file's exit status is the conflict count, truncated to 127; a
// status outside 0–127 (or a spawn failure, or binary input git refuses to
// merge) is an error, not a merge.
const MAX_CONFLICT_STATUS = 127;
const MERGE_BUFFER = 16 * 1024 * 1024;

function gitMergeFile(local, base, template) {
  // -p prints the merged text to stdout instead of overwriting <local> —
  // the workspace file is never touched. The -L labels name the three sides
  // in the order the files follow, so conflict hunks read
  // `<<<<<<< local` … `>>>>>>> template`. Buffers end to end (no encoding):
  // decoding to a string would turn every non-UTF-8 byte into U+FFFD and
  // corrupt a "clean" merge's output.
  const r = spawnSync('git', [
    'merge-file', '-p',
    '-L', 'local', '-L', 'base', '-L', 'template',
    local, base, template,
  ], { maxBuffer: MERGE_BUFFER });
  if (r.error || r.status === null || r.status < 0 || r.status > MAX_CONFLICT_STATUS) {
    const detail = (r.stderr && r.stderr.toString('utf8').trim())
      || (r.error && r.error.message)
      || `git merge-file exited with status ${r.status}`;
    return { error: detail };
  }
  return { conflicts: r.status, bytes: r.stdout ?? Buffer.alloc(0) };
}

// ---------- line endings ----------
//
// isCrlfText (template-baseline.mjs) decides which files take this path: text
// that holds CRLF and no NUL byte. The baseline's hashes fold CRLF to LF, but
// git merge-file compares bytes:
// a CRLF working copy against LF base and template inputs conflicts on
// every line of the file. When the local copy is CRLF text, fold all three
// inputs to LF in temp files for the merge, then restore the local style on
// the result. Binary (NUL-bearing) and LF-local files take the byte-exact
// path with no temp files.

// latin1 round-trips bytes 1:1 — the same trick hashBytes uses — so the
// fold never mangles bytes that aren't valid UTF-8.
function foldCrLf(bytes) {
  if (bytes.includes(0)) return bytes;
  return Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}

function writeTempInput(tmpDir, name, bytes) {
  const p = join(tmpDir, name);
  writeFileSync(p, bytes);
  return p;
}

/**
 * Merge one file trio, returning { conflicts, bytes } or { error }. When
 * the local copy is CRLF text the merge runs on LF-folded copies under a
 * temp dir (removed afterwards) and the result comes back in the local
 * CRLF style — every `\n` in the folded output stood for a line the local
 * file ends with CRLF. The payload's base and template files, and the
 * workspace file, are only ever read here.
 */
function mergeTrio(local, base, template) {
  const localBytes = readFileSync(local);
  if (!isCrlfText(localBytes)) return gitMergeFile(local, base, template);
  const tmpDir = mkdtempSync(join(tmpdir(), 'template-merge-'));
  try {
    const merged = gitMergeFile(
      writeTempInput(tmpDir, 'local', foldCrLf(localBytes)),
      writeTempInput(tmpDir, 'base', foldCrLf(readFileSync(base))),
      writeTempInput(tmpDir, 'template', foldCrLf(readFileSync(template))),
    );
    if (merged.error) return merged;
    const crlf = Buffer.from(merged.bytes.toString('latin1').replace(/\n/g, '\r\n'), 'latin1');
    return { conflicts: merged.conflicts, bytes: crlf };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Merge the payload's `differs` files three-way. Classification comes from
 * classifyUpdate (imported, not re-derived) so the merge set is exactly what
 * Step 2 of /workspace-update showed the operator. Merged text — clean or
 * conflicted — is written under `out` (default <payload>/.merged/) mirroring
 * each path the merge is reported under; the workspace files themselves are
 * never written here.
 */
export function mergeTemplateFiles({ root, payload = null, baseline = null, out = null, files = null }) {
  const absRoot = resolve(root);
  const absPayload = resolve(payload ?? join(absRoot, '.workspace-update'));
  if (!existsSync(absPayload)) {
    throw new Error(`No payload found at ${absPayload} — run npx @ulysses-ai/create-workspace@latest --upgrade first`);
  }

  const classification = classifyUpdate({ root: absRoot, payload: absPayload, baseline });
  const { baseline: resolvedBaseline } = resolveBaseline({ root: absRoot, payload: absPayload, baseline });
  // The baseline's entry for a path: what a base staged there is checked against.
  const recordedHash = (path) => (resolvedBaseline ? resolvedBaseline.files[path] : undefined);
  // differs entries are plain paths, or { file, reason } for paths with a
  // registered modification (gh:194). Normalize to one shape and keep the
  // reasons so they ride along on the merge output.
  const reasonByFile = new Map();
  const keepReason = (file, reason) => {
    if (typeof reason === 'string') reasonByFile.set(file, reason);
  };
  // Where the three sides of each mergeable file sit, keyed by the path the
  // merge is reported under, with the baseline entry each base is checked
  // against. A file in place has all three at its own path. Two kinds of
  // file are classified against a path other than the one the payload ships
  // it at, and merge with their sides where they are: a file that moved into
  // the plugin and differs on both sides — the workspace's copy and the
  // base's at the old path, the template's at the new one — and an optional
  // rule the workspace activated, edited, that the template changed too —
  // the workspace's copy at the active path, and the base's and the
  // template's where the rule's ancestor is recorded.
  const sidesOf = new Map();
  const addSides = (reported, sides, reason) => {
    sidesOf.set(reported, sides);
    keepReason(reported, reason);
  };
  for (const entry of classification.differs) {
    const file = typeof entry === 'string' ? entry : entry.file;
    addSides(file, { local: file, base: file, template: file, baselineHash: recordedHash(file) },
      typeof entry === 'string' ? undefined : entry.reason);
  }
  for (const entry of classification.moved) {
    if (entry.kind !== 'differs') continue;
    addSides(entry.file, {
      local: entry.from, base: entry.from, template: entry.file, baselineHash: recordedHash(entry.from),
    }, entry.reason);
  }
  for (const entry of classification.activated) {
    if (entry.kind !== 'differs') continue;
    // Under a baseline that cannot vouch for an entry of the rule — one
    // written before it tracked activated rules, or whose .skip entry a
    // pair's active file does not match — the rule has no ancestor: a
    // staged .skip that hashes to that baseline's entry is still no
    // ancestor, and is never merged against. The pair is passed as
    // classification found it — the active file's hash, only with a .skip
    // installed beside it.
    const pair = entry.skipAlsoInstalled === true
      ? { activeHash: hashBytes(readFileSync(join(absRoot, entry.active))) }
      : null;
    const ruleBase = activatedRuleBase(resolvedBaseline, entry.skip, entry.active, pair);
    addSides(entry.active, {
      local: entry.active,
      base: ruleBase === null ? entry.skip : ruleBase.path,
      template: entry.skip,
      baselineHash: ruleBase?.hash,
      noAncestor: ruleBase === null,
    }, entry.reason);
  }
  const mergeable = [...sidesOf.keys()];
  const mergeableSet = new Set(mergeable);
  const baseDir = join(absPayload, TEMPLATE_BASE_DIR);

  const result = {
    merged: [],
    conflicted: [],
    noBase: [],
    errors: [],
    out: resolve(out ?? join(absPayload, MERGED_DIR)),
    templateBase: existsSync(baseDir) ? baseDir : null,
  };

  let targets = mergeable;
  if (files !== null) {
    const wanted = files.split(',').map((s) => s.trim()).filter(Boolean);
    targets = [];
    for (const rel of wanted) {
      if (mergeableSet.has(rel)) targets.push(rel);
      else result.errors.push({ path: rel, message: 'not classified as differs — only differs files can be merged' });
    }
  }

  for (const rel of targets) {
    const reason = reasonByFile.get(rel);
    // Each side is read where it sits: all three at the file's own path,
    // unless the file is one the move or the activation holds at two paths.
    const sides = sidesOf.get(rel);
    const local = join(absRoot, sides.local);
    const template = join(absPayload, sides.template);
    const base = join(baseDir, sides.base);
    if (!existsSync(local) || !existsSync(template)) {
      result.errors.push({ path: rel, message: 'local or template copy missing' });
      continue;
    }
    // A rule with no ancestor its baseline vouches for is not merged, whatever is staged.
    if (sides.noAncestor) {
      result.noBase.push(reason === undefined ? rel : { path: rel, reason });
      continue;
    }
    if (!existsSync(base)) {
      result.noBase.push(reason === undefined ? rel : { path: rel, reason });
      continue;
    }
    // The base is trusted only when the baseline's entry for the path it was
    // read from says it is what this workspace's version shipped.
    const baselineHash = sides.baselineHash;
    if (baselineHash !== undefined && hashBytes(readFileSync(base)) !== baselineHash) {
      result.noBase.push(reason === undefined ? rel : { path: rel, reason });
      continue;
    }
    const merge = mergeTrio(local, base, template);
    if (merge.error) {
      result.errors.push({ path: rel, message: merge.error });
      continue;
    }
    const outFile = join(result.out, rel);
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, merge.bytes);
    const entry = { path: rel, conflicts: merge.conflicts, out: outFile };
    if (reason !== undefined) entry.reason = reason;
    if (merge.conflicts === 0) result.merged.push(entry);
    else result.conflicted.push(entry);
  }
  return result;
}

function main() {
  const args = parseArgs(process.argv);
  const result = mergeTemplateFiles(args);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (isMainModule(import.meta.url)) {
  try {
    if (wantsHelp(process.argv)) printUsage(import.meta.url);
    else main();
  } catch (err) {
    process.stderr.write(`template-merge: ${err.message}\n`);
    process.exit(1);
  }
}
