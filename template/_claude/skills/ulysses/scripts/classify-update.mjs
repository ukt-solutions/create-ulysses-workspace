#!/usr/bin/env node
// Classify an upgrade payload's files against the workspace so /workspace-update
// can batch the safe cases and ask only where a decision is needed.
//
// Usage:
//   node classify-update.mjs [--root <dir>] [--payload <dir>] [--baseline <file>]
//   node classify-update.mjs --root <dir> --payload <dir> --write-baseline
//   node classify-update.mjs --root <dir> --payload <dir> --merge-claude-md
//   node classify-update.mjs --root <dir> --apply-moves [--payload <dir>] [--baseline <file>]
//                         [--shadow 'a,b']
//   node classify-update.mjs --root <dir> --apply-hook-migration [--payload <dir>] [--baseline <file>]
//                         [--plugin-hooks 'Event/hook,…'] [--keep-hooks 'a,…'] [--all-hooks-off]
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
//                deliberately keeps {name}.md active. Nothing is installed:
//                the .skip never lands beside the active rule. The rule is
//                still the template's file, though, so it is classified
//                exactly as it would be in place — by the workspace's bytes
//                at the active path, the baseline entry for the rule, and
//                the payload's bytes at the .skip — and reported as
//                { skip, active, kind, reason? }: `skip` the payload's path,
//                `active` the installed one, `kind` one of identical,
//                updated, localOnly or differs with the meanings they carry
//                above — and differs, too, when the baseline has no entry to
//                go by — and `reason` the modification registered for the
//                active path, or failing that for the .skip path — a fallback
//                that holds only while no .skip sits beside the rule. The
//                entry is in no other list (gh:180, gh:306).
//                A .skip a workspace holds beside the active rule — a copy
//                where a rename was meant, or one an earlier update put
//                back — is in no list at all: the rule is still activated and
//                judged by the active file, and the entry carries up to three
//                more fields. `skipAlsoInstalled: true` and `skipEdited` —
//                true when the .skip's bytes are neither the payload's .skip
//                nor the baseline's entry for the .skip path, so deleting it
//                would lose them (gh:309); the active file is no witness that
//                they are kept, since it may hold the same edit today and the
//                template's version after this update. `skipReason` only for
//                a pair whose .skip path is registered: there the reason
//                under that name describes the .skip, and `reason` stays the
//                active path's alone. Without a .skip beside the rule, none
//                of the three is present.
//                Which baseline entry is the rule's is
//                template-baseline.mjs's activatedRuleBase to say. The .skip
//                entry counts only in a baseline marked activatedRules:
//                "tracked" — one written before the mark recorded it without
//                a look at the active file — and for a pair only while the
//                active file is exactly what it records: the marked baselines
//                1.0.0-rc.10 and rc.11 wrote kept it against the .skip beside
//                the rule. Under either doubt every rule that differs from
//                the payload is differs and is asked about. The in-place
//                entry of a rule the template demoted from mandatory to
//                optional counts in any baseline.
//   removed    — installed file with no payload counterpart: the template
//                stopped shipping it. Excludes what the workspace owns:
//                the config files above (the template dropping one hands it
//                to the workspace, it never deletes user content),
//                *.test.mjs (see staleTests), anything gitignored
//                (machine-local), paths under .claude/worktrees/,
//                .claude/template-modifications.json (the workspace's own
//                registry, never shipped), the registry's `localFiles`
//                entries (.claude/-relative paths or globs for files this
//                workspace owns; the legacy workspace.json →
//                workspace.localFiles array still counts, gh:180/gh:194), and
//                the generated canonical rule: .claude/rules/canonical.md
//                while it carries the builder's header (gh:315). It is
//                written in each workspace by build-workspace-context.mjs and
//                never shipped, so it is the builder's to rewrite and no
//                update's to remove or ask about. A file of the workspace's
//                own at that path is reported like any other.
//                Markers refine the per-file offer: `{ file, referencedBy }`
//                (gh:190) — a removed hook that a workspace-only
//                settings.json entry still registers (the config-diff
//                paths); the skill removes file and settings entry together.
//                `{ file, userOwned: true }` — no baseline entry, so the
//                template never shipped it: the workspace's own, offered a
//                localFiles entry in the registry, not deletion.
//                `{ file, movedTo, edited }` — a copy still at a pre-plugin
//                path while its plugin path is already installed: what a
//                crash between writing the one and deleting the other leaves
//                behind. Not a plain removal — its bytes may be a local
//                edit the move has not carried over yet. `movedTo` is the
//                plugin path, and `edited` is true when the copy's bytes
//                exist nowhere else: they differ from what the baseline
//                records for it and from the installed plugin copy. The
//                operator compares before anything is deleted.
//                `{ file, unverifiable: true }` — the registry file doesn't
//                parse, so its ownership claims cannot be read and no
//                removal can be proven unowned; the skill stops and asks
//                for the JSON to be fixed first (gh:194).
//   moved      — a file the plugin keeps that the workspace already holds at
//                the path it had before the plugin: from 0.29 to 0.30 the
//                skills moved out of .claude/skills/<name>/ into the plugin's
//                own skills/, and agents, hooks, scripts, lib and recipes out
//                of their folders at the top of .claude/ into it. A move is
//                not a deletion beside an addition. The file is classified
//                exactly as it would be in place — by the workspace's bytes
//                at the old path, the baseline entry for the old path, and
//                the payload's bytes at the new one — and reported as
//                { file, from, kind, reason? }: `file` the plugin path,
//                `from` the old one, `kind` one of identical, updated,
//                localOnly, differs or deletedLocally with the meanings they
//                carry above, and `reason` the modification registered for
//                the old path, when one is. An entry exists only when the
//                plugin path is not installed yet and the baseline records
//                the old path — the template's record that it shipped the
//                file there. A file with no such record is the workspace's
//                own: it is not moved, and it is reported as the workspace's
//                (see userOwned). A path the move takes is in no other list,
//                `removed` included.
//   hookMigration — what becomes of the workspace's hook registrations now
//                that the plugin registers the hooks itself:
//                { retire, disable, changed, keep, askAllOff }. A
//                registration is named by its event and by its index among
//                that event's entries, counted across its matcher groups,
//                and names its hook by the script it runs: the path in its
//                command, or in the exec form the argument naming it.
//                `retire` — [{ event, index, hook }]: registrations naming a
//                hook the template shipped. Left in place they would fire
//                twice, or fail on a script the move deletes.
//                `changed` — [{ event, hook, workspace, base }]: the
//                operator's answers, each applied by
//                --apply-hook-migration once given. With the installed
//                version's settings.json staged as the merge base, a
//                registration the workspace changed from what shipped — in its
//                entry (a timeout, arguments), or in the matcher of the
//                group it sits in, which changes every registration in the
//                group — with both sides shown; and one the base held on
//                an event the workspace dropped it from while keeping the
//                hook on another, with no workspace side (workspace: null).
//                An entry whose group matchers differ also carries
//                `matcher: { workspace, base }`, each side's matcher or null
//                — all that a changed group matcher shows. Without a base
//                there is nothing to compare with, and no registration is
//                called changed.
//                `disable` — [name]: shipped hooks with no registration
//                left anywhere. They were switched off on purpose, and the
//                plugin would run them again, so their names are the ones to
//                add to workspace.json's workspace.disabledHooks. Only for a
//                hook that something says the workspace's version shipped —
//                the baseline, or with none its old script on disk — and
//                only in a pass that has a registration to act on, retired
//                or changed: with neither, they were either all dropped
//                before the update or retired by an earlier run of the
//                migration, and the two cannot be told apart.
//                `askAllOff` — whether to ask one question of a workspace
//                that registers none of the shipped hooks while their legacy
//                scripts are still installed: the move has not happened yet,
//                and the plugin would run every hook the workspace switched
//                off before the update. False once anything is to be
//                retired, changed or disabled, once the legacy scripts are
//                gone, and once the hook migration has run: its list in
//                workspace.json, workspace.disabledHooks, is then an array.
//                `keep` — [{ event, index }]: registrations naming no shipped
//                hook. The workspace's own, left exactly where they are.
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
// referencedBy/userOwned markers keep their fields alongside `reason`. A
// moved or an activated entry, whose shape is its own, carries its reason
// as a `reason` field, as its bullet says.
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
// `differs` — an activated rule among them, as kind differs — and the first
// update asks per file; once it writes the baseline, later updates won't.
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
// The other modes serve /workspace-update: two apply the move onto the
// plugin, two are its bookends, and one cleans up after the deletions it
// confirms. The apply modes classify the workspace again as they start, so
// they act on what is there now, and they write only under the --root they
// are given.
//   --apply-moves      carry out the `moved` entries the batch kinds allow:
//                      the payload's bytes are written at the plugin path for
//                      identical and updated, the workspace's own bytes for
//                      localOnly — in the line endings of the copy being
//                      replaced, so a CRLF checkout stays one; then the old
//                      copy is deleted and the folder it leaves empty pruned.
//                      differs and deletedLocally entries are the operator's
//                      to decide and are left untouched, listed in the
//                      output. The registry's keys follow their files
//                      (plugin-move's rewriteRegistryKeys). A registry that
//                      does not parse is refused before anything is moved,
//                      and so is one whose localFiles is not an array of
//                      strings whenever the file would be written: the value
//                      is never replaced.
//                      Prints JSON { moved, skipped, shadows,
//                      registry: { rewritten, localFilesHits } }.
//     --shadow 'a,b'   skills the operator keeps at their old path as
//                      project skills, each owning its bare command. The
//                      plugin still gets every file of theirs, from the
//                      payload, whatever its kind; no old copy is deleted;
//                      the old locations in the legacy folder's markdown are
//                      rewritten (rewriteLegacyPaths) where they name a file
//                      the plugin holds — a script or an agent of the
//                      workspace's own did not move, and its reference stays
//                      — and the folder is claimed in the registry's
//                      localFiles. A name is valid for a skill with files in
//                      `moved`, or one already claimed by an earlier run;
//                      anything else, `ulysses` included, is refused before
//                      anything is written.
//   --apply-hook-migration
//                      act on `hookMigration`: the retired registrations come
//                      out of .claude/settings.json (an event left with no
//                      registration goes, and so does the hooks key once no
//                      event is left) and the hooks to disable are added to
//                      workspace.json's workspace.disabledHooks — after the
//                      entries already there, none twice. Every run leaves
//                      the list there, empty when nothing is to be disabled:
//                      it is what tells a later pass the migration has run.
//                      The operator's answers to the changed registrations
//                      ride along:
//     --plugin-hooks 'Event/hook,…'
//                      the plugin's registration is taken: every
//                      registration of that hook on that event is retired.
//     --keep-hooks 'a,…'
//                      the workspace's own is kept: every registration of
//                      that hook stays as it was written, the path of its
//                      script alone followed to the plugin's copy — in the
//                      command, or in the argument naming it in the exec
//                      form — and the hook is added to disabledHooks.
//                      Keeping is by hook name, so it covers every event the
//                      hook is registered on, and it wins where it meets
//                      --plugin-hooks on one hook.
//     --all-hooks-off  every hook the plugin registers goes into
//                      disabledHooks — the answer to `askAllOff`. Refused
//                      while any shipped hook is still registered.
//                      Three checks refuse the run — exit 1, nothing written
//                      — before either file is touched: a --keep-hooks name
//                      that is no shipped hook, a --plugin-hooks pair that is
//                      no changed registration of this pass, and a changed
//                      registration that neither option names. The last keeps
//                      the retirements from going ahead of a decision: made
//                      to wait, a later run would take the hooks this one
//                      retired for hooks the workspace switched off.
//                      The disable list is written before the retirements:
//                      adding to it repeats nothing, so a crash between the
//                      two writes is safe to run again — with the same
//                      answers, which the changed registration still waits
//                      for. Both files are worked out before either is
//                      written, so a workspace.json that is missing, does not
//                      parse or holds a disabledHooks that is not an array is
//                      refused with settings.json untouched, and each is
//                      written in the line endings it already has.
//                      Prints JSON { retired, kept, disabled } — `kept` the
//                      registrations rewritten, `disabled` the list as it
//                      stands afterwards.
//   --write-baseline  write .claude/.template-baseline.json recording the
//                     hash of every verbatim payload file — what the template
//                     now ships. Run at the END of an update, after all
//                     per-file decisions. Entries record the PAYLOAD hash —
//                     except unapplied updates (workspace still holds the old
//                     baseline content), which keep the old entry so they
//                     present as `updated` again next time. An activated
//                     rule is one of them where the previous baseline can
//                     vouch for an entry of the rule: its active file is
//                     what is held against it, a .skip installed beside it
//                     or not. From an older baseline nothing
//                     is kept for a rule. The baseline written is marked
//                     activatedRules: "tracked". See template-baseline.mjs.
//                     Throws rather than writing an empty baseline.
//   --merge-claude-md print JSON { claudeMd, droppedIncludes, droppedLines,
//                     missingIncludes }: CLAUDE.md with the payload's
//                     CLAUDE.md.tmpl merged in — template lines updated, the
//                     workspace's own lines (custom skill entries, sections)
//                     kept — minus what the template has retired but this
//                     payload no longer ships and the workspace still
//                     carries: @-includes, word for word (droppedIncludes
//                     names them, gh:196), and prose lines (droppedLines
//                     names them), word for word or by the shape that makes
//                     them the template's. Two includes are retired only
//                     where their target is absent: the code map's (gh:235)
//                     and workspace-context/canonical.md (gh:315), which is
//                     what still loads canonical until the builder deletes
//                     it. missingIncludes names the `@{path}` include lines
//                     the merged file carries whose targets don't exist at
//                     the root (machine-local local-only-* targets exempt).
//                     The skill shows the diff against the current file
//                     before writing, and asks on each missing include
//                     instead of leaving it dangling (gh:190).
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
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitIgnoredPaths } from './build-workspace-context.mjs';
import {
  isGeneratedCanonical,
  CANONICAL_RULE_PATH,
  LEGACY_CANONICAL_PATH,
} from '../lib/canonical-rule.mjs';
import { compareVersions } from '../lib/registry-check.mjs';
import {
  BASELINE_PATH,
  RECONSTRUCTED_BASELINE_NAME,
  activatedRuleBase,
  hashBytes,
  isCrlfText,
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
// Where each file of the machinery sat before the plugin, and what follows a
// file from there to .claude/skills/ulysses/: the registry's keys, a text's
// own references, and the hook an old registration names.
import {
  PLUGIN_ROOT,
  legacyPath,
  pluginPath,
  hookNameFromCommand,
  globMatches,
  rewriteRegistryKeys,
  rewriteLegacyPaths,
  rewriteHookPath,
} from './plugin-move.mjs';
import { wantsHelp, printUsage } from '../lib/usage.mjs';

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
    applyMoves: false,
    applyHookMigration: false,
    shadow: null,
    pluginHooks: null,
    keepHooks: null,
    allHooksOff: false,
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
    else if (a === '--apply-moves') args.applyMoves = true;
    else if (a === '--apply-hook-migration') args.applyHookMigration = true;
    else if (a === '--shadow') args.shadow = argv[++i];
    else if (a === '--plugin-hooks') args.pluginHooks = argv[++i];
    else if (a === '--keep-hooks') args.keepHooks = argv[++i];
    else if (a === '--all-hooks-off') args.allHooksOff = true;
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
    throw new Error(`No payload found at ${absPayload} — run npx @ulysses-ai/create-workspace@latest --upgrade first`);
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
    moved: [],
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
    // activated by this workspace — by a rename, or by a copy that left the
    // .skip in place. The rule stays active and the .skip is never
    // installed, but it is still the template's file: it is judged exactly
    // as it would be in place, by the active file, and reported as
    // activated, not new. A .skip beside it is in no list at all.
    if (rel.startsWith('.claude/rules/') && rel.endsWith('.md.skip')) {
      const active = rel.slice(0, -'.skip'.length);
      if (existsSync(join(absRoot, active))) {
        result.activated.push(activatedEntry(absRoot, absPayload, rel, active, baseline, mods.modifications));
        continue;
      }
    }
    const installed = join(absRoot, rel);
    if (!existsSync(installed)) {
      // A file the plugin keeps may be one the workspace has held all along,
      // at the path it had before the plugin. Then this is no addition: the
      // same file is classified against its old copy, exactly as it would be
      // in place, and reported in `moved` under the path it moves to. Only a
      // baseline entry for the old path proves the template shipped it there;
      // without one the file stays where it is and is the workspace's.
      const from = legacyPath(rel);
      if (from !== null && typeof baseline?.files[from] === 'string') {
        result.moved.push(movedEntry(absRoot, absPayload, rel, from, baseline, mods.modifications));
        continue;
      }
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
  // A file the move takes is accounted for by its `moved` entry: it is not
  // also a removal the operator is asked about.
  const movedFrom = new Set(result.moved.map((entry) => entry.from));
  for (const rel of installedFiles) {
    if (skipSet.has(rel) || movedFrom.has(rel)) continue;
    // A config file the payload dropped stays with the workspace: it holds
    // user content the template never deletes.
    if (CONFIG_PATHS.has(rel)) continue;
    // The canonical rule is generated in each workspace by
    // build-workspace-context.mjs and never shipped, so no payload copy exists
    // to judge it by: it is the builder's to rewrite, and no update's to
    // remove or ask about, so it is in no list (gh:315). Known by its header
    // and not its name — a rule of the workspace's own called canonical.md is
    // its own, and is reported like any other file.
    if (rel === CANONICAL_RULE_PATH && isGeneratedCanonical(join(absRoot, rel))) continue;
    // An active rule whose .skip twin is in the payload is an activated rule,
    // not a removed one.
    if (rel.startsWith('.claude/rules/') && rel.endsWith('.md') && skipSet.has(`${rel}.skip`)) continue;
    if (gitignored.has(rel)) continue;
    // A file the workspace claims in localFiles is its own, whatever its kind:
    // never a removal and never a stale test (gh:256).
    if (isOwnedByWorkspace(rel, localFiles)) continue;
    // Test files never come from the npm tarball; the payload not carrying one
    // means the template's test suite moved on without this copy.
    if (rel.endsWith('.test.mjs')) {
      result.staleTests.push(rel);
      continue;
    }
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
      result.removed.push(leftoverCopy(absRoot, rel, baseline) ?? rel);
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
  // a key naming a directory: only regular files on both sides compare. An
  // activated optional rule is registered under its active name while the
  // payload ships it as .skip, so the active file compares with the .skip.
  result.staleModifications = Object.entries(mods.modifications)
    .filter(([key]) => {
      const installed = join(absRoot, `.claude/${key}`);
      const activatedSkip = result.activated.find((entry) => entry.active === `.claude/${key}`)?.skip;
      const inPayload = join(absPayload, activatedSkip ?? `.claude/${key}`);
      if (!isRegularFile(installed) || !isRegularFile(inPayload)) return false;
      return hashBytes(readFileSync(installed)) === hashBytes(readFileSync(inPayload));
    })
    .map(([key, reason]) => ({ file: `.claude/${key}`, reason }));

  result.implicitDefaults = implicitDefaults(absRoot, absPayload);
  result.hookMigration = hookMigration(absRoot, absPayload, baseline);
  return result;
}

/**
 * One file the plugin keeps, classified against the copy the workspace
 * holds at the path it had before the plugin. The three hashes are the same
 * three an installed file is judged by — the workspace's bytes, the baseline
 * entry, the payload's bytes — only the workspace's copy is read at the old
 * path. The kinds mean what they mean in place, and a workspace without the
 * old copy has deleted it locally. A reason registered for the old path, or
 * for the new one, follows the file.
 */
function movedEntry(absRoot, absPayload, file, from, baseline, modifications) {
  const payloadHash = hashBytes(readFileSync(join(absPayload, file)));
  const entry = { file, from };
  const installed = join(absRoot, from);
  if (!existsSync(installed)) {
    entry.kind = 'deletedLocally';
  } else {
    const wsHash = hashBytes(readFileSync(installed));
    if (wsHash === payloadHash) entry.kind = 'identical';
    else if (wsHash === baseline.files[from]) entry.kind = 'updated';
    else if (payloadHash === baseline.files[from]) entry.kind = 'localOnly';
    else entry.kind = 'differs';
  }
  const reason = registeredReason(modifications, from) ?? registeredReason(modifications, file);
  if (reason !== undefined) entry.reason = reason;
  return entry;
}

/**
 * An optional rule the workspace activated: the payload's {name}.md.skip,
 * which it keeps as {name}.md. Activation changes the rule's name, not whose
 * file it is, so it is judged by the three hashes an installed file is — the
 * workspace's bytes, the baseline entry, the payload's bytes — with the
 * workspace's side read at the active path and the payload's at the .skip.
 * The kinds are the four an installed file gets, with the meanings they have
 * in place: without a baseline entry for the rule nothing tells a local edit
 * from a template change, and the rule is `differs`, as an installed file
 * with no entry is. Which entry is the rule's is activatedRuleBase's to say:
 * the .skip entry counts only under the mark of a baseline that tracks
 * activated rules, and for a pair only while the active file is exactly what
 * it records; the in-place entry of a demoted rule in any baseline. An older
 * baseline's .skip entry was recorded without a look at the active file, and
 * a marked one's says nothing of a pair's active file it does not match, so
 * under either every rule that differs from the payload is `differs` and is
 * asked about.
 *
 * A .skip installed beside the active rule (gh:309) is the workspace's to
 * delete, and all the entry says of it is what that would cost:
 * `skipAlsoInstalled`, and `skipEdited` — true when the .skip's bytes are
 * neither the payload's .skip nor the baseline's entry for the .skip path.
 * The active file is no witness that they are kept: it may hold the same
 * edit today and the template's version after an update, which leaves the
 * .skip the only copy of the edit. The kind is the active file's, whatever
 * the .skip holds. The registry speaks for each file by its own key:
 * `reason` is the active path's and `skipReason` the .skip path's, and with
 * a .skip beside the rule one registered under the .skip name is no
 * fallback for the rule — it describes the .skip, not the active file.
 * Without a .skip beside it, a reason registered for the active path
 * follows the rule; failing that, one registered for the .skip path.
 */
function activatedEntry(absRoot, absPayload, skip, active, baseline, modifications) {
  const entry = { skip, active };
  const wsHash = hashBytes(readFileSync(join(absRoot, active)));
  const payloadHash = hashBytes(readFileSync(join(absPayload, skip)));
  const stray = join(absRoot, skip);
  const pair = existsSync(stray) ? { activeHash: wsHash } : null;
  let skipEdited = false;
  if (pair !== null) {
    const kept = [payloadHash];
    if (typeof baseline?.files[skip] === 'string') kept.push(baseline.files[skip]);
    skipEdited = !kept.includes(hashBytes(readFileSync(stray)));
  }
  const baseHash = activatedRuleBase(baseline, skip, active, pair)?.hash;
  if (wsHash === payloadHash) entry.kind = 'identical';
  else if (baseHash !== undefined && wsHash === baseHash) entry.kind = 'updated';
  else if (baseHash !== undefined && payloadHash === baseHash) entry.kind = 'localOnly';
  else entry.kind = 'differs';
  if (pair !== null) {
    entry.skipAlsoInstalled = true;
    entry.skipEdited = skipEdited;
  }
  const reason = registeredReason(modifications, active)
    ?? (pair === null ? registeredReason(modifications, skip) : undefined);
  if (reason !== undefined) entry.reason = reason;
  const skipReason = pair === null ? undefined : registeredReason(modifications, skip);
  if (skipReason !== undefined) entry.skipReason = skipReason;
  return entry;
}

/**
 * The hook scripts the template shipped at the top of .claude/, by name. The
 * baseline is the record of that; a workspace that predates baselines has
 * none, and the payload's own hooks.json says which hooks are the template's.
 * A helper (`_utils.mjs`) and a test are not hooks anything registers.
 */
// The hooks the template shipped at the top of .claude/, by name, as the
// baseline records them.
function baselineHookNames(baseline) {
  return new Set(Object.keys(baseline.files)
    .filter((path) => path.startsWith('.claude/hooks/') && path.endsWith('.mjs'))
    .map((path) => path.slice('.claude/hooks/'.length, -'.mjs'.length))
    .filter((name) => !name.startsWith('_') && !name.endsWith('.test')));
}

// The hooks the plugin ships, by name, as the payload says: each script its
// hooks.json registers, and each hook its hooks module runs in-process, which
// hooks/_function-hooks.mjs lists because hooks.json no longer names them.
// The list is read as text, as the names in its FUNCTION_HOOKS array literal:
// this runs synchronously, and the file is the template's own. Empty when
// neither can be read.
function payloadHookNames(absPayload) {
  const names = new Set();
  try {
    const document = JSON.parse(readFileSync(join(absPayload, PLUGIN_ROOT, 'hooks', 'hooks.json'), 'utf8'));
    for (const groups of Object.values(isPlainObject(document?.hooks) ? document.hooks : {})) {
      for (const group of Array.isArray(groups) ? groups : []) {
        for (const hook of isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks : []) {
          const script = hook?.args?.[0];
          if (typeof script === 'string' && script.endsWith('.mjs')) {
            names.add(script.split('/').pop().slice(0, -'.mjs'.length));
          }
        }
      }
    }
  } catch {
    // no readable registration: no command hook is known to ship
  }
  try {
    const source = readFileSync(join(absPayload, PLUGIN_ROOT, 'hooks', '_function-hooks.mjs'), 'utf8');
    const list = /FUNCTION_HOOKS\s*=\s*Object\.freeze\(\[([^\]]*)\]\)/.exec(source)?.[1] ?? '';
    for (const [, name] of list.matchAll(/['"]([a-z0-9-]+)['"]/g)) names.add(name);
  } catch {
    // no list: no hook runs in the hooks module
  }
  return names;
}

function shippedHookNames(absRoot, absPayload, baseline) {
  return baseline ? baselineHookNames(baseline) : payloadHookNames(absPayload);
}

/**
 * An event's registrations, spread flat across its matcher groups: for each,
 * the group it sits in, its place in that group's `hooks` array, and the
 * entry itself. The place in this list is the index the hook migration names
 * a registration by, and the only thing --apply-hook-migration removes by.
 * A group without a `hooks` array contributes none.
 */
function eventEntries(groups) {
  const out = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    const entries = isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks : [];
    entries.forEach((hook, hookIndex) => out.push({ group, hookIndex, hook }));
  }
  return out;
}

// Every registration of a `hooks` object, each with its event and with the
// matcher of the group it sits in.
function registrations(hooks) {
  return Object.entries(isPlainObject(hooks) ? hooks : {})
    .flatMap(([event, groups]) => eventEntries(groups).map(({ group, hook }) => ({ event, entry: hook, matcher: group.matcher })));
}

// Two registrations are the same when their JSON is: the order of keys in a
// file is no difference.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const sameRegistration = (a, b) => canonical(a) === canonical(b);

const isRegularFileAt = (path) => {
  try { return statSync(path).isFile(); } catch { return false; }
};

/**
 * The matchers of the two groups a changed registration is reported from —
 * the workspace's and the base's — as { workspace, base }, each the group's
 * matcher or null when it has none or the group itself is absent. Undefined
 * when the two are the same, so that an entry whose difference lies
 * elsewhere carries no matcher field. Without it a registration changed only
 * in its group's matcher would show two identical entries and leave the
 * operator to guess what differs.
 */
function matcherDifference(workspaceMatcher, baseMatcher) {
  const workspace = workspaceMatcher ?? null;
  const base = baseMatcher ?? null;
  return sameRegistration(workspace, base) ? undefined : { workspace, base };
}

// One `changed` entry: the workspace's registration and what shipped, and
// the matcher difference when there is one.
function changedEntry(event, name, workspace, base, workspaceMatcher, baseMatcher) {
  const entry = { event, hook: name, workspace, base };
  const matcher = matcherDifference(workspaceMatcher, baseMatcher);
  if (matcher !== undefined) entry.matcher = matcher;
  return entry;
}

/**
 * What becomes of a workspace's hook registrations when the template's hooks
 * move into the plugin, which registers them itself.
 *
 * Each registration is named by its event and by its index among that
 * event's entries, counted across its matcher groups.
 *
 * A registration names a hook by the script it runs — the path in its
 * command, or, in the exec form where the command is the program, the
 * argument that names it — and one that names a hook the template shipped
 * goes to `retire`: left in place it would fire twice, or fail on a script
 * the move deletes.
 * With the installed version's settings.json staged as the merge base, a
 * registration is first compared with what shipped for the same event and
 * hook, in both of its parts: the entry, and the matcher of the group it
 * sits in, which says which tool calls it runs for. A changed entry —
 * another timeout, other arguments — is a decision of its own, so it goes to
 * `changed` with both sides shown rather than being retired unseen; and a
 * changed group matcher makes every shipped registration in that group
 * `changed` the same way, each beside an entry identical to its own. Where
 * the two matchers differ, the entry carries them both as
 * `matcher: { workspace, base }`; where they are the same it carries no
 * matcher field, the difference lying elsewhere. Without a base there is
 * nothing to compare with, and every registration of a shipped hook is
 * retired. A registration
 * the base holds for an event the workspace has dropped it from is `changed`
 * too, with no workspace side, as long as the hook is registered elsewhere:
 * removed from one event and left on another is a change to ask about, not a
 * switch.
 *
 * A shipped hook with no registration left was switched off on purpose. The
 * plugin would run it again, so its name goes to `disable`. Two things keep
 * that from overreaching. Something must say the workspace's version shipped
 * the hook — the baseline, or with no baseline its old script on disk — or a
 * hook added later would be switched off for never having been on. And the
 * names are filled only in a pass that has a registration to act on, retired
 * or changed: a pass with neither is either a workspace that dropped them all
 * before the update or one this migration has already run on, and nothing on
 * disk tells the two apart. Applying the mode twice must not retire a hook
 * once and switch it off the second time. A changed registration is resolved
 * in the same run, by either answer, and a kept one no longer reads as the
 * template's, so a later pass never sees it — which is what lets a pass
 * that is all changes still name the hooks removed before the update.
 *
 * `askAllOff` is the one question the lists cannot carry. When no shipped
 * hook is registered and none is to be disabled, the legacy scripts still
 * being installed says the move has not happened yet and the plugin is about
 * to run every hook the workspace had switched off; the operator is asked
 * whether to keep them all off. It is false once anything is to be retired,
 * changed or disabled, and once the legacy scripts are gone. A run of the
 * migration that precedes the move leaves the same state behind — nothing
 * registered, scripts in place — so it is false once the migration has run,
 * which workspace.disabledHooks being an array says: every run writes it.
 *
 * A registration naming anything else is the workspace's own and goes to
 * `keep`. Nothing here is written: --apply-hook-migration acts on the lists.
 */
function hookMigration(absRoot, absPayload, baseline) {
  const migration = { retire: [], disable: [], changed: [], keep: [], askAllOff: false };
  const shipped = shippedHookNames(absRoot, absPayload, baseline);
  if (shipped.size === 0) return migration; // nothing was ever registered at the top of .claude/

  // A settings.json without a `hooks` key registers nothing — which is
  // itself a fact about every shipped hook, so the lists are still built.
  let wsHooks;
  try {
    const settings = JSON.parse(readFileSync(join(absRoot, '.claude', 'settings.json'), 'utf8'));
    wsHooks = isPlainObject(settings?.hooks) ? settings.hooks : {};
  } catch {
    return migration; // no settings.json, or one that does not parse: the config entry says so
  }

  // What the installed version registered, when --upgrade could stage it.
  let baseHooks = null;
  try {
    const base = JSON.parse(readFileSync(join(absPayload, '.template-base', '.claude', 'settings.json'), 'utf8'));
    if (isPlainObject(base?.hooks)) baseHooks = base.hooks;
  } catch {
    baseHooks = null; // offline, or nothing staged: no comparison is possible
  }
  const baseByKey = new Map();
  for (const { event, entry, matcher } of registrations(baseHooks)) {
    const name = hookNameFromCommand(entry);
    if (name === null) continue;
    const key = `${event}\u0000${name}`;
    if (!baseByKey.has(key)) baseByKey.set(key, []);
    baseByKey.get(key).push({ entry, matcher });
  }

  // The workspace's own registrations.
  const present = [];
  for (const [event, groups] of Object.entries(wsHooks)) {
    eventEntries(groups).forEach(({ group, hook }, index) => {
      if (!isPlainObject(hook)) return;
      const name = hookNameFromCommand(hook);
      if (name === null || !shipped.has(name)) {
        migration.keep.push({ event, index });
        return;
      }
      present.push({ event, name });
      const baseHere = baseByKey.get(`${event}\u0000${name}`) ?? [];
      // With no base there is nothing to compare with. With one, a
      // registration is what shipped only when both of its parts are: the
      // entry, and the matcher of the group around it. The group is what
      // says which tool calls its hooks run for, so a matcher the workspace
      // changed makes every shipped registration in the group a change. The
      // entry reported beside it is then identical to the workspace's; the
      // difference is in the group, which the skill reads back.
      const asShipped = baseHooks === null || baseHere.some(
        ({ entry, matcher }) => sameRegistration(entry, hook) && sameRegistration(matcher, group.matcher),
      );
      if (asShipped) {
        migration.retire.push({ event, index, hook: name });
      } else {
        migration.changed.push(changedEntry(event, name, hook, baseHere[0]?.entry ?? null, group.matcher, baseHere[0]?.matcher));
      }
    });
  }

  // What the base registered for an event the workspace dropped the hook from.
  if (baseHooks !== null) {
    for (const { event, entry, matcher } of registrations(baseHooks)) {
      const name = hookNameFromCommand(entry);
      if (name === null || !shipped.has(name)) continue;
      if (present.some((p) => p.event === event && p.name === name)) continue;
      if (present.some((p) => p.name === name)) {
        migration.changed.push(changedEntry(event, name, null, entry, undefined, matcher));
      }
    }
  }

  // A hook with no registration left was switched off on purpose — but only
  // in a pass that still has a registration to act on, retired or changed.
  // A pass with neither is one of two things: this migration has already
  // run here, or the update has nothing to switch. The first is the one to
  // guard against. After a run the retired registrations are gone, and
  // nothing on disk tells a hook retired then from one the operator removed
  // before the update. A changed registration is resolved in the same run —
  // taken by the plugin, or kept as the workspace's own and pointed at the
  // plugin's copy of the script, which no longer reads as the template's — so
  // a later pass never sees it. Counting it is what lets a pass that is all
  // changes still name the hooks removed before the update.
  if (migration.retire.length + migration.changed.length > 0) {
    for (const name of [...shipped].sort()) {
      if (present.some((p) => p.name === name)) continue;
      // With no baseline the old script is the only record that the
      // workspace's version shipped the hook at all.
      if (baseline === null && !isRegularFileAt(join(absRoot, '.claude', 'hooks', `${name}.mjs`))) continue;
      migration.disable.push(name);
    }
  }

  // The all-off question. No shipped hook is registered, none is named to be
  // disabled, and the legacy scripts are still installed — the move has not
  // happened yet. The plugin would otherwise start running every hook this
  // workspace switched off before the update, with nothing to stop it. A run
  // of this migration that precedes the move leaves the same state behind,
  // so the list it writes in workspace.json puts the question off.
  migration.askAllOff = migration.retire.length === 0
    && migration.changed.length === 0
    && migration.disable.length === 0
    && !disabledHooksListed(absRoot)
    && [...shipped].some((name) => isRegularFileAt(join(absRoot, '.claude', 'hooks', `${name}.mjs`)));
  return migration;
}

// Whether workspace.json carries workspace.disabledHooks as an array — the
// mark of a hook migration already applied, since every run leaves that list
// and nothing else writes the key.
function disabledHooksListed(absRoot) {
  try {
    return Array.isArray(JSON.parse(readFileSync(join(absRoot, 'workspace.json'), 'utf8'))?.workspace?.disabledHooks);
  } catch {
    return false;
  }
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
  // A registration may spell the path with backslashes (`.claude\hooks\x.mjs`,
  // `\\` once serialized), so separators are made `/` before matching the
  // `/`-spelled removed path (gh:233).
  const mentions = (value, rel) => JSON.stringify(value).replace(/\\\\/g, '/').includes(rel);
  for (let i = 0; i < result.removed.length; i++) {
    const rel = result.removed[i];
    if (typeof rel !== 'string' || !rel.startsWith('.claude/hooks/')) continue;
    const referencedBy = [];
    for (const arr of settings.arrays) {
      if (arr.path.startsWith('hooks/') && arr.workspaceOnly.some((el) => mentions(el, rel))) {
        referencedBy.push(`settings.json ${arr.path.split('/').join('.')}`);
      }
    }
    for (const path of settings.workspaceOnly) {
      if (!path.startsWith('hooks/')) continue;
      const event = wsHooks && wsHooks[path.split('/')[1]];
      if (event !== undefined && mentions(event, rel)) {
        referencedBy.push(`settings.json ${path.split('/').join('.')}`);
      }
    }
    if (referencedBy.length > 0) {
      result.removed[i] = { file: rel, referencedBy };
    }
  }
}

/**
 * How to report a file that is still at a pre-plugin path while its plugin
 * path is already installed — or null when that is not the state of things:
 * the path has no plugin counterpart, the baseline does not record it, or
 * the plugin path is not there.
 *
 * It is the state a crash leaves between writing a file's plugin path and
 * deleting its old copy. A plain removal would let a batch-confirmed cleanup
 * delete it unseen, and the copy may hold a local edit the move has not
 * carried over yet. So it is reported as { file, movedTo, edited }: the
 * path it was moving to, and whether its bytes exist nowhere else — true
 * when they differ both from what the baseline records for the file and
 * from the installed plugin copy. A copy that equals either one is already
 * safe to lose.
 */
function leftoverCopy(absRoot, rel, baseline) {
  const movedTo = pluginPath(rel);
  if (movedTo === null || typeof baseline?.files[rel] !== 'string') return null;
  const installed = join(absRoot, movedTo);
  if (!isRegularFileAt(installed)) return null;
  const hash = hashBytes(readFileSync(join(absRoot, rel)));
  const keptElsewhere = hash === baseline.files[rel] || hash === hashBytes(readFileSync(installed));
  return { file: rel, movedTo, edited: !keptElsewhere };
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
// template stopped shipping it. Four things have reached that point. The
// config include, because the SessionStart hook now supplies its summary
// (gh:196). Two Quick Reference bullets: the one that placed all work in
// session worktrees, because new work is a task, and the first wording of the
// one on where Ulysses commands come from, because it sent a reader to plain
// "folder trust" where only the workspace folder's own trust loads the plugin
// (gh:267). And the session lifecycle's own lines — its two skill-list
// entries, the bullet describing a session's folder, and the compaction line
// that named its tracker — because that lifecycle is removed: kept, they
// would advertise a skill that no longer exists and a layout nothing writes
// to.
const RETIRED_INCLUDES = ['workspace.json'];
// Retired only where its target is absent, and only once this payload no
// longer ships the line: the code map (gh:235), and the old canonical (gh:315).
//
// The code map: the template stopped shipping `@CODEBASE.md`;
// codebase-map.mjs --write adds it beside the map it writes. A workspace that
// has the map keeps the line as its own. One that does not would carry an
// include of nothing, so the line is dropped and named like any retired
// include.
//
// The old canonical: the builder writes `.claude/rules/canonical.md`, a rule
// that loads on its own, and deletes `workspace-context/canonical.md`. Until
// it does, that file is what loads canonical in this workspace, so its line
// stays. Dropped ahead of the builder, the line would leave a workspace with
// no canonical until /workspace-update's post-update step rebuilt the
// catalogs — and for good on an update that declines or skips that step. Once
// the file is gone the line includes nothing, and it is dropped and named the
// same way as the code map's.
const RETIRED_WHEN_ABSENT = ['CODEBASE.md', LEGACY_CANONICAL_PATH];
// Retired word for word: two Quick Reference bullets the template reworded.
// Plain prose that the template rewords would otherwise be kept in its old
// wording from the end of the section, in every workspace that upgrades. The
// first placed all work in session worktrees, and contradicts its replacement.
// The second, on where Ulysses commands come from, told a reader whose
// `/start-work` is unknown to check "folder trust": under a parent folder's
// trust the workspace does count as trusted and the plugin still does not
// load, so only the line that replaced it is true (gh:267).
const RETIRED_LINES = [
  '- This root is the launcher — all work happens in workspace worktrees at `work-sessions/{name}/workspace/`',
  '- Ulysses commands come from the plugin at `.claude/skills/ulysses/`. If `/start-work` is unknown, see `claude plugin list`: folder trust, Claude Code ≥ 2.1.331, org policy. Not on ACP hosts (Zed).',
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
function stripRetired(currentText, nextText, absRoot) {
  const droppedIncludes = [];
  const droppedLines = [];
  let stripped = currentText;
  const absent = RETIRED_WHEN_ABSENT.filter((name) => !existsSync(resolve(absRoot, name)));
  for (const name of [...RETIRED_INCLUDES, ...absent]) {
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

// ---------- applying the move ----------

// A JSON file that must be an object, or an error naming it.
function readJsonObject(path, what) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${what} cannot be read (${err.message})`);
  }
  if (!isPlainObject(parsed)) throw new Error(`${what} does not hold a JSON object`);
  return parsed;
}

/**
 * A JSON file's new text, written in the line endings the file already has:
 * a CRLF file stays one, as a moved file does, and a file that is new, or
 * LF, takes the text as it is.
 */
function writeJsonText(path, text) {
  const bytes = Buffer.from(text, 'utf8');
  writeFileSync(path, existsSync(path) ? inTheLineEndingsOf(bytes, readFileSync(path)) : bytes);
}

// The registry file's document — an object, or an error naming the file —
// or null when the workspace has none.
function readRegistry(absRoot) {
  const path = join(absRoot, TEMPLATE_MODIFICATIONS_PATH);
  return existsSync(path) ? readJsonObject(path, TEMPLATE_MODIFICATIONS_PATH) : null;
}

/**
 * Rewrite the registry file's keys to the paths its files moved to, and
 * return { rewritten, localFilesHits }. The file is written only when a key
 * changed or a claim is new, and nothing else in it is touched. localFiles
 * is never rewritten, in the file or in workspace.json's legacy keys, but an
 * entry from either that matched a moved path is reported, because from now
 * on it excludes nothing.
 *
 * A registry whose localFiles is not an array of strings is refused whenever
 * the file would be written. A list that is not a list cannot be added to or
 * carried over, only replaced, and the value it holds would be lost; a run
 * that would not write the file leaves it as it is. `document` is the file as
 * readRegistry parsed it — a registry that does not parse is refused there,
 * before anything else is judged.
 */
function followRegistry(absRoot, movedFrom, claims, document) {
  const path = join(absRoot, TEMPLATE_MODIFICATIONS_PATH);
  const hitsOf = (localFiles) => rewriteRegistryKeys(
    { localFiles, modifications: {} },
    { movedFrom },
  ).localFilesHits;
  const fromLegacyKeys = hitsOf(readTemplateModifications(absRoot).localFiles);
  if (document === null && claims.length === 0) return { rewritten: [], localFilesHits: fromLegacyKeys };

  const file = document === null ? {} : document;
  const listed = file.localFiles;
  const localFiles = Array.isArray(listed) ? listed : [];
  const { registry, rewritten, localFilesHits } = rewriteRegistryKeys({
    localFiles,
    modifications: isPlainObject(file.modifications) ? file.modifications : {},
  }, { movedFrom });
  // A skill kept at its old path as a project skill is the workspace's own
  // from now on. Claiming its folder is what keeps a later update from
  // offering it as a removal. The registry's list is the same array as the
  // file's, so what the file held is counted before the claims go in.
  const claimed = new Set(localFiles);
  for (const claim of claims) claimed.add(claim);
  if (rewritten.length > 0 || claimed.size !== localFiles.length) {
    if (listed !== undefined && !(Array.isArray(listed) && listed.every((entry) => typeof entry === 'string'))) {
      throw new Error(`${TEMPLATE_MODIFICATIONS_PATH} would be rewritten, but its localFiles is not an array of strings — fix the JSON and run the command again; the value is kept as it is and nothing was written`);
    }
    // Only the keys the file knows: a registry created for a claim alone is
    // no place to announce an empty modifications map.
    const hasModifications = isPlainObject(file.modifications);
    writeJsonText(path, JSON.stringify({
      ...file,
      localFiles: [...claimed],
      ...(hasModifications ? { modifications: registry.modifications } : {}),
    }, null, 2) + '\n');
  }
  return { rewritten, localFilesHits: [...new Set([...localFilesHits, ...fromLegacyKeys])] };
}

// The skill a moved entry belongs to, when it is one: the first folder under
// the plugin's skills/.
function movedSkillOf(entry) {
  const match = /^\.claude\/skills\/ulysses\/skills\/([^/]+)\//.exec(entry.file);
  return match === null ? null : match[1];
}

// Every file under `dir` ending in `ext`, below folders of any depth; none
// when the folder is absent.
function filesBelow(dir, ext, prefix = '') {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = `${prefix}${entry.name}`;
    if (entry.isDirectory()) out.push(...filesBelow(join(dir, entry.name), ext, `${rel}/`));
    else if (entry.isFile() && entry.name.endsWith(ext)) out.push(rel);
  }
  return out;
}

/**
 * The payload's text in the line endings of the copy it replaces. A Windows
 * checkout stores CRLF where the payload ships LF; writing the payload's
 * bytes as they are would turn every moved file into an LF file and show the
 * whole file as changed to git. So where the old copy is CRLF text, the
 * text goes out in CRLF. Anything else — an LF checkout, a binary file on
 * either side — takes the payload's bytes untouched.
 */
function inTheLineEndingsOf(bytes, replaced) {
  if (!isCrlfText(replaced) || bytes.includes(0)) return bytes;
  return Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'), 'latin1');
}

/**
 * Carry out the move. Each moved entry of a batch kind is written at its
 * plugin path — the payload's bytes for identical and updated, in the line
 * endings of the copy replaced; the workspace's own for localOnly — and then
 * its old copy is deleted and the folder that leaves empty pruned. An empty
 * legacy folder is what an update must not leave behind: the audit counts it,
 * and nothing reads it. A folder that still holds anything stays, so a script
 * or a skill of the workspace's own keeps its place. The kinds that are the
 * operator's to decide, differs and deletedLocally, are not touched and are
 * listed as skipped.
 *
 * `shadows` names skills the operator keeps at their old path as project
 * skills, each owning its bare command. For those the plugin still gets
 * every file, from the payload, whatever the entry's kind; no old copy is
 * deleted; the old locations in the legacy folder's markdown are rewritten to
 * where the machinery is now; and the folder is claimed in the registry, so
 * it is the workspace's own from then on. A shadow is a skill this pass is
 * moving — it has files in `moved` — or one an earlier run already kept, its
 * folder claimed. Anything else in the list is refused before anything is
 * written: `ulysses`, which is the plugin the move installs; a skill of the
 * workspace's own, which sits where a shadow would keep it but was never
 * moving; or a name that is no skill here.
 *
 * Only a reference to a file the plugin holds is rewritten. What the plugin
 * holds is read from the payload, by where each file sat before the plugin: a
 * file that differs on both sides is still at its old path when this runs and
 * lands in the plugin whatever the operator decides, and a script or an agent
 * of the workspace's own never moves, so the reference to it is still right.
 *
 * The registry is settled before the first file moves, so its refusal
 * leaves the workspace exactly as it was.
 */
function applyMoves({ root, payload, baseline, shadows = [] }) {
  const absRoot = resolve(root);
  const absPayload = resolve(payload ?? join(absRoot, '.workspace-update'));
  const { moved } = classifyUpdate({ root: absRoot, payload: absPayload, baseline });
  const registryFile = readRegistry(absRoot);

  const moving = new Set(moved.map(movedSkillOf));
  const claimed = readTemplateModifications(absRoot).localFiles;
  for (const name of shadows) {
    if (name === 'ulysses') {
      throw new Error(`--shadow cannot name ulysses: that folder is the plugin the move installs — nothing was written`);
    }
    if (!moving.has(name) && !claimed.includes(`skills/${name}/**`)) {
      throw new Error(`--shadow names no skill this update moves, or an earlier run kept: ${name} — nothing was written`);
    }
  }
  const claims = shadows.map((name) => `skills/${name}/**`);
  const registry = followRegistry(absRoot, moved.map((entry) => entry.from), claims, registryFile);

  const kept = [];
  const applied = [];
  const skipped = [];
  for (const entry of moved) {
    const skill = shadows.length > 0 ? movedSkillOf(entry) : null;
    if (skill !== null && shadows.includes(skill)) {
      // The plugin's copy, as the payload has it. Nothing replaces, so the
      // checkout's line endings are not in play.
      const target = join(absRoot, entry.file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(join(absPayload, entry.file)));
      kept.push({ skill, ...entry });
      continue;
    }
    if (entry.kind === 'differs' || entry.kind === 'deletedLocally') {
      skipped.push(entry);
      continue;
    }
    const oldCopy = join(absRoot, entry.from);
    const oldBytes = readFileSync(oldCopy);
    // A local edit moves in the workspace's bytes, exactly as they are on
    // disk. A file taken from the payload keeps the checkout's line endings.
    const bytes = entry.kind === 'localOnly'
      ? oldBytes
      : inTheLineEndingsOf(readFileSync(join(absPayload, entry.file)), oldBytes);
    const target = join(absRoot, entry.file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    rmSync(oldCopy);
    pruneEmptyFolders(absRoot, entry.from);
    applied.push(entry);
  }
  // A markdown file is written only when a reference was followed. What the
  // plugin holds is the payload's tree, by where each file sat before it.
  const held = shadows.length === 0 ? null
    : new Set([...walkFiles(absPayload)].map(legacyPath).filter((legacy) => legacy !== null));
  for (const name of shadows) {
    const legacyDir = join(absRoot, '.claude', 'skills', name);
    for (const rel of filesBelow(legacyDir, '.md')) {
      const file = join(legacyDir, rel);
      const text = readFileSync(file, 'utf8');
      const rewrittenText = rewriteLegacyPaths(text, held);
      if (rewrittenText !== text) writeFileSync(file, rewrittenText);
    }
  }
  const shadowed = [...new Set(kept.map((entry) => entry.skill))].map((skill) => ({
    skill,
    files: kept.filter((entry) => entry.skill === skill).map(({ skill: _skill, ...entry }) => entry),
  }));
  return { moved: applied, skipped, shadows: shadowed, registry };
}

/**
 * Take the retired registrations out of a settings.json `hooks` object, in
 * place, and return whether any event is left, so the caller can drop the
 * key when none is. An entry is found by the place the migration names it
 * by: its index among its event's entries, across the event's matcher
 * groups. A group left with no entry goes, then an event left with no group.
 */
function retireRegistrations(hooks, retire) {
  const byEvent = new Map();
  for (const { event, index } of retire) {
    if (!byEvent.has(event)) byEvent.set(event, []);
    byEvent.get(event).push(index);
  }
  for (const [event, indexes] of byEvent) {
    const entries = eventEntries(hooks[event]);
    // From the last back, so an earlier entry keeps the place it was found at.
    for (const index of indexes.slice().sort((a, b) => b - a)) {
      const found = entries[index];
      if (found === undefined) continue;
      found.group.hooks.splice(found.hookIndex, 1);
    }
    const groups = hooks[event].filter((group) => !(isPlainObject(group) && Array.isArray(group.hooks)) || group.hooks.length > 0);
    if (groups.length === 0) delete hooks[event];
    else hooks[event] = groups;
  }
  return Object.keys(hooks).length > 0;
}

/**
 * The hooks the update switches off, added to workspace.json's
 * workspace.disabledHooks after the entries already there and none twice.
 * Returns the config to write, or null when the list already stands as it
 * should.
 *
 * Every run of the hook migration leaves the list there, empty when nothing
 * is to be disabled. No template wrote the key before the plugin, so a list
 * says the migration has run — which is what keeps a later pass from asking
 * the all-off question. A value of another kind cannot be added to, and is
 * refused rather than replaced.
 */
function withDisabledHooks(absRoot, disable) {
  let config;
  try {
    config = JSON.parse(readFileSync(join(absRoot, 'workspace.json'), 'utf8'));
  } catch (err) {
    throw new Error(`the hooks to disable cannot be recorded: workspace.json cannot be read (${err.message}) — fix it before applying the hook migration; nothing was written`);
  }
  if (!isPlainObject(config)) {
    throw new Error('the hooks to disable cannot be recorded: workspace.json does not hold a JSON object — fix it before applying the hook migration; nothing was written');
  }
  const workspace = isPlainObject(config.workspace) ? config.workspace : {};
  const listed = workspace.disabledHooks;
  if (listed !== undefined && !Array.isArray(listed)) {
    throw new Error('the hooks to disable cannot be recorded: workspace.disabledHooks is not an array — fix it before applying the hook migration; nothing was written');
  }
  const entries = listed ?? [];
  const missing = disable.filter((name) => !entries.includes(name));
  if (Array.isArray(listed) && missing.length === 0) return null;
  return { ...config, workspace: { ...workspace, disabledHooks: [...entries, ...missing] } };
}

/**
 * Carry out the hook migration, with the operator's answers to its changed
 * registrations.
 *
 * The retired registrations come out of .claude/settings.json — the user's own
 * registrations stay, and the hooks key goes once no registration is left —
 * and the hooks to disable are recorded in workspace.json.
 *
 * A changed registration gets one of two answers, passed in so the engine
 * applies it rather than the operator's hand:
 *
 *   --plugin-hooks 'Event/hook,…' — the plugin's registration is taken. Every
 *       registration of that hook on that event is retired like the others.
 *   --keep-hooks 'hook,…' — the workspace's own registration is kept. Every
 *       registration of that hook, on whichever event, stays as it was
 *       written: the path of its script alone is followed to the plugin's
 *       copy, and the command around it — what comes before the path, the
 *       arguments after it — the timeout, the status message and the group's
 *       matcher are not touched. The hook's name is added to
 *       workspace.disabledHooks, since the plugin's copy must not fire too.
 *
 * Keeping works by hook name, so it covers every event the hook is
 * registered on, and where the two answers meet on one hook, keeping wins.
 *
 * --all-hooks-off records every hook the plugin registers in
 * workspace.disabledHooks: the answer for a workspace that registers none of
 * them and wants it to stay that way.
 *
 * The answers are checked before anything is read or written, and a run
 * that fails a check exits 1 having written nothing:
 *
 *   - a name in --keep-hooks that is no shipped hook, or a pair in
 *     --plugin-hooks that is no changed registration of this pass;
 *   - a changed registration that neither option names. The retirements must
 *     not go ahead of that decision: left in place while the others were
 *     retired, the registration would read as changed in a later run, and
 *     that run — finding registrations to act on and the other hooks gone —
 *     would take the ones just retired for hooks the workspace switched off,
 *     and disable them.
 *
 * Both files are worked out before either is written, so a refusal of one
 * leaves the other as it was; and the disable list is written before the
 * retirements, an order a crash cannot turn into a wrong state — provided
 * the second run carries the same answers, which it must, since the changed
 * registration is still there for it to answer.
 */
function applyHookMigration({ root, payload, baseline, pluginHooks = [], keepHooks = [], allHooksOff = false }) {
  const absRoot = resolve(root);
  const absPayload = resolve(payload ?? join(absRoot, '.workspace-update'));
  const { hookMigration } = classifyUpdate({ root: absRoot, payload: absPayload, baseline });

  // A name is kept if it is on the list at all; the order of the list is no
  // part of the answer.
  const keep = [...new Set(keepHooks)];
  const pluginKeys = new Set(pluginHooks);
  const pairOf = (entry) => `${entry.event}/${entry.hook}`;
  const answered = (entry) => pluginKeys.has(pairOf(entry)) || keep.includes(entry.hook);

  let allOff = [];
  if (allHooksOff) {
    if (hookMigration.retire.length + hookMigration.changed.length > 0) {
      throw new Error('--all-hooks-off is for a workspace that registers none of the shipped hooks — answer the changed registrations with --plugin-hooks or --keep-hooks instead; nothing was written');
    }
    const registered = payloadHookNames(absPayload);
    allOff = [...(registered.size > 0 ? registered : shippedHookNames(absRoot, absPayload, baseline))].sort();
  } else {
    // The answers, checked against what this pass knows.
    const shipped = shippedHookNames(absRoot, absPayload, resolveBaseline({ root: absRoot, payload: absPayload, baseline }).baseline);
    const unknownHook = keep.find((name) => !shipped.has(name));
    if (unknownHook !== undefined) {
      throw new Error(`--keep-hooks names no shipped hook: "${unknownHook}" — give the hook names the changed registrations report; nothing was written`);
    }
    const unknownPair = [...pluginKeys].find((key) => !hookMigration.changed.some((entry) => pairOf(entry) === key));
    if (unknownPair !== undefined) {
      throw new Error(`--plugin-hooks names no changed registration in this pass: "${unknownPair}" — give the Event/hook pairs the changed registrations report; nothing was written`);
    }
    const unanswered = hookMigration.changed.filter((entry) => !answered(entry));
    if (unanswered.length > 0) {
      throw new Error(`${unanswered.length} changed hook registration${unanswered.length === 1 ? ' has' : 's have'} no answer — nothing was written. Answer each with --plugin-hooks 'Event/hook' or --keep-hooks 'hook': ${unanswered.map(pairOf).join(', ')}`);
    }
  }

  // Which registrations come out. A registration is found by the place the
  // classifier names it by: its index among its event's entries, across the
  // event's matcher groups. Only a `hooks` object can have held one.
  const settingsPath = join(absRoot, '.claude/settings.json');
  let settings = null;
  let retiring = [];
  if (hookMigration.retire.length > 0 || pluginKeys.size > 0 || keep.length > 0) {
    settings = readJsonObject(settingsPath, '.claude/settings.json');
    const hooks = isPlainObject(settings.hooks) ? settings.hooks : {};
    const orderOf = Object.fromEntries(Object.keys(hooks).map((event, i) => [event, i]));
    retiring = hookMigration.retire.filter(({ hook }) => !keep.includes(hook));
    for (const key of pluginKeys) {
      const slash = key.indexOf('/');
      const event = key.slice(0, slash);
      const hook = key.slice(slash + 1);
      // Only what the classifier called changed is this option's to retire.
      if (keep.includes(hook) || !hookMigration.changed.some((entry) => entry.event === event && entry.hook === hook)) continue;
      eventEntries(hooks[event]).forEach(({ hook: entry }, index) => {
        if (isPlainObject(entry) && hookNameFromCommand(entry) === hook) retiring.push({ event, index, hook });
      });
    }
    const seen = new Set();
    retiring = retiring
      .filter(({ event, index }) => {
        const id = `${event}\u0000${index}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .sort((a, b) => (orderOf[a.event] ?? 0) - (orderOf[b.event] ?? 0) || a.index - b.index);
    if (retiring.length > 0 && !retireRegistrations(hooks, retiring)) delete settings.hooks;
  }

  // What is kept: every registration left of a hook on the keep list, the
  // path of its script followed to the plugin's copy.
  const rewritten = [];
  if (keep.length > 0) {
    if (settings === null) settings = readJsonObject(settingsPath, '.claude/settings.json');
    const hooks = isPlainObject(settings.hooks) ? settings.hooks : {};
    for (const [event, groups] of Object.entries(hooks)) {
      eventEntries(groups).forEach(({ group, hookIndex, hook: entry }, index) => {
        const name = hookNameFromCommand(entry);
        if (name === null || !keep.includes(name)) return;
        group.hooks[hookIndex] = rewriteHookPath(entry);
        rewritten.push({ event, index, hook: name });
      });
    }
  }

  const toDisable = [...new Set([...hookMigration.disable, ...keep, ...allOff])];
  const config = withDisabledHooks(absRoot, toDisable);

  // The list goes first, and every run leaves it there — the mark that the
  // migration has run. Adding to it repeats nothing — a name already listed
  // is left as it is — so a crash between the two writes is safe to run
  // again: the second run retires what the first did not reach, and adds
  // nothing twice.
  if (config) writeJsonText(join(absRoot, 'workspace.json'), JSON.stringify(config, null, 2) + '\n');
  if (settings) writeJsonText(settingsPath, JSON.stringify(settings, null, 2) + '\n');

  // The list as it stands now, for the report.
  let disabled = [];
  if (config) disabled = config.workspace.disabledHooks;
  else {
    try {
      const current = JSON.parse(readFileSync(join(absRoot, 'workspace.json'), 'utf8'));
      if (Array.isArray(current?.workspace?.disabledHooks)) disabled = current.workspace.disabledHooks;
    } catch { /* no workspace.json: nothing is disabled */ }
  }
  return { retired: retiring, kept: rewritten, disabled };
}

/** A comma-separated list given to an option: trimmed, empty items dropped. */
function parseList(value, flag) {
  return String(value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

/** The list an option takes, or an error saying what an item must look like. */
function checkedList(value, flag, pattern, shape) {
  const items = parseList(value, flag);
  const bad = items.find((item) => !pattern.test(item));
  if (bad !== undefined) throw new Error(`${flag} takes ${shape}: "${bad}" is not one; nothing was written`);
  return items;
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
  const { stripped, droppedIncludes, droppedLines } = stripRetired(current, next, absRoot);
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
  if ((args.applyMoves || args.applyHookMigration)
    && [args.writeBaseline, args.mergeClaudeMd, args.pruneEmpty, args.applyMoves, args.applyHookMigration].filter(Boolean).length > 1) {
    throw new Error('--apply-moves and --apply-hook-migration are modes of their own: neither can be combined with another mode');
  }
  if (args.writeBaseline) {
    writeBaselineMode(args);
  } else if (args.mergeClaudeMd) {
    mergeClaudeMdMode(args);
  } else if (args.pruneEmpty) {
    pruneEmptyMode(args);
  } else if (args.applyMoves) {
    if (args.pluginHooks !== null || args.keepHooks !== null || args.allHooksOff) {
      throw new Error('--plugin-hooks, --keep-hooks and --all-hooks-off belong to --apply-hook-migration: they cannot be combined with --apply-moves');
    }
    const shadows = checkedList(args.shadow, '--shadow', /^[a-z0-9-]+$/, 'a skill name');
    process.stdout.write(JSON.stringify(applyMoves({ ...args, shadows }), null, 2) + '\n');
  } else if (args.applyHookMigration) {
    if (args.shadow !== null) throw new Error('--shadow belongs to --apply-moves: it cannot be combined with --apply-hook-migration');
    if (args.allHooksOff && (args.pluginHooks !== null || args.keepHooks !== null)) {
      throw new Error('--all-hooks-off cannot be combined with --plugin-hooks or --keep-hooks');
    }
    const pluginHooks = checkedList(args.pluginHooks, '--plugin-hooks', /^[A-Za-z][A-Za-z0-9]*\/[a-z0-9-]+$/, 'a list of Event/hook pairs');
    const keepHooks = checkedList(args.keepHooks, '--keep-hooks', /^[a-z0-9-]+$/, 'a list of hook names');
    process.stdout.write(JSON.stringify(applyHookMigration({ ...args, pluginHooks, keepHooks }), null, 2) + '\n');
  } else {
    if (args.shadow !== null || args.pluginHooks !== null || args.keepHooks !== null || args.allHooksOff) {
      throw new Error('--shadow belongs to --apply-moves, and --plugin-hooks, --keep-hooks and --all-hooks-off to --apply-hook-migration');
    }
    const result = classifyUpdate({ root: args.root, payload: args.payload, baseline: args.baseline });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  }
}

if (isMainModule(import.meta.url)) {
  try {
    if (wantsHelp(process.argv)) printUsage(import.meta.url);
    else main();
  } catch (err) {
    process.stderr.write(`classify-update: ${err.message}\n`);
    process.exit(1);
  }
}
