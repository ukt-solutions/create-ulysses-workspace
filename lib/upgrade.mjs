// lib/upgrade.mjs
import {
  existsSync, readFileSync, writeFileSync, mkdirSync, cpSync, rmSync, mkdtempSync, renameSync,
  readdirSync, statSync,
} from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { stagePayload, extractTarballEntries, fetchPackageTarball, getTemplateVersion } from './payload.mjs';
import {
  buildBaseline, RECONSTRUCTED_BASELINE_NAME, LIVE_PAIRS, INERT_PAIRS,
  readBaseline, readBaselineFile, hashBytes,
} from '../template/_claude/skills/ulysses/scripts/template-baseline.mjs';
import { channelOf, compareVersions } from '../template/_claude/skills/ulysses/lib/registry-check.mjs';

// .workspace-update/ is a transient staging area and is gitignored from
// v0.19.0 on — but workspaces upgraded from older templates may still track
// it from a previous run. A tracked payload gets committed, shared with
// teammates, and confuses /workspace-update, so surface it loudly.
function warnIfPayloadTracked(targetDir) {
  const r = spawnSync('git', ['ls-files', '.workspace-update'], {
    cwd: targetDir,
    encoding: 'utf-8',
  });
  // Not a git repo (or git unavailable) — nothing can be tracked.
  if (r.status !== 0) return;
  const tracked = (r.stdout || '').split('\n').filter(Boolean);
  if (tracked.length === 0) return;
  console.error(`  Warning: .workspace-update/ is tracked by git (${tracked.length} file(s)) — it is a transient staging area.`);
  console.error(`  Untrack it and commit:\n    git rm -r --cached .workspace-update\n    git commit -m "chore: untrack .workspace-update payload"\n`);
}

// Where the payload keeps the workspace-update skill: the template's skills
// are the Ulysses plugin's, inside its tree.
const PAYLOAD_SKILL = '.claude/skills/ulysses/skills/workspace-update';
// The two places a workspace keeps that skill. One that has the Ulysses
// plugin — a folder holding .claude-plugin/plugin.json under
// .claude/skills/ulysses/ — keeps its skills inside the plugin. One that
// does not yet has its skills directly under .claude/skills/, and gets this
// one as a project skill beside where the plugin will go.
const SKILL_IN_PLUGIN = PAYLOAD_SKILL;
const SKILL_BESIDE_PLUGIN = '.claude/skills/workspace-update';
const PLUGIN_MANIFEST = '.claude/skills/ulysses/.claude-plugin/plugin.json';

// Where the workspace keeps its workspace-update skill, relative to its root.
function workspaceUpdateSkillDir(targetDir) {
  return existsSync(join(targetDir, PLUGIN_MANIFEST)) ? SKILL_IN_PLUGIN : SKILL_BESIDE_PLUGIN;
}

// The workspace runs its INSTALLED /workspace-update once the CLI exits, and
// an older installed copy predates the flow the new payload ships — the
// assistant would improvise the update. So --upgrade installs the payload's
// copy of the skill before finishing, wherever the workspace keeps that
// skill: inside the plugin, or as a project skill beside where the plugin
// will go. Either way it lands where the session already resolves the name.
//
// The directory is REPLACED, not merged: stale files inside the old skill
// must not survive next to the new flow. Two safety properties (gh:186):
//
//   - a locally customised SKILL.md is backed up as SKILL.md.local-backup
//     before the swap. "Customised" means its hash matches neither the
//     payload's copy nor what the installed template version shipped, and a
//     baseline entry is that shipped hash — the entry for the destination's
//     own path, which is where the installed version recorded the file. The
//     entry is read from the baseline --upgrade staged inside the payload,
//     which exists only for a workspace without a usable baseline of its own;
//     every other workspace has it only in its own
//     .claude/.template-baseline.json. Where nothing records it (no baseline,
//     a corrupt one, no entry for the file), a difference from the payload is
//     backed up regardless: a needless backup costs a stray file, a skipped
//     one the operator's edits. Every hash comes from hashBytes, so a CRLF
//     checkout of an untouched skill is not a customisation.
//
//   - the new tree is copied to a sibling staging directory and swapped in
//     only once the copy succeeded — a copy that fails partway leaves the old
//     skill in place, never an empty directory.
function installWorkspaceUpdateSkill(targetDir, payloadDir, { copySkill = cpSync } = {}) {
  const src = join(payloadDir, PAYLOAD_SKILL);
  if (!existsSync(src)) return false;
  const skillRel = workspaceUpdateSkillDir(targetDir);
  const dest = join(targetDir, skillRel);
  const skillsDir = dirname(dest);

  let backup = null;
  const installedSkillMd = join(dest, 'SKILL.md');
  if (existsSync(installedSkillMd)) {
    const installedHash = hashBytes(readFileSync(installedSkillMd));
    const payloadHash = hashBytes(readFileSync(join(src, 'SKILL.md')));
    const shipped = readBaselineFile(join(payloadDir, RECONSTRUCTED_BASELINE_NAME)) ?? readBaseline(targetDir);
    const shippedHash = shipped ? shipped.files[`${skillRel}/SKILL.md`] : undefined;
    if (installedHash !== payloadHash && shippedHash !== installedHash) {
      backup = readFileSync(installedSkillMd);
    }
  }

  const incoming = join(skillsDir, '.workspace-update.incoming');
  mkdirSync(skillsDir, { recursive: true });
  rmSync(incoming, { recursive: true, force: true });
  try {
    copySkill(src, incoming, { recursive: true });
    rmSync(dest, { recursive: true, force: true });
    try {
      renameSync(incoming, dest);
    } catch {
      // rename across filesystems or onto a slow handle — a plain copy of
      // the already-verified staging tree still completes the install.
      copySkill(incoming, dest, { recursive: true });
      rmSync(incoming, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(incoming, { recursive: true, force: true });
    console.error(`  Warning: could not install the current workspace-update skill (${err.message}) — the installed copy stays.`);
    return false;
  }
  if (backup !== null) {
    writeFileSync(join(dest, 'SKILL.md.local-backup'), backup);
    console.log(`  Existing workspace-update skill was modified locally — backed up to ${skillRel}/SKILL.md.local-backup`);
  }
  return true;
}

// Where --upgrade stages the template CONTENT of the version being upgraded
// FROM, inside the payload and under live names (the paths the payload
// itself installs). template/_claude/scripts/template-merge.mjs reads it as
// the common ancestor of a `differs` file's three-way merge — keep the name
// in sync with that script's TEMPLATE_BASE_DIR.
const TEMPLATE_BASE_DIR = '.template-base';

function countFiles(dir) {
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) n += countFiles(join(dir, entry.name));
    else if (entry.isFile()) n++;
  }
  return n;
}

// Copy the verbatim-installed template roots (.claude/, .mcp.json,
// .claudeignore — via the layout pairs of the extracted tarball) into the
// payload at .template-base/. With this staged, /workspace-update merges
// each `differs` file three-way (local vs base vs template) instead of
// asking apply-or-keep on it (gh:193). Best effort: a failure mid-copy
// removes the half-written base — a partial tree must never be trusted as
// anyone's ancestor — and warns rather than failing the upgrade.
function stageTemplateBase(payloadDir, extracted, pairs, fromVersion, { copyBase = cpSync } = {}) {
  const baseDir = join(payloadDir, TEMPLATE_BASE_DIR);
  let staged = 0;
  try {
    for (const [sourceName, installedName] of pairs) {
      const src = join(extracted, sourceName);
      if (!existsSync(src)) continue;
      copyBase(src, join(baseDir, installedName), { recursive: true });
      staged += statSync(src).isFile() ? 1 : countFiles(src);
    }
  } catch (err) {
    rmSync(baseDir, { recursive: true, force: true });
    console.error(`  Warning: could not stage the merge base (${err.message}) — locally modified files will be decided per file.`);
    return;
  }
  if (staged === 0) {
    rmSync(baseDir, { recursive: true, force: true });
    console.error('  Warning: no template files to stage as a merge base — locally modified files will be decided per file.');
    return;
  }
  console.log(`  Staged the v${fromVersion} template as a merge base (${staged} files) — .workspace-update/${TEMPLATE_BASE_DIR}/`);
}

// A workspace upgraded from a pre-baseline template version has no
// .claude/.template-baseline.json, so its first /workspace-update reports
// every template change as a local edit — dozens of per-file questions
// with a handful of real edits among them. The template tree of the
// INSTALLED version still exists in exactly one place: its published npm
// tarball. Fetch it once, best effort, and stage from it INSIDE THE
// PAYLOAD, not the launcher: with a remote, /workspace-update classifies
// inside a task worktree that can only see what travels with the payload,
// and an untracked launcher baseline would dirty the launcher against the
// incoming PR. Two things ride on the one fetch:
//   - a baseline of what that version shipped (the same normalisation
//     template-baseline.mjs applies everywhere), marked "reconstructed":
//     true — classify-update.mjs falls back to the staged file
//     automatically (gh:186); and
//   - the file CONTENT itself at .template-base/, the common ancestor
//     template-merge.mjs three-way-merges `differs` files against (gh:193).
// Any failure — unknown version, offline, unparsable tarball, an IO error
// mid-staging — warns and falls back to the ask-per-file behaviour; the
// upgrade itself never fails.
async function stageInstalledTemplate(payloadDir, root, fromVersion, {
  fetchTarball = fetchPackageTarball, buildBase = buildBaseline, copyBase = cpSync,
} = {}) {
  const hasBaseline = readBaseline(root) !== null;
  if (hasBaseline) {
    console.log('  Template baseline already present — leaving it in place.');
  }
  const warnNothingStaged = (reason) => {
    if (hasBaseline) {
      console.error(`  Warning: ${reason} — no merge base staged for locally modified files.`);
      console.error('  They will be decided per file, without a three-way merge.');
    } else {
      console.error(`  Warning: ${reason} — no template baseline written.`);
      console.error('  The first /workspace-update will ask about every changed file individually.');
    }
  };

  if (typeof fromVersion !== 'string' || fromVersion === 'unknown' || fromVersion === '') {
    warnNothingStaged('workspace.json records no templateVersion');
    return;
  }
  // Progress, on stderr: the fetch blocks up to 15 s (45 s through the
  // npm-pack fallback) before its timeout — an offline operator should
  // know what the wait is for.
  console.error(`  Fetching the v${fromVersion} template as the merge base…`);
  let tarball = null;
  try {
    tarball = await fetchTarball(fromVersion);
  } catch { /* a failing fetch is the same as no fetch */ }
  if (tarball === null) {
    warnNothingStaged(`could not fetch the v${fromVersion} package tarball from npm`);
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), 'create-workspace-baseline-'));
  try {
    // npm tarballs root every file under package/; the template itself
    // ships under both layouts across versions: _claude/ and _mcp.json
    // (v0.19.0 on, same as this package) and the older live-named .claude/
    // and .mcp.json. Both staging jobs map either onto the installed names
    // through the same pairs.
    const extracted = join(tmp, 'template');
    let pairs = null;
    try {
      extractTarballEntries(tarball, extracted, { prefix: 'package/template/' });
      const candidate = existsSync(join(extracted, '_claude')) ? INERT_PAIRS : LIVE_PAIRS;
      if (candidate.some(([src]) => existsSync(join(extracted, src)))) pairs = candidate;
    } catch { /* unreadable tarball or unhashable tree — the fallback below */ }
    if (pairs === null) {
      warnNothingStaged(`the v${fromVersion} package tarball carries no readable template files`);
      return;
    }

    if (!hasBaseline) {
      // Hashing and writing the baseline is as best-effort as everything
      // downstream of the fetch: a failure warns and behaves like the
      // no-baseline path, never blocking the merge base staged below.
      try {
        const baseline = buildBase(extracted, { pairs, version: fromVersion });
        if (Object.keys(baseline.files).length === 0) {
          // The tree extracted fine but nothing in it is baselinable — say
          // so, and still stage the merge base below.
          console.error(`  Warning: the v${fromVersion} template files are not baselinable — no template baseline written.`);
          console.error('  The first /workspace-update will ask about every changed file individually.');
        } else {
          baseline.reconstructed = true;
          // Not believed about activated rules (see template-baseline.mjs).
          delete baseline.activatedRules;
          writeFileSync(
            join(payloadDir, RECONSTRUCTED_BASELINE_NAME),
            JSON.stringify(baseline, null, 2) + '\n',
          );
          console.log(`  Reconstructed template baseline for v${fromVersion} from the npm tarball (${Object.keys(baseline.files).length} files) — staged in the payload as ${RECONSTRUCTED_BASELINE_NAME}`);
        }
      } catch (err) {
        console.error(`  Warning: could not stage a template baseline for v${fromVersion} (${err.message}) — no template baseline written.`);
        console.error('  The first /workspace-update will ask about every changed file individually.');
      }
    }
    stageTemplateBase(payloadDir, extracted, pairs, fromVersion, { copyBase });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// --upgrade stages the template of the CLI version that runs it, and a
// workspace has no use for an older one: /workspace-update would be offered
// files it has already moved past. The state is easy to reach before 1.0.0,
// because a bare `npx @ulysses-ai/create-workspace` installs `latest`, which
// sits behind `beta` for whole release cycles — the older CLI, run on a
// newer workspace.
//
// True when toVersion is lower than fromVersion. Both sides have to be
// versions this scaffolder publishes (channelOf decides); an unknown or
// unparsable version on either side gives nothing to compare and never
// blocks.
export function checkDowngrade(fromVersion, toVersion) {
  if (!channelOf(fromVersion) || !channelOf(toVersion)) return false;
  return compareVersions(toVersion, fromVersion) < 0;
}

// The refusal names both versions, the command that runs a template at or
// above the workspace's, and the flag that stages the older one anyway. A
// pre-release channel doubles as the dist-tag its releases publish under, so
// a beta workspace is pointed at `@beta` — never at `@latest`, the tag that
// led to the downgrade.
function refuseDowngrade(fromVersion, toVersion) {
  const channel = channelOf(fromVersion);
  console.error('  Error: refusing to stage an older template.');
  console.error(`  This CLI ships template v${toVersion}; the workspace is on v${fromVersion}.`);
  console.error("  Run a version at or above the workspace's instead:");
  console.error(`    npx @ulysses-ai/create-workspace@${fromVersion} --upgrade`);
  if (channel !== 'stable') {
    console.error(`  or the newest ${channel}:`);
    console.error(`    npx @ulysses-ai/create-workspace@${channel} --upgrade`);
  }
  console.error('  To stage the older template anyway, re-run with --allow-downgrade.\n');
  process.exit(1);
}

// The oldest template a direct upgrade still migrates (gh:189). The
// migrators for earlier layouts — v0.10's in-worktree sessions and v0.15's
// rename of shared-context/ to workspace-context/ — left the package after
// BRIDGE_VERSION, the last release that carries them. A workspace older
// than OLDEST_DIRECT_UPGRADE upgrades in two hops: to the bridge first,
// then to this version.
export const OLDEST_DIRECT_UPGRADE = '0.15.0-beta.0';
export const BRIDGE_VERSION = '0.31.0-beta.0';

// True when fromVersion predates OLDEST_DIRECT_UPGRADE. An unknown or
// unparsable version gives nothing to compare and never blocks.
export function checkTooOld(fromVersion) {
  if (!channelOf(fromVersion)) return false;
  return compareVersions(fromVersion, OLDEST_DIRECT_UPGRADE) < 0;
}

function refuseTooOld(fromVersion) {
  console.error('  Error: this workspace is too old to upgrade directly.');
  console.error(`  It is on template v${fromVersion}; this CLI upgrades from v${OLDEST_DIRECT_UPGRADE} on.`);
  console.error(`  Upgrade to v${BRIDGE_VERSION} first, which still carries the older migrations:`);
  console.error(`    npx @ulysses-ai/create-workspace@${BRIDGE_VERSION} --upgrade`);
  console.error('  then run /workspace-update, merge it, and run this upgrade again.\n');
  process.exit(1);
}

export async function upgradeWorkspace(targetDir, opts = {}) {
  const workspaceJsonPath = join(targetDir, 'workspace.json');

  console.log(`\n  @ulysses-ai/create-workspace v${getTemplateVersion()} --upgrade`);
  console.log(`  Target: ${targetDir}\n`);

  // Verify workspace exists and is initialized
  if (!existsSync(workspaceJsonPath)) {
    console.error(`  Error: No workspace.json found at ${targetDir}.`);
    console.error(`  Run with --init instead:\n    npx @ulysses-ai/create-workspace@beta --init ${targetDir}\n`);
    process.exit(1);
  }

  const config = JSON.parse(readFileSync(workspaceJsonPath, 'utf-8'));
  const initialized = config.workspace?.initialized || config.workspace?.templateVersion;
  if (!initialized) {
    console.error(`  Error: Workspace not initialized.`);
    console.error(`  Run with --init instead:\n    npx @ulysses-ai/create-workspace@beta --init ${targetDir}\n`);
    process.exit(1);
  }

  const fromVersion = config.workspace?.templateVersion || 'unknown';
  const toVersion = getTemplateVersion();

  // Ahead of every write: a refused downgrade must not leave a payload for
  // the workspace-update-check hook to pick up.
  if (!opts.allowDowngrade && checkDowngrade(fromVersion, toVersion)) {
    refuseDowngrade(fromVersion, toVersion);
  }
  if (checkTooOld(fromVersion)) {
    refuseTooOld(fromVersion);
  }

  warnIfPayloadTracked(targetDir);

  // Stage the payload first: the reconstructed baseline and the merge base
  // are staged INSIDE it.
  const { payloadDir } = stagePayload(targetDir, { action: 'upgrade', fromVersion });

  // A workspace older than the baseline's introduction has no baseline —
  // and a corrupt one is as good as none (readBaseline parses it). In
  // either case stage what the installed version shipped into the payload:
  // a reconstructed baseline so the update can tell template changes from
  // local edits (gh:186), and the merge base so it can merge locally edited
  // files three-way instead of asking apply-or-keep (gh:193).
  await stageInstalledTemplate(payloadDir, targetDir, fromVersion, opts);

  // Install the current /workspace-update skill — the workspace runs its
  // installed copy next, and the old one does not know this payload's flow.
  if (installWorkspaceUpdateSkill(targetDir, payloadDir, opts)) {
    console.log(`  Installed the current workspace-update skill (${workspaceUpdateSkillDir(targetDir)})`);
  }

  if (fromVersion === toVersion) {
    console.log(`  Workspace is already on template v${toVersion}.`);
    console.log(`  Payload staged anyway — run /workspace-update to verify integrity.`);
  } else {
    console.log(`  Staged template payload (v${fromVersion} → v${toVersion})`);
  }

  // A session that is already open holds the skills it loaded at its start,
  // so its /workspace-update is the previous release's (gh:239). The payload's
  // own copy is the procedure; a reload, or a new session, loads it.
  console.log(`  Template payload staged. Next, in Claude Code: run /reload-plugins in a
  session that was already open (or start a new one), then /workspace-update.
`);
}
