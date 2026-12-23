#!/usr/bin/env node
// Test for init.mjs (--init scaffolding)
// Run: node lib/init.test.mjs
//
// --init stages the template payload and installs the Ulysses plugin from it
// as one unit: the skills, agents, hooks, scripts and lib the template ships,
// under .claude/skills/ulysses/, where a folder holding
// .claude-plugin/plugin.json loads as a Claude Code plugin. It must also
// leave a template baseline behind: the sha256 of every verbatim payload
// file, so the first /workspace-update classifies three ways instead of
// treating every template change as a local edit (gh:183). And it must create
// the canonical directory at workspace-context/shared/locked/ — the path
// build-workspace-context.mjs reads — and not workspace-context/locked/,
// which nothing reads. And its closing message must say that the plugin loads
// only under the workspace folder's own trust (gh:267): under a parent
// folder's trust, with no record of its own, a workspace gets no dialog and
// none of the plugin, so nothing inside it can report that.
import { initWorkspace } from './init.mjs';
import { PLUGIN_TRUST_NOTE } from './plugin-trust.mjs';
import { hashBytes } from '../template/_claude/skills/ulysses/scripts/template-baseline.mjs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

let failed = 0;
let passed = 0;
function check(label, ok) {
  if (ok) { passed++; } else {
    failed++;
    console.error(`  FAIL: ${label}`);
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const pkgVersion = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version;
const templatePlugin = join(here, '..', 'template', '_claude', 'skills', 'ulysses');
// The plugin's own content hash — CRLF normalized to LF for text files — so
// an entry is compared with the installed file the way classification
// compares it. A Windows autocrlf checkout installs the same file with CRLF,
// and a raw byte hash would read that as a mismatch.
const sha = (p) => hashBytes(readFileSync(p));
// The plugin's path as the baseline spells its keys — forward slashes on
// every platform, the same as the message --init prints. join() accepts it
// wherever a file is meant.
const PLUGIN = '.claude/skills/ulysses';
const INSTALLED_LINE = 'Installed the Ulysses plugin (.claude/skills/ulysses/)';

// A new, empty directory for --init to write into.
function emptyTarget(label) {
  return mkdtempSync(join(tmpdir(), `init-test-${label}-`));
}

// Run --init with what it narrates captured, line by line.
async function runInit(root, opts) {
  const lines = { log: [], error: [] };
  const orig = { log: console.log, error: console.error };
  console.log = (...a) => { lines.log.push(a.join(' ')); };
  console.error = (...a) => { lines.error.push(a.join(' ')); };
  try {
    await initWorkspace(root, opts);
  } finally {
    console.log = orig.log;
    console.error = orig.error;
  }
  return lines;
}

// What a run printed to stdout, one entry per physical line: the closing
// message is one multi-line string.
const printed = (said) => said.log.flatMap((entry) => entry.split('\n')).map((line) => line.trim());

const filesUnder = (dir, prefix = '') => readdirSync(dir, { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]));

{
  // ---- initInstallsWholePlugin: the plugin arrives as one unit, and only there ----
  const root = emptyTarget('plugin');
  const said = await runInit(root);

  const at = (...rel) => join(root, PLUGIN, ...rel);
  check('initInstallsWholePlugin: plugin.json is installed', existsSync(at('.claude-plugin', 'plugin.json')));
  check('initInstallsWholePlugin: hooks/hooks.json is installed', existsSync(at('hooks', 'hooks.json')));

  // Every skill the template ships, and the fifteen it ships today.
  const templateSkills = readdirSync(join(templatePlugin, 'skills')).sort();
  const installedSkills = existsSync(at('skills')) ? readdirSync(at('skills')).sort() : [];
  check(`initInstallsWholePlugin: all ${templateSkills.length} skills/*/SKILL.md are installed`,
    templateSkills.length === 15
    && templateSkills.every((name) => existsSync(at('skills', name, 'SKILL.md')) && installedSkills.includes(name))
    && installedSkills.length === templateSkills.length);
  check('initInstallsWholePlugin: scripts/task-pr.mjs is installed', existsSync(at('scripts', 'task-pr.mjs')));
  check('initInstallsWholePlugin: the four agents are installed',
    ['researcher', 'reviewer', 'implementer', 'aside-researcher'].every((name) => existsSync(at('agents', `${name}.md`))));
  check('initInstallsWholePlugin: lib and recipes are installed',
    existsSync(at('lib', 'freshness.mjs')) && existsSync(at('recipes', 'migrate-from-notion.md')));

  // Every hook hooks.json registers is there, at the path its argument names.
  // Claude Code reads the events from under the file's one "hooks" key.
  const registered = Object.values(JSON.parse(readFileSync(at('hooks', 'hooks.json'), 'utf8')).hooks)
    .flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.args[0])));
  check('initInstallsWholePlugin: every hook hooks.json registers is installed',
    registered.length > 0 && registered.every((arg) => existsSync(at(arg.replace('${CLAUDE_PLUGIN_ROOT}/', '')))));

  // Nothing of the machinery sits at the top of .claude/, and no bootstrap
  // skill is copied out of the plugin.
  check('initInstallsWholePlugin: no .claude/{hooks,scripts,lib,agents} directories',
    ['hooks', 'scripts', 'lib', 'agents'].every((dir) => !existsSync(join(root, '.claude', dir))));
  check('initInstallsWholePlugin: .claude/skills/ holds the plugin and nothing else',
    readdirSync(join(root, '.claude', 'skills')).join() === 'ulysses');
  check('initInstallsWholePlugin: no staging directory is left behind',
    !existsSync(join(root, '.claude', 'skills', '.ulysses.incoming')));
  check('initInstallsWholePlugin: the install is reported on one line',
    printed(said).filter((line) => line.startsWith('Installed')).join() === INSTALLED_LINE);

  // ---- the note on trust (gh:267) ----
  // Claude Code loads the plugin only under the workspace folder's own trust
  // record. With a parent folder's trust and none of its own, a workspace
  // gets no dialog, the plugin stays out, and no command, hook or agent of
  // Ulysses's runs — so nothing inside the plugin can say so. The closing
  // message can, after the next steps: briefly, or it reads as boilerplate.
  const noteLines = PLUGIN_TRUST_NOTE.split('\n');
  check('trust note: two or three lines, each within 80 columns',
    noteLines.length >= 2 && noteLines.length <= 3 && noteLines.every((line) => line.length <= 80));
  check('trust note: --init prints it whole, after the next steps',
    said.log.some((entry) => entry.includes(PLUGIN_TRUST_NOTE))
    && printed(said).indexOf(noteLines[0].trim()) > printed(said).indexOf('/workspace-init'));
  const note = noteLines.map((line) => line.trim()).join(' ');
  check("trust note: the plugin needs this workspace folder's own trust",
    note.includes("this workspace folder's own trust"));
  check('trust note: a trusted parent folder is not enough, and Claude Code does not ask',
    note.includes('trusted parent folder is not enough') && note.includes('Claude Code does not ask'));
  check('trust note: it names claude plugin list and the installation docs',
    note.includes('`claude plugin list`') && note.includes("the installation docs' troubleshooting"));

  // What arrives is the template's content, byte for byte, across the tree.
  check("initInstallsWholePlugin: the installed files are the template's, byte for byte",
    filesUnder(templatePlugin).length > 100
    && filesUnder(templatePlugin).every((rel) => existsSync(at(rel)) && readFileSync(at(rel)).equals(readFileSync(join(templatePlugin, rel)))));

  // ---- the baseline ----
  const baselinePath = join(root, '.claude', '.template-baseline.json');
  check('baseline written at .claude/.template-baseline.json', existsSync(baselinePath));
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));

  check(`baseline records the payload version (${pkgVersion})`, baseline.templateVersion === pkgVersion);
  check("baseline covers the plugin's skills",
    typeof baseline.files[`${PLUGIN}/skills/workspace-update/SKILL.md`] === 'string'
      && typeof baseline.files[`${PLUGIN}/skills/workspace-init/SKILL.md`] === 'string');
  check("baseline covers the plugin's manifest, hooks and scripts",
    typeof baseline.files[`${PLUGIN}/.claude-plugin/plugin.json`] === 'string'
      && typeof baseline.files[`${PLUGIN}/hooks/session-start.mjs`] === 'string'
      && typeof baseline.files[`${PLUGIN}/scripts/classify-update.mjs`] === 'string');
  check('baseline covers the standalone verbatim files',
    typeof baseline.files['.mcp.json'] === 'string' && typeof baseline.files['.claudeignore'] === 'string');
  check('baseline never covers the pre-plugin locations',
    !Object.keys(baseline.files).some((k) => /^\.claude\/(scripts|hooks|lib|agents|recipes)\//.test(k)));
  check('entry hash matches the installed file',
    baseline.files[`${PLUGIN}/scripts/classify-update.mjs`] === sha(at('scripts', 'classify-update.mjs')));
  check('the installed file is a byte-for-byte copy of the template',
    readFileSync(at('scripts', 'classify-update.mjs')).equals(
      readFileSync(join(templatePlugin, 'scripts', 'classify-update.mjs')),
    ));
  check('baseline keys are forward-slashed paths on every platform',
    Object.keys(baseline.files).length > 100 && Object.keys(baseline.files).every((k) => !k.includes('\\')));
  check('baseline never covers tests (the tarball ships none)',
    Object.keys(baseline.files).every((k) => !k.endsWith('.test.mjs')));
  check('baseline never covers machine-local files',
    !('.claude/settings.local.json' in baseline.files) && !('.claude/.active-session.json' in baseline.files));

  // --init leaves .mcp.json to Step 5 of /workspace-init. An existing project
  // may already carry its own, so the file is installed with the user's yes
  // (lib/workspace-init.test.mjs covers that step).
  check('.mcp.json is staged for /workspace-init, not installed',
    existsSync(join(root, '.workspace-update', '.mcp.json')) && !existsSync(join(root, '.mcp.json')));

  // Canonical directory: where build-workspace-context.mjs reads from
  check('workspace-context/shared/locked/ created', existsSync(join(root, 'workspace-context', 'shared', 'locked')));
  check('workspace-context/locked/ not created', !existsSync(join(root, 'workspace-context', 'locked')));
  check('nothing was reported as an error', said.error.length === 0);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // ---- a target that already has the plugin keeps its own ----
  const kept = emptyTarget('kept');
  mkdirSync(join(kept, PLUGIN, '.claude-plugin'), { recursive: true });
  writeFileSync(join(kept, PLUGIN, '.claude-plugin', 'plugin.json'), '{"name":"ulysses"}\n');
  mkdirSync(join(kept, PLUGIN, 'skills', 'workspace-update'), { recursive: true });
  writeFileSync(join(kept, PLUGIN, 'skills', 'workspace-update', 'SKILL.md'), "# the workspace's own copy\n");
  const keptSaid = await runInit(kept);
  check('a target that already has the plugin keeps it, untouched',
    readFileSync(join(kept, PLUGIN, 'skills', 'workspace-update', 'SKILL.md'), 'utf8') === "# the workspace's own copy\n");
  check('and is not told the plugin was installed', !keptSaid.log.some((line) => line.includes('Installed the Ulysses plugin')));
  check('and is told the same about trust', keptSaid.log.some((line) => line.includes(PLUGIN_TRUST_NOTE)));
  rmSync(kept, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  // ---- a copy that fails partway leaves nothing half-installed ----
  const broken = emptyTarget('broken');
  const brokenSaid = await runInit(broken, { copyPlugin: () => { throw new Error('disk full'); } });
  check('a failing copy installs no plugin',
    !existsSync(join(broken, PLUGIN)) && !existsSync(join(broken, '.claude', 'skills', '.ulysses.incoming')));
  check('a failing copy warns and points at /workspace-init',
    brokenSaid.error.some((line) => line.includes('could not install the Ulysses plugin') && line.includes('/workspace-init')));
  check('a failing copy still leaves the rest of the scaffold',
    existsSync(join(broken, 'workspace.json')) && existsSync(join(broken, '.workspace-update', '.manifest.json')));
  rmSync(broken, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (failed > 0) {
  console.error(`${failed} check(s) failed, ${passed} passed`);
  process.exit(1);
}
console.log(`${passed} checks passed`);
