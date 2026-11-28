#!/usr/bin/env node
// Classify an upgrade payload's files against the workspace so /workspace-update
// can batch the safe cases and ask only where a decision is needed.
//
// Usage:
//   node classify-update.mjs [--root <dir>] [--payload <dir>] [--baseline <file>]
//   node classify-update.mjs --root <dir> --payload <dir> --write-baseline
//   node classify-update.mjs --root <dir> --payload <dir> --merge-claude-md
//   node classify-update.mjs --root <dir> --prune-empty <file>...
//
// --root     workspace root; defaults to the current working directory (never
//            derived from this script's location — the upgrade payload runs
//            this file from <workspace>/.workspace-update/.claude/skills/ulysses/scripts/)
// --payload  the staged payload; defaults to <root>/.workspace-update
// --baseline the baseline to classify against; defaults to
//            <root>/.claude/.template-baseline.json, falling back to
//            <payload>/.template-baseline.reconstructed.json (what --upgrade
//            reconstructs for pre-baseline workspaces) when the root has none.
//            Pass it explicitly in the worktree flow, where <root> is the
//            worktree and the launcher's baseline may not be reachable.
//
// The default mode prints JSON with these lists; unless a bullet says
// otherwise an entry is a plain path string — entries in differs, localOnly,
// deletedLocally, and removed may instead be { file, reason } objects when
// the registry claims the path (gh:194, marker paragraph below).
//   new        — no installed counterpart and no baseline entry; safe to
//                batch-apply after one confirm
//   identical  — installed file already equals the payload
//   updated    — installed file equals the BASELINE (what the template last
//                shipped here) but not the payload: a pure template change the
//                user never touched. Batched with `new` behind one confirm.
//   differs    — installed file matches neither the payload nor the baseline
//                while the payload also differs from the baseline: a local
//                edit AND a template change — the one case that needs a
//                per-file decision (or the workspace predates baselines and
//                has no entry to compare).
//   config     — .mcp.json and .claude/settings.json: JSON the workspace
//                owns jointly with the template (its own MCP servers and
//                settings live beside template keys). Never classified by
//                content and never batch-copied — instead each entry carries
//                a key-level diff (`added` keys the template ships, keys
//                `workspaceOnly`, keys `changed` in both, nested paths joined
//                with '/'), and /workspace-update merges key by key: add
//                template keys, keep workspace-only keys, ask on conflicting
//                keys. Array-valued keys (hooks event lists,
//                permissions.allow/deny) diff by ELEMENT instead of whole:
//                each `arrays` entry is { path, added, workspaceOnly } with
//                the element lists, and the skill merges arrays as a union —
//                the workspace's elements kept, the template's new ones
//                appended — so only true scalar conflicts ask. Entries flag
//                `notInstalled` (no workspace file — ask once whether to
//                install the payload's copy) or `unparseable` (broken JSON on
//                either side — ask, never merge blind).
//   localOnly  — installed file differs from the payload, but the payload
//                equals the baseline: the template hasn't touched the file
//                since the last update, so the difference is purely local.
//                Listed for information only — never asked about, never
//                applied.
//   deletedLocally — the baseline records the file and the payload still
//                ships it, but it is missing from the workspace: deleted
//                locally (or never installed at /workspace-init). The skill
//                asks once whether to restore the list.
//   activated  — the payload ships rules/{name}.md.skip while the workspace
//                deliberately keeps {name}.md active; nothing to install, the
//                active rule stays (gh:180)
//   removed    — installed file with no payload counterpart: the template
//                stopped shipping it. Excludes what the workspace owns:
//                the config files above (the template dropping one hands it
//                to the workspace, it never deletes user content),
//                *.test.mjs (see staleTests), anything gitignored
//                (machine-local), paths under .claude/worktrees/,
//                .claude/template-modifications.json (the workspace's own
//                registry, never shipped), and the registry's `localFiles`
//                entries (.claude/-relative paths or globs for files this
//                workspace owns; the legacy workspace.json →
//                workspace.localFiles array still counts, gh:180/gh:194).
//                Markers refine the per-file offer: `{ file, referencedBy }`
//                (gh:190) — a removed hook that a workspace-only
//                settings.json entry still registers (the config-diff
//                paths); the skill removes file and settings entry together.
//                `{ file, userOwned: true }` — no baseline entry, so the
//                template never shipped it: the workspace's own, offered a
//                localFiles entry in the registry, not deletion.
//                `{ file, unverifiable: true }` — the registry file doesn't
//                parse, so its ownership claims cannot be read and no
//                removal can be proven unowned; the skill stops and asks
//                for the JSON to be fixed first (gh:194).
//   staleTests — *.test.mjs files under .claude/ with no payload counterpart.
//                The npm tarball ships no tests, so these came from a dev
//                checkout and are never updated by /workspace-update; the
//                skill offers to remove them (tests live in the template repo)
//   implicitDefaults — workspace.json keys whose ABSENCE carried a default
//                in the version being upgraded FROM but not in the payload's:
//                canonicalBudgetBytes meant a 40960-byte budget when absent
//                from v0.15.0-beta.1 until v0.19.0-beta.0 made it opt-in
//                (absent since means off; before v0.15 there was no budget).
//                An upgrade from inside that window into a workspace.json
//                without the key reports { key, value, reason } so the skill
//                writes the value explicitly (gh:190).
//   staleModifications — registry entries whose installed file now equals
//                the payload: the workspace already took the template's
//                version, so the recorded reason describes nothing. Each
//                reports { file, reason } so the skill can offer dropping
//                the entry; file is the .claude/-prefixed path — the
//                registry key is that path with the prefix stripped — and a
//                key naming a directory (or normalizing away) never reports,
//                only regular files compare (gh:194).
//   legacyKeys — template-modification data still sitting in workspace.json
//                (`workspace.localFiles`, `workspace.templateModifications`)
//                instead of .claude/template-modifications.json; the skill
//                offers the migration (gh:194).
//   ignoredKeys — registry keys that escape .claude/ ('../CLAUDE.md',
//                absolute paths, drive letters): the registry covers .claude/
//                paths only — root files (CLAUDE.md, .mcp.json,
//                .claudeignore) are handled by their own merge paths — so
//                these report for the operator to fix instead of sitting
//                silently inert (gh:194).
//
// Entries in differs, localOnly, deletedLocally, and removed carry the
// workspace's registered modification reason (gh:194): a path listed in
// .claude/template-modifications.json's `modifications` map (read through
// template-modifications.mjs, which also honors the legacy workspace.json
// keys for one release) becomes { file, reason } in those lists — reason
// undefined entries stay plain paths, and a removed entry's existing
// referencedBy/userOwned markers keep their fields alongside `reason`.
// `modificationsError`, present only when the registry file doesn't parse,
// names the parse error: reasons and localFiles exclusions from the file are
// then unavailable (legacy keys still apply) and classification FAILS
// CLOSED — every removed entry is marked `unverifiable: true`, because the
// file's ownership claims cannot be read, and the skill stops and asks the
// operator to fix the JSON before any per-file decision. Nothing is applied
// or deleted silently.
//
// Plus `hasBaseline`: whether a usable baseline was found, `baselineSource`
// (which file it came from) and `baselineReconstructed`. The default
// resolution is <root>/.claude/.template-baseline.json, then the payload's
// .template-baseline.reconstructed.json (both unparseable-as-absent); without
// either, template changes cannot be told from local edits, so they land in
// `differs` — the first update asks per file; once it writes the baseline,
// later updates won't.
//
// Content comparisons hash with CRLF normalized to LF on both sides (binary
// files hash byte-exact), so a git autocrlf checkout that stores CRLF where
// the payload ships LF classifies as identical rather than locally modified.
//
// Only verbatim-installed files are classified: everything under .claude/
// except .claude/settings.json, plus .mcp.json and .claudeignore — the two
// JSON configs route to `config` instead of the content lists. The payload's
// templates (*.tmpl, which install with {{project-name}} substitution),
// _gitignore (merged line-by-line into the workspace's .gitignore), and
// .manifest.json (payload metadata) are handled by their own steps in
// /workspace-update and are excluded here.
//
// The other modes serve /workspace-update: two are its bookends, and one
// cleans up after the deletions it confirms.
//   --write-baseline  write .claude/.template-baseline.json recording the
//                     hash of every verbatim payload file — what the template
//                     now ships. Run at the END of an update, after all
//                     per-file decisions. Entries record the PAYLOAD hash —
//                     except unapplied updates (workspace still holds the old
//                     baseline content), which keep the old entry so they
//                     present as `updated` again next time; see
//                     template-baseline.mjs. Throws rather than writing an
//                     empty baseline.
//   --merge-claude-md print JSON { claudeMd, droppedIncludes, droppedLines,
//                     missingIncludes }: CLAUDE.md with the payload's
//                     CLAUDE.md.tmpl merged in — template lines updated, the
//                     workspace's own lines (custom skill entries, sections)
//                     kept — minus what the template has retired but this
//                     payload no longer ships and the workspace still
//                     carries: @-includes, word for word (droppedIncludes
//                     names them, gh:196), and prose lines (droppedLines
//                     names them), word for word or by the shape that makes
//                     them the template's —
//                     plus the `@{path}` include lines the merged file carries
//                     whose targets don't exist at the root (machine-local
//                     local-only-* targets exempt). The skill shows the diff
//                     against the current file before writing, and asks on
//                     each missing include instead of leaving it dangling
//                     (gh:190).
//   --prune-empty     remove the folders that a deletion left empty, so an
//                     update that removes a whole skill or rule leaves no
//                     empty folder behind for the audit to count as
//                     installed. Run after each confirmed deletion, with the
//                     path of the deleted file or files as the classification
//                     prints them: relative to the workspace root and under
//                     .claude/. From the file's own folder upward, each
//                     empty folder goes until one that is not empty, so the
//                     component folders that still hold files stay. .claude/
//                     itself is never removed, nor is anything outside it, a
//                     folder that still holds so much as a .DS_Store, or a
//                     symbolic link. Prints JSON { removed: [folders] } and
//                     exits 0 when there is nothing to remove, which is also
//                     what a path whose folders are already gone amounts to.
//                     A path that is not under .claude/, that climbs out of
//                     it with `..`, or that is absolute is refused with exit 1
//                     and nothing removed; every path is checked before any
//                     folder is.

import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  realpathSync,
  lstatSync,
  rmdirSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitIgnoredPaths } from './build-workspace-context.mjs';
import { compareVersions } from '../lib/registry-check.mjs';
import {
  BASELINE_PATH,
  RECONSTRUCTED_BASELINE_NAME,
  hashBytes,
  readBaselineFile,
  writeBaseline,
} from './template-baseline.mjs';
// The workspace's template-modification registry (gh:194): localFiles
// exclusions, registered modification reasons, keys that escape .claude/,
// the legacy workspace.json keys still present, and a parse error when the
// file is broken. The module documents the shape, the path normalization,
// and the one-release legacy fallback.
import {
  readTemplateModifications,
  TEMPLATE_MODIFICATIONS_PATH,
} from './template-modifications.mjs';

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch { return false; }
}

function parseArgs(argv) {
  const args = {
    root: process.cwd(),
    payload: null,
    baseline: null,
    writeBaseline: false,
    mergeClaudeMd: false,
    pruneEmpty: false,
    files: [],
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') args.root = argv[++i];
    else if (a === '--payload') args.payload = argv[++i];
    else if (a === '--baseline') args.baseline = argv[++i];
    else if (a === '--write-baseline') args.writeBaseline = true;
    else if (a === '--merge-claude-md') args.mergeClaudeMd = true;
    else if (a === '--prune-empty') args.pruneEmpty = true;
    // The paths --prune-empty acts on follow its flag. Anything that looks
    // like a flag is still parsed as one, so a typo cannot pass as a path.
    else if (args.pruneEmpty && !a.startsWith('--')) args.files.push(a);
    else throw new Error(`Unknown arg: ${a}`);
  }
  return args;
}

// Payload-relative paths that install verbatim at the same relative path.
// Everything else in the payload is a template or metadata handled elsewhere.
const VERBATIM_ROOTS = ['.claude', '.mcp.json', '.claudeignore'];

// JSON configs the workspace owns jointly with the template: its own MCP
// servers sit inside .mcp.json's mcpServers, its own settings beside the
// template's keys in .claude/settings.json. Content classification would
// file every one of them as `differs` the moment the workspace adds
// anything, and a batch copy would wipe the workspace's entries — so they
// are reported in `config` with a key-level diff and merged key by key,
// never compared by bytes and never copied wholesale (gh:186).
const CONFIG_PATHS = new Set(['.mcp.json', '.claude/settings.json']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Key-level diff between the payload's config object and the workspace's.
 * Paths join keys with '/' (mcpServers/playwright) and stop at two
 * segments: these configs are maps of named units — mcpServers/{server},
 * permissions/{allow} — and a unit's own internals (a server's args vs
 * command) merge as one decision, not as separate asks. Arrays the key
 * carries on both sides diff by ELEMENT (a union merge needs no decision),
 * and any other non-object value compares by JSON value and reports at its
 * unit's path.
 */
const CONFIG_DIFF_DEPTH = 2;

function arrayElementDiff(payloadArr, workspaceArr) {
  const wsSet = new Set(workspaceArr.map((e) => JSON.stringify(e)));
  const plSet = new Set(payloadArr.map((e) => JSON.stringify(e)));
  return {
    added: payloadArr.filter((e) => !wsSet.has(JSON.stringify(e))),
    workspaceOnly: workspaceArr.filter((e) => !plSet.has(JSON.stringify(e))),
  };
}

function configKeyDiff(payloadObj, workspaceObj, prefix = '') {
  const added = [];
  const workspaceOnly = [];
  const changed = [];
  const arrays = [];
  const keys = new Set([...Object.keys(payloadObj), ...Object.keys(workspaceObj)]);
  for (const key of [...keys].sort()) {
    const path = prefix ? `${prefix}/${key}` : key;
    const inPayload = Object.prototype.hasOwnProperty.call(payloadObj, key);
    const inWorkspace = Object.prototype.hasOwnProperty.call(workspaceObj, key);
    if (inPayload && !inWorkspace) { added.push(path); continue; }
    if (!inPayload && inWorkspace) { workspaceOnly.push(path); continue; }
    const pv = payloadObj[key];
    const wv = workspaceObj[key];
    if (
      prefix.split('/').filter(Boolean).length + 1 < CONFIG_DIFF_DEPTH
      && isPlainObject(pv) && isPlainObject(wv)
    ) {
      const sub = configKeyDiff(pv, wv, path);
      added.push(...sub.added);
      workspaceOnly.push(...sub.workspaceOnly);
      changed.push(...sub.changed);
      arrays.push(...sub.arrays);
    } else if (Array.isArray(pv) && Array.isArray(wv)) {
      // An array both sides hold is a set the workspace extends: element
      // lists let the skill union-merge instead of choosing one side whole.
      const diff = arrayElementDiff(pv, wv);
      if (diff.added.length > 0 || diff.workspaceOnly.length > 0) {
        arrays.push({ path, ...diff });
      }
    } else if (JSON.stringify(pv) !== JSON.stringify(wv)) {
      changed.push(path);
    }
  }
  return { added, workspaceOnly, changed, arrays };
}

/**
 * One `config` entry: the key-level diff for a payload-shipped config file
 * against the workspace's copy, or a flag when no diff is possible —
 * `notInstalled` (no workspace file; the skill asks once whether to install
 * the payload's copy) and `unparseable` (broken JSON on either side; the
 * skill asks rather than merging blind).
 */
function configEntry(absRoot, absPayload, rel) {
  let payloadJson;
  try {
    payloadJson = JSON.parse(readFileSync(join(absPayload, rel), 'utf8'));
  } catch {
    return { path: rel, unparseable: true };
  }
  if (!isPlainObject(payloadJson)) return { path: rel, unparseable: true };
  const installed = join(absRoot, rel);
  if (!existsSync(installed)) return { path: rel, notInstalled: true };
  let workspaceJson;
  try {
    workspaceJson = JSON.parse(readFileSync(installed, 'utf8'));
  } catch {
    return { path: rel, unparseable: true };
  }
  if (!isPlainObject(workspaceJson)) return { path: rel, unparseable: true };
  return { path: rel, ...configKeyDiff(payloadJson, workspaceJson) };
}

function isClassified(payloadRelPath) {
  const first = payloadRelPath.split('/')[0];
  return VERBATIM_ROOTS.includes(first);
}

// Directories never walked when looking for removed files. .claude/worktrees/
// holds entire nested worktrees — walking them is slow and every file inside
// is unmanaged by the template.
const SKIPPED_DIRS = new Set(['worktrees']);

function* walkFiles(dir, prefix = '', skipDirs = null) {
  let entries;
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of entries) {
    if (skipDirs && skipDirs.has(name)) continue;
    const rel = prefix ? `${prefix}/${name}` : name;
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) yield* walkFiles(full, rel, skipDirs);
    else if (st.isFile()) yield rel;
  }
}

// Installed files under the verbatim-managed roots: the .claude/ tree (minus
// skipped directories) plus the two standalone files. Nothing else in the
// workspace root is walked — repos/ and work-sessions/ hold entire worktrees
// the template never manages.
function* walkInstalledFiles(absRoot) {
  yield* walkFiles(join(absRoot, '.claude'), '.claude', SKIPPED_DIRS);
  for (const name of ['.mcp.json', '.claudeignore']) {
    if (existsSync(join(absRoot, name))) yield name;
  }
}

/**
 * A classification path's registered modification reason, or undefined.
 * Registry keys are .claude/-relative, so only paths under .claude/ can be
 * registered — .mcp.json and .claudeignore live outside it and route to
 * their own lists anyway.
 */
function registeredReason(modifications, rel) {
  if (!rel.startsWith('.claude/')) return undefined;
  const reason = modifications[rel.slice('.claude/'.length)];
  return typeof reason === 'string' ? reason : undefined;
}

/** Attach registered reasons to a list of plain-path entries (gh:194). */
function withReasons(list, modifications) {
  return list.map((rel) => {
    const reason = registeredReason(modifications, rel);
    return reason === undefined ? rel : { file: rel, reason };
  });
}

/**
 * A registry key may name a directory or a path that is gone; only a regular
 * file that exists can be content-compared, so the stale check skips
 * everything else rather than reading (and crashing on) a directory
 * (gh:194 review).
 */
function isRegularFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Match `rel` (a .claude/-relative posix path) against a localFiles entry —
 * an exact path or a glob where `**` spans separators and `*` does not.
 * No glob library: the shapes localFiles needs are these two stars.
 */
function globMatches(pattern, rel) {
  if (pattern === rel) return true;
  if (!pattern.includes('*')) return false;
  const re = new RegExp(
    `^${pattern.split('**').map(
      (part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'),
    ).join('.*')}$`,
  );
  return re.test(rel);
}

function isOwnedByWorkspace(rel, localFiles) {
  // The template's own .gitignore declares these machine-local; the baseline
  // is per-workspace state the template never ships.
  if (rel === '.claude/settings.local.json' || rel === '.claude/.active-session.json' || rel === BASELINE_PATH) {
    return true;
  }
  // The template-modification registry is workspace-owned state the template
  // never ships — like the baseline, its absence from the payload is not a
  // removal (gh:194).
  if (rel === TEMPLATE_MODIFICATIONS_PATH) return true;
  if (!rel.startsWith('.claude/')) return false;
  const claudeRel = rel.slice('.claude/'.length);
  return localFiles.some((pattern) => globMatches(pattern, claudeRel));
}

/**
 * Which baseline the classification runs against. An explicit --baseline
 * wins; otherwise the workspace's own <root>/.claude/.template-baseline.json
 * is tried first, then the payload's .template-baseline.reconstructed.json
 * (staged by --upgrade for workspaces that predate baselines). The fallback
 * matters in the worktree flow: <root> is the task worktree, which cannot
 * see launcher-only files, while the payload travels there by absolute path.
 * A file that exists but does not parse counts as absent — a corrupt
 * baseline must not block the reconstructed one (gh:186).
 */
export function resolveBaseline({ root, payload, baseline = null }) {
  const candidates = baseline !== null
    ? [{ path: resolve(baseline), label: baseline }]
    : [
      { path: join(resolve(root), BASELINE_PATH), label: BASELINE_PATH },
      { path: join(resolve(payload), RECONSTRUCTED_BASELINE_NAME), label: `.workspace-update/${RECONSTRUCTED_BASELINE_NAME}` },
    ];
  for (const candidate of candidates) {
    const parsed = readBaselineFile(candidate.path);
    if (parsed !== null) return { baseline: parsed, source: candidate.label };
  }
  return { baseline: null, source: null };
}

/**
 * workspace.json keys whose absence carried a default in the version being
 * upgraded FROM but not in the payload's. The canonical budget existed as an
 * implicit default only between v0.15.0-beta.1 (gh:97, which introduced it:
 * absent meant a 40960-byte budget) and v0.19.0-beta.0 (gh:164, which made
 * it opt-in: absent means off since). Before v0.15 there was no budget at
 * all, so a workspace upgrading from there also has none to preserve —
 * reporting the key would turn trimming ON. Only an upgrade from inside
 * that window into a workspace.json that never wrote the key reports it,
 * and the skill writes the explicit value and says so (gh:190).
 */
const CANONICAL_BUDGET_INTRODUCED = '0.15.0-beta.1';
const CANONICAL_BUDGET_OPT_IN = '0.19.0-beta.0';
const CANONICAL_BUDGET_DEFAULT = 40960;

function implicitDefaults(absRoot, absPayload) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(absPayload, '.manifest.json'), 'utf8'));
  } catch {
    return []; // no manifest — the payload path is wrong; nothing to infer
  }
  const { fromVersion } = manifest;
  if (typeof fromVersion !== 'string' || fromVersion === 'unknown') return [];
  if (compareVersions(fromVersion, CANONICAL_BUDGET_INTRODUCED) < 0) return [];
  if (compareVersions(fromVersion, CANONICAL_BUDGET_OPT_IN) >= 0) return [];
  let config;
  try {
    config = JSON.parse(readFileSync(join(absRoot, 'workspace.json'), 'utf8'));
  } catch {
    return []; // no workspace.json to preserve a default in
  }
  const ws = config?.workspace && typeof config.workspace === 'object' ? config.workspace : null;
  if (!ws || Object.prototype.hasOwnProperty.call(ws, 'canonicalBudgetBytes')) return [];
  return [{
    key: 'canonicalBudgetBytes',
    value: CANONICAL_BUDGET_DEFAULT,
    reason: `absent meant a ${CANONICAL_BUDGET_DEFAULT}-byte canonical budget before v0.19 and means off since — write the value explicitly or trimming silently stops`,
  }];
}

export function classifyUpdate({ root, payload, baseline: baselineArg = null }) {
  const absRoot = resolve(root);
  const absPayload = resolve(payload ?? join(absRoot, '.workspace-update'));
  if (!existsSync(absPayload)) {
    throw new Error(`No payload found at ${absPayload} — run npx @ulysses-ai/create-workspace@beta --upgrade first`);
  }

  const payloadFiles = [...walkFiles(absPayload)].filter(isClassified);
  const payloadSet = new Set(payloadFiles);
  const { baseline, source } = resolveBaseline({ root: absRoot, payload: absPayload, baseline: baselineArg });
  const mods = readTemplateModifications(absRoot);

  const result = {
    new: [],
    identical: [],
    updated: [],
    differs: [],
    config: [],
    localOnly: [],
    deletedLocally: [],
    activated: [],
    removed: [],
    staleTests: [],
    implicitDefaults: [],
    staleModifications: [],
    legacyKeys: mods.legacyKeys,
    ignoredKeys: mods.ignoredKeys,
    hasBaseline: baseline !== null,
    baselineSource: source,
    baselineReconstructed: baseline !== null && baseline.reconstructed === true,
  };
  if (mods.parseError !== null) result.modificationsError = mods.parseError;
  for (const rel of payloadFiles) {
    // Jointly-owned JSON configs never compare by content — the config
    // list carries a key-level diff for the skill to merge instead.
    if (CONFIG_PATHS.has(rel)) {
      result.config.push(configEntry(absRoot, absPayload, rel));
      continue;
    }
    // A .skip rule whose active counterpart is installed was deliberately
    // activated by this workspace: report it as activated, not new.
    if (rel.startsWith('.claude/rules/') && rel.endsWith('.md.skip')) {
      const active = rel.replace(/\.skip$/, '');
      if (existsSync(join(absRoot, active)) && !existsSync(join(absRoot, rel))) {
        result.activated.push({ skip: rel, active });
        continue;
      }
    }
    const installed = join(absRoot, rel);
    if (!existsSync(installed)) {
      // A file the baseline records and the payload still ships, yet missing
      // from the workspace: deleted locally (or declined at install time) —
      // not new, the template has carried it all along.
      if (baseline && typeof baseline.files[rel] === 'string') {
        result.deletedLocally.push(rel);
      } else {
        result.new.push(rel);
      }
      continue;
    }
    const wsHash = hashBytes(readFileSync(installed));
    const payloadHash = hashBytes(readFileSync(join(absPayload, rel)));
    if (wsHash === payloadHash) {
      result.identical.push(rel);
      continue;
    }
    const baseHash = baseline ? baseline.files[rel] : undefined;
    if (baseHash !== undefined && wsHash === baseHash) {
      // Workspace still holds exactly what the template last shipped here —
      // the difference is the template's own change since then.
      result.updated.push(rel);
    } else if (baseHash !== undefined && payloadHash === baseHash) {
      // The payload is unchanged since the baseline; the workspace's
      // difference is purely local. Informational — nothing to apply.
      result.localOnly.push(rel);
    } else {
      // A local edit on top of a template change (or no baseline entry to
      // compare) — the one case that needs a per-file decision.
      result.differs.push(rel);
    }
  }

  // Removed: installed verbatim-managed files with no payload counterpart.
  const skipSet = new Set(payloadFiles);
  const localFiles = mods.localFiles;
  const installedFiles = [...walkInstalledFiles(absRoot)];
  const gitignored = gitIgnoredPaths(absRoot, installedFiles);
  for (const rel of installedFiles) {
    if (skipSet.has(rel)) continue;
    // A config file the payload dropped stays with the workspace: it holds
    // user content the template never deletes.
    if (CONFIG_PATHS.has(rel)) continue;
    // An active rule whose .skip twin is in the payload is an activated rule,
    // not a removed one.
    if (rel.startsWith('.claude/rules/') && rel.endsWith('.md') && skipSet.has(`${rel}.skip`)) continue;
    if (gitignored.has(rel)) continue;
    // Test files never come from the npm tarball; the payload not carrying one
    // means the template's test suite moved on without this copy.
    if (rel.endsWith('.test.mjs')) {
      result.staleTests.push(rel);
      continue;
    }
    if (isOwnedByWorkspace(rel, localFiles)) continue;
    // No baseline record means the template never shipped the file here —
    // the workspace's own, not a template removal. Marked so the skill
    // offers a workspace.localFiles entry instead of deletion; only a real
    // baseline can prove the negative. An activated optional rule is the
    // exception: the baseline records its .skip twin, which proves the
    // template shipped it, so its removal stays plain (gh:190).
    const templateShipped = typeof baseline?.files[rel] === 'string'
      || (rel.startsWith('.claude/rules/') && rel.endsWith('.md')
        && typeof baseline?.files[`${rel}.skip`] === 'string');
    if (baseline && !templateShipped) {
      result.removed.push({ file: rel, userOwned: true });
    } else {
      result.removed.push(rel);
    }
  }
  linkRemovedHooks(result, absRoot);

  // Registered reasons ride along wherever a local divergence is visible
  // (gh:194): differs/localOnly/deletedLocally entries become { file, reason }
  // for registered paths, and a removed entry — plain, referencedBy, or
  // userOwned — gains the same reason field.
  result.differs = withReasons(result.differs, mods.modifications);
  result.localOnly = withReasons(result.localOnly, mods.modifications);
  result.deletedLocally = withReasons(result.deletedLocally, mods.modifications);
  result.removed = result.removed.map((entry) => {
    const file = typeof entry === 'string' ? entry : entry.file;
    const reason = registeredReason(mods.modifications, file);
    if (reason === undefined) return entry;
    return typeof entry === 'string' ? { file, reason } : { ...entry, reason };
  });

  // A registry that doesn't parse leaves its ownership claims unreadable, so
  // no removal can be proven unowned: fail closed — mark every removed entry
  // unverifiable and let the skill stop and ask for the JSON to be fixed
  // before any per-file decision (gh:194 review).
  if (mods.parseError !== null) {
    result.removed = result.removed.map((entry) => (typeof entry === 'string'
      ? { file: entry, unverifiable: true }
      : { ...entry, unverifiable: true }));
  }

  // Stale registrations: the installed file now equals the payload's copy, so
  // the workspace already holds the template's version and the recorded
  // reason describes nothing. The skill offers to drop them. A path missing
  // on either side never reports — a registered deletion is a live decision
  // (it explains a deletedLocally entry), not a stale one — and neither does
  // a key naming a directory: only regular files on both sides compare.
  result.staleModifications = Object.entries(mods.modifications)
    .filter(([key]) => {
      const installed = join(absRoot, `.claude/${key}`);
      const inPayload = join(absPayload, `.claude/${key}`);
      if (!isRegularFile(installed) || !isRegularFile(inPayload)) return false;
      return hashBytes(readFileSync(installed)) === hashBytes(readFileSync(inPayload));
    })
    .map(([key, reason]) => ({ file: `.claude/${key}`, reason }));

  result.implicitDefaults = implicitDefaults(absRoot, absPayload);
  return result;
}

/**
 * A removed hook that a workspace-only settings.json entry still registers
 * must not be deleted while its registration stays: mark the removal with
 * `referencedBy` — the config-diff paths (`settings.json hooks.{Event}`) —
 * so the skill removes the file and the settings entry together (gh:190).
 * References are looked for where the config diff shows the workspace
 * holding what the payload doesn't: `arrays[].workspaceOnly` elements and
 * `workspaceOnly` keys (whose value is read from its settings.json).
 */
function linkRemovedHooks(result, absRoot) {
  const settings = result.config.find((c) => c.path === '.claude/settings.json');
  if (!settings || settings.notInstalled || settings.unparseable) return;
  const removedHooks = result.removed.filter(
    (entry) => typeof entry === 'string' && entry.startsWith('.claude/hooks/'),
  );
  if (removedHooks.length === 0) return;
  let wsHooks = null;
  try {
    const wsSettings = JSON.parse(readFileSync(join(absRoot, '.claude', 'settings.json'), 'utf8'));
    if (isPlainObject(wsSettings?.hooks)) wsHooks = wsSettings.hooks;
  } catch {
    return; // the config entry already flagged it unparseable
  }
  for (let i = 0; i < result.removed.length; i++) {
    const rel = result.removed[i];
    if (typeof rel !== 'string' || !rel.startsWith('.claude/hooks/')) continue;
    const referencedBy = [];
    for (const arr of settings.arrays) {
      if (arr.path.startsWith('hooks/') && arr.workspaceOnly.some((el) => JSON.stringify(el).includes(rel))) {
        referencedBy.push(`settings.json ${arr.path.split('/').join('.')}`);
      }
    }
    for (const path of settings.workspaceOnly) {
      if (!path.startsWith('hooks/')) continue;
      const event = wsHooks && wsHooks[path.split('/')[1]];
      if (event !== undefined && JSON.stringify(event).includes(rel)) {
        referencedBy.push(`settings.json ${path.split('/').join('.')}`);
      }
    }
    if (referencedBy.length > 0) {
      result.removed[i] = { file: rel, referencedBy };
    }
  }
}

// ---------- CLAUDE.md merge ----------

// What the template has retired: @-includes and prose lines it shipped in an
// earlier version, no longer carries, and that are no longer true. The merge
// keeps "lines the template doesn't have" — a workspace's `@workspace.json`
// line, or a bullet the template itself wrote, would otherwise survive every
// update forever beside the line that replaced it. Something retired is
// dropped only when THIS payload no longer ships it; an older payload whose
// template still carries the line merges it like any other template line.
//
// A line is retired only once it stops being true, never merely because the
// template stopped shipping it. Three things have reached that point. The
// config include, because the SessionStart hook now supplies its summary
// (gh:196). The Quick Reference bullet that placed all work in session
// worktrees, because new work is a task. And the session lifecycle's own
// lines — its two skill-list entries, the bullet describing a session's
// folder, and the compaction line that named its tracker — because that
// lifecycle is removed: kept, they would advertise a skill that no longer
// exists and a layout nothing writes to.
const RETIRED_INCLUDES = ['workspace.json'];
// Retired word for word: the Quick Reference bullet that placed all work in
// session worktrees. Kept, it would contradict its replacement from the end
// of the section in every workspace that upgrades.
const RETIRED_LINES = [
  '- This root is the launcher — all work happens in workspace worktrees at `work-sessions/{name}/workspace/`',
];
// Retired by shape, for lines a workspace may have reworded without making
// them its own. Each pattern is anchored on what makes the line the
// template's, so a different description, argument hint or dash still
// matches while a line of the workspace's does not.
//
// A skill-list entry is a bullet whose command token is the removed skill,
// followed by a separator and a description. The skill's name has to END
// the command token: the lookahead lets only the token's closing backtick or
// the space before its argument hints follow it, and `[^`]*` then spans those
// hints alone. A word boundary would not do — a hyphen and a dot are word
// boundaries too, so `\b` took `/pause-work-lite` and `/pause-work.v2` for
// `/pause-work`. With the name ended outright, prose that mentions the skill
// is not an entry; neither is a sentence that merely starts with it (no
// separator), nor a skill of the workspace's whose name merely begins the
// same way, by a letter, a digit, a hyphen or a dot.
//
// The folder bullet and the compaction line are recognised by their opening
// clause, the tracker's file name or `work-sessions/` included: the same
// sentence about something else is the workspace's.
//
// The compaction line matters because the template reworded it rather than
// dropping it. A skill entry is replaced by its name; plain prose is kept
// in the workspace's old wording beside the template's new one, so without
// this entry every upgraded workspace would go on naming a tracker that no
// longer exists.
const RETIRED_LINE_PATTERNS = [
  /^\s*[-*]\s+`\/(?:pause-work|sync-work)(?![^`\s])[^`]*`\s*(?:—|–|-|:)\s/u,
  /^\s*[-*]\s+Each session is a self-contained folder at\s+`work-sessions\//u,
  /^\s*Files in `workspace-context\/`, the session tracker \(`session\.md`\)/u,
];

function hasIncludeLine(text, name) {
  return text.split(/\r?\n/).some((l) => l.trim() === `@${name}`);
}

/** Every `@{name}` include line removed from `text`, preserving its EOLs. */
function dropIncludeLines(text, name) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return text.split(/\r?\n/).filter((l) => l.trim() !== `@${name}`).join(eol);
}

function hasLine(text, line) {
  return text.split(/\r?\n/).some((l) => l.trim() === line.trim());
}

/**
 * What the template has retired and the workspace's CLAUDE.md still carries:
 * each is named in the output so the skill can call the drop out, and all of
 * them are stripped from the current text before the merge so the merged
 * result loses them.
 *
 * A line in RETIRED_LINES is matched whole and trimmed — one the workspace
 * reworded is not the template's any more and is left in place. A line in
 * RETIRED_LINE_PATTERNS is recognised by its shape, so the workspace's
 * wording of it is what gets dropped and named, once however often it
 * appears.
 */
function stripRetired(currentText, nextText) {
  const droppedIncludes = [];
  const droppedLines = [];
  let stripped = currentText;
  for (const name of RETIRED_INCLUDES) {
    if (!hasIncludeLine(currentText, name)) continue;
    if (hasIncludeLine(nextText, name)) continue; // this payload still ships it
    droppedIncludes.push(name);
    stripped = dropIncludeLines(stripped, name);
  }
  for (const line of RETIRED_LINES) {
    if (!hasLine(currentText, line)) continue;
    if (hasLine(nextText, line)) continue; // this payload still ships it
    droppedLines.push(line.trim());
  }
  const nextTrimmed = nextText.split(/\r?\n/).map((l) => l.trim());
  const currentTrimmed = currentText.split(/\r?\n/).map((l) => l.trim());
  for (const pattern of RETIRED_LINE_PATTERNS) {
    if (nextTrimmed.some((l) => pattern.test(l))) continue; // this payload still ships it
    for (const line of currentTrimmed) {
      if (pattern.test(line) && !droppedLines.includes(line)) droppedLines.push(line);
    }
  }
  if (droppedLines.length > 0) {
    const retired = new Set(droppedLines);
    const eol = stripped.includes('\r\n') ? '\r\n' : '\n';
    stripped = stripped.split(/\r?\n/).filter((l) => !retired.has(l.trim())).join(eol);
  }
  return { stripped, droppedIncludes, droppedLines };
}

/**
 * Split markdown into blocks: the preamble (heading null) plus one block per
 * `## ` heading. Deeper headings belong to their enclosing section, and `## `
 * lines inside fenced code blocks (``` or ~~~) stay content of their section.
 */
function splitBlocks(text) {
  const blocks = [];
  let cur = { heading: null, lines: [] };
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && /^##\s/.test(line)) {
      blocks.push(cur);
      cur = { heading: line.trim(), lines: [] };
    } else {
      cur.lines.push(line);
    }
  }
  blocks.push(cur);
  return blocks;
}

/**
 * A heading's merge key. Identical headings match; beyond that, any
 * `## Workspace:` heading matches any other — the intro heading carries the
 * workspace name, which differs the moment a workspace is renamed (or the
 * fallback directory name was used), and treating them as two sections
 * duplicated the template's intro alongside the renamed original.
 */
function headingKey(heading) {
  if (heading !== null && heading.startsWith('## Workspace:')) return '## Workspace:';
  return heading;
}

/**
 * A list entry's merge key: the name of its first backticked `/command`
 * token (`- \`/start-work [handoff|blank]\` — …` → start-work). Two entries
 * with the same name are the same skill, so the template's reworded line
 * replaces the workspace's instead of duplicating it.
 */
function entryKey(line) {
  const m = line.match(/^\s*[-*]\s+`\/([a-z0-9][a-z0-9-]*)[^`]*`/);
  return m ? m[1] : null;
}

function trimTrailingBlanks(lines) {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end--;
  return lines.slice(0, end);
}

function trimLeadingBlanks(lines) {
  let start = 0;
  while (start < lines.length && lines[start].trim() === '') start++;
  return lines.slice(start);
}

/**
 * One section's bodies merged: the template's new lines, then the workspace's
 * lines that the template no longer carries (matched by entry name for list
 * entries, by trimmed text otherwise).
 */
function mergeBody(curLines, nxtLines) {
  const nxtKeys = new Set(nxtLines.map(entryKey).filter(Boolean));
  const nxtTrimmed = new Set(nxtLines.map((l) => l.trim()).filter(Boolean));
  const kept = [];
  for (const line of curLines) {
    const key = entryKey(line);
    if (key !== null && nxtKeys.has(key)) continue; // template owns this entry — its line updates ours
    const t = line.trim();
    if (t !== '' && nxtTrimmed.has(t)) continue; // unchanged line, already present
    kept.push(line);
  }
  const body = trimTrailingBlanks(nxtLines);
  return kept.length === 0 ? body : [...body, ...trimLeadingBlanks(trimTrailingBlanks(kept))];
}

function renderBlocks(blocks, eol) {
  const parts = [];
  for (const b of blocks) {
    const body = trimTrailingBlanks(b.lines);
    if (b.heading === null) {
      if (body.length > 0) parts.push(body.join(eol));
    } else {
      parts.push([b.heading, ...body].join(eol));
    }
  }
  return parts.join(eol + eol) + eol;
}

/**
 * Merge an updated template CLAUDE.md (`nextText`, already {{project-name}}-
 * substituted) into the workspace's current one. Template-owned lines take the
 * template's new versions; lines the template doesn't have — the workspace's
 * own skill entries, custom bullets, whole sections — are kept. Sections are
 * matched by heading (`## Workspace:` headings match regardless of name): the
 * result follows the workspace's section order, new template sections are
 * appended at the end, and kept lines land at the end of their section. The
 * output keeps the current file's line endings — CRLF in, CRLF out. A
 * current file with no lines of its own yet (absent or blank) is filled
 * from the template and takes the template's line endings, so what lands on
 * disk is the template as shipped rather than a re-wrapped copy of it.
 */
export function mergeClaudeMd(currentText, nextText) {
  const empty = currentText == null || currentText.trim() === '';
  const eolSource = empty ? nextText : currentText;
  const eol = eolSource != null && eolSource.includes('\r\n') ? '\r\n' : '\n';
  const nxtBlocks = splitBlocks(nextText);
  if (empty) return renderBlocks(nxtBlocks, eol);
  const nxtByHeading = new Map(nxtBlocks.map((b) => [headingKey(b.heading), b]));
  const used = new Set();
  const out = [];
  for (const cur of splitBlocks(currentText)) {
    const nxt = nxtByHeading.get(headingKey(cur.heading));
    if (nxt) {
      used.add(nxt);
      out.push({ heading: nxt.heading, lines: mergeBody(cur.lines, nxt.lines) });
    } else {
      out.push(cur); // a section the template doesn't have — the workspace's own
    }
  }
  for (const nxt of nxtBlocks) {
    if (!used.has(nxt)) out.push({ heading: nxt.heading, lines: trimTrailingBlanks(nxt.lines) });
  }
  return renderBlocks(out, eol);
}

// ---------- prune: the folders a deletion leaves empty ----------

// Spellings of a path that is absolute on some platform, whichever one the
// mode runs on: a drive letter and colon (`C:\…`, `C:/…`, and the
// drive-relative `C:…`) and a UNC root. They are recognised as text, because
// node:path calls `C:/…` relative everywhere except Windows.
const ABSOLUTE_AS_TEXT = /^(?:[A-Za-z]:|\/\/|\\\\)/;

// True when {child} lies strictly inside {parent}: the same path is not
// "inside" itself, and neither is a sibling whose name merely starts the
// same way (.claude-other).
function isInside(parent, child) {
  return child.startsWith(parent + sep);
}

/**
 * The path of a file under .claude/, as --prune-empty accepts it: the way the
 * classification prints it — relative to the workspace root, `.claude/`
 * first. Returns the path normalized with forward slashes.
 *
 * Throws for anything else, so that no folder is ever touched for it: a path
 * outside .claude/, one that climbs out of it with `..`, an absolute one, or
 * an empty one. Backslashes are read as separators on every platform, so a
 * path means the same thing wherever it was spelled, and a `..` cannot hide
 * behind one.
 */
export function prunePathUnderClaude(path) {
  const wantsFile = 'give the path of a file under .claude/ as the classification prints it (.claude/skills/{name}/SKILL.md)';
  if (typeof path !== 'string' || path.trim() === '') {
    throw new Error(`--prune-empty refuses an empty path: ${wantsFile}`);
  }
  if (ABSOLUTE_AS_TEXT.test(path) || isAbsolute(path)) {
    throw new Error(`--prune-empty refuses an absolute path (${path}): give it relative to the workspace root, under .claude/`);
  }
  const forward = path.replace(/\\/g, '/');
  const normalized = normalize(forward).split(sep).join('/');
  const underClaude = normalized === '.claude' || normalized.startsWith('.claude/');
  if (!underClaude && (forward.split('/').includes('..') || normalized === '..' || normalized.startsWith('../'))) {
    throw new Error(`--prune-empty refuses a path that climbs out of .claude/ with ".." (${path})`);
  }
  if (!underClaude) {
    throw new Error(`--prune-empty refuses a path that is not under .claude/ (${path}): ${wantsFile}`);
  }
  return normalized;
}

/**
 * Remove the folders that deleting {relPath} left empty, bottom-up from the
 * file's own folder: a folder goes while it is empty, until one that is not.
 * Returns the folders removed, as workspace-relative paths. The path is
 * checked first, and a refused one throws before anything is removed.
 *
 * Nothing above .claude/ is considered and .claude/ itself stays. Only a
 * real, empty directory is removed: a symbolic link is neither followed nor
 * taken, and a folder goes only when its real path lies inside .claude/'s,
 * so a link on the way down cannot lead the walk out of the workspace's own
 * folders. A folder that is already gone — the deletion took the whole
 * component — is walked through, because the folder above it may be what the
 * deletion emptied. The file itself is not looked at: if it is still there,
 * that simply leaves its folder not empty.
 */
export function pruneEmptyFolders(root, relPath) {
  const rel = prunePathUnderClaude(relPath);
  const absRoot = resolve(root);
  const claudeDir = join(absRoot, '.claude');
  let claudeReal;
  try {
    claudeReal = realpathSync(claudeDir);
  } catch {
    return []; // no .claude/ under this root: nothing to prune
  }
  const removed = [];
  let dir = dirname(join(absRoot, rel));
  // The loop runs only strictly inside .claude/, whatever path was given:
  // `.claude` itself as a path would otherwise start the walk at the root.
  while (isInside(claudeDir, dir)) {
    let stat;
    try {
      stat = lstatSync(dir);
    } catch {
      dir = dirname(dir); // already gone: the deletion may have taken it
      continue;
    }
    // lstat reports a symbolic link as a link, never as the directory it
    // points at, so a link is neither followed nor taken here.
    if (!stat.isDirectory()) break;
    let real;
    try {
      real = realpathSync(dir);
    } catch {
      break;
    }
    if (!isInside(claudeReal, real)) break;
    if (readdirSync(dir).length > 0) break;
    rmdirSync(dir);
    removed.push(relative(absRoot, dir).split(sep).join('/'));
    dir = dirname(dir);
  }
  return removed;
}

// ---------- CLI modes ----------

function resolvePayload(args) {
  return resolve(args.payload ?? join(resolve(args.root), '.workspace-update'));
}

function pruneEmptyMode(args) {
  if (args.files.length === 0) {
    throw new Error('--prune-empty needs at least one path: the file or files you deleted, under .claude/, as the classification prints them');
  }
  // Every path is checked before any folder is removed, so one refused path
  // leaves the workspace exactly as it was.
  const paths = args.files.map(prunePathUnderClaude);
  const removed = [];
  for (const rel of paths) {
    for (const folder of pruneEmptyFolders(args.root, rel)) {
      if (!removed.includes(folder)) removed.push(folder);
    }
  }
  process.stdout.write(JSON.stringify({ removed }, null, 2) + '\n');
}

function writeBaselineMode(args) {
  const absPayload = resolvePayload(args);
  // The previous baseline decides which declined updates keep their old
  // entry — resolve it exactly as classification does, so the worktree flow
  // (no baseline of its own yet) carries over from the payload's
  // reconstructed one instead of starting from nothing.
  const { baseline: previous } = resolveBaseline({
    root: args.root,
    payload: absPayload,
    baseline: args.baseline,
  });
  const baseline = writeBaseline(args.root, absPayload, { previous });
  process.stdout.write(JSON.stringify({
    written: true,
    path: BASELINE_PATH,
    templateVersion: baseline.templateVersion,
    files: Object.keys(baseline.files).length,
  }, null, 2) + '\n');
}

/**
 * `@{path}` include lines in a CLAUDE.md body whose target file does not
 * exist at the workspace root. Machine-local targets (`local-only-*`
 * basenames) are expected absent on machines that never wrote them — the
 * same exemption the maintenance audit gives those imports — so they never
 * report. The include-line shape mirrors context-footprint's resolveImports:
 * a line whose trimmed content is exactly `@` plus a path.
 */
function missingIncludes(absRoot, text) {
  const missing = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const m = /^@(\S+)$/.exec(rawLine.trim());
    if (!m) continue;
    if (m[1].split('/').pop().startsWith('local-only-')) continue;
    if (!existsSync(resolve(absRoot, m[1]))) missing.push(m[1]);
  }
  return missing;
}

function mergeClaudeMdMode(args) {
  const absRoot = resolve(args.root);
  const absPayload = resolvePayload(args);
  const tmplPath = join(absPayload, 'CLAUDE.md.tmpl');
  if (!existsSync(tmplPath)) {
    throw new Error(`No CLAUDE.md.tmpl in ${absPayload} — nothing to merge`);
  }
  // The workspace name for {{project-name}} substitution: workspace.json is
  // the source of truth; the directory name is the fallback.
  let name = basename(absRoot);
  try {
    const config = JSON.parse(readFileSync(join(absRoot, 'workspace.json'), 'utf8'));
    if (typeof config?.workspace?.name === 'string' && config.workspace.name) name = config.workspace.name;
  } catch { /* no workspace.json — keep the directory name */ }
  const next = readFileSync(tmplPath, 'utf8').replace(/\{\{project-name\}\}/g, name);
  const claudeMdPath = join(absRoot, 'CLAUDE.md');
  const current = existsSync(claudeMdPath) ? readFileSync(claudeMdPath, 'utf8') : '';
  const { stripped, droppedIncludes, droppedLines } = stripRetired(current, next);
  const claudeMd = mergeClaudeMd(stripped, next);
  // The gained-@include check is deterministic, not something to eyeball in
  // the diff: every include line whose target is absent here is reported so
  // the skill asks (stub or omit) instead of writing it silently (gh:190).
  // Something retired the workspace still carried is the mirror decision —
  // reported as dropped so the diff the operator approves says so (gh:196).
  process.stdout.write(JSON.stringify({
    claudeMd,
    droppedIncludes,
    droppedLines,
    missingIncludes: missingIncludes(absRoot, claudeMd),
  }, null, 2) + '\n');
}

function main() {
  const args = parseArgs(process.argv);
  if (args.pruneEmpty && (args.writeBaseline || args.mergeClaudeMd)) {
    throw new Error('--prune-empty is a mode of its own: it cannot be combined with --write-baseline or --merge-claude-md');
  }
  if (args.writeBaseline) {
    writeBaselineMode(args);
  } else if (args.mergeClaudeMd) {
    mergeClaudeMdMode(args);
  } else if (args.pruneEmpty) {
    pruneEmptyMode(args);
  } else {
    const result = classifyUpdate({ root: args.root, payload: args.payload, baseline: args.baseline });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  }
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`classify-update: ${err.message}\n`);
    process.exit(1);
  }
}
