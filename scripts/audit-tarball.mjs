#!/usr/bin/env node
// Pre-publish safety net. Runs via `npm run audit:tarball`, wired into
// package.json `prepublishOnly` so `npm publish` cannot ship a tarball that
// leaks personal references, omits required structural files, includes
// forbidden ones, exceeds a sane size, drifts from the README's claimed
// counts, carries a non-minimal permissions allowlist, ships code that builds
// a shell command line, or breaks the plugin the template installs as — its
// manifest, the hooks it registers and whether every shipped hook is among
// them, the settings shipped beside it, and the paths its skills, agents and
// rules name.
//
// On any violation: prints `Audit failed:` to stderr followed by one line per
// violation, then exits 1. On success: one line `Audit OK — N files, X.X kB.`
// and exits 0.
//
// The template checks — checkCLAUDEMdTmpl and the forbidden-file list — are
// exported for audit-tarball.test.mjs, which runs them against fixture trees.
// Importing this file runs nothing: the audit runs when the file is invoked.

import { execSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, existsSync, realpathSync } from 'node:fs';
import { join, extname, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scanShellExecFiles } from './shell-exec-scan.mjs';
import { checkPluginManifest, checkHooksExecForm, checkHooksRegistered, checkSettingsHasNoHooks, checkNoLegacyPaths, checkNoInlineNode } from './plugin-audit.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch { return false; }
}

// The machinery — skills, agents, hooks, scripts and lib — ships as the
// skills-dir plugin `ulysses`; it installs as .claude/skills/ulysses/.
const PLUGIN_DIR = join(REPO_ROOT, 'template/_claude/skills/ulysses');

// File extensions we treat as text and scan for content denylist matches.
// Anything not in this set is treated as binary/opaque and skipped.
const TEXT_EXTENSIONS = new Set([
  '.mjs',
  '.js',
  '.cjs',
  '.ts',
  '.tsx',
  '.json',
  '.md',
  '.skip',
  '.tmpl',
  '.txt',
  '.yml',
  '.yaml',
  '.sh',
  '.toml',
  '.gitignore',
]);

// Files without an extension that we still want to scan as text.
const TEXT_FILENAMES = new Set(['LICENSE', '_gitignore']);

const SAFE_PERMISSIONS = new Set(['Bash(git:*)', 'Bash(ls:*)']);

// Hard size ceiling. v0.23.1 stacks two fix rounds on top of v0.23's growth —
// /workspace-update hardening from the first real v0.15 → v0.23 upgrade
// (gh:190) and the migrate-sessions/launcher/archive fixes (gh:191) —
// bringing the tarball to 306,874 bytes (~300 kB), so the ceiling moves to
// 310 kB. Trips loudly if something like docs/ or node_modules/ gets pulled
// in by accident.
//
// Bump history (5 kB steps unless noted): 150 kB initial → 155 kB (BP-10
// session-end reflection) → 170 kB (forges/ adapter family) → 185 kB
// (context-footprint + workspace-diagnostics) → 190 kB (task-model scripts,
// gh:132) → 195 kB (stage-2 review fixes) → 200 kB (workspace repo as task
// target, gh:146) → 215 kB (session→task migration, gh:147) → 225 kB
// (gh:147 fix + allowlist rounds; held through gh:157) → 230 kB (gh:155
// switch step) → 245 kB (upgrade path + gh:170/gh:172 review rounds) →
// 250 kB (/workspace-update dogfood, gh:180) → 260 kB (gh:180 fix round) →
// 265 kB (gh:183 fix round: 267,497 bytes) → 295 kB (v0.23: 300,774 bytes,
// smallest passing multiple) → 310 kB (v0.23.1: 306,874 bytes, gh:190/gh:191
// fix rounds) → 360 kB (v0.24: epics, template-modifications registry,
// leak audit, prChecks/merge approval — with lib/ tests excluded) →
// 400 kB (v0.25: team roster, consumer-facing leak review, no-shell exec
// and skill quoting; 373,945 bytes. Raised with headroom at the
// maintainer's request — the 5 kB steps were forcing a bump per release) →
// 410 kB (v0.30: the plugin migration, 407,517 bytes on an LF checkout. A
// Windows autocrlf checkout packs about 2.4 kB larger — 409,882 bytes on
// Node 24 — though the published tarball is built on Linux with LF).
//
// The 1.0 budget was 450 kB, set once in gh:189 and held through 1.0.0. The
// same change trimmed what no supported upgrade needs: the pre-v0.15
// migrators, and the 110 kB migrate-sessions.mjs, which /migrate-sessions now
// restores from the workspace's own git history. That took the package from
// 404.6 kB to 360.0 kB, leaving room for the rc fix rounds.
//
// The budget for the minor release after 1.0 is 475 kB, the maintainer's
// decision in gh:30: function hooks and /maintenance tidy brought the package
// to 449.3 kB with LF, and to 451.6 kB on a Windows autocrlf checkout, which
// is the larger number this ceiling has to hold. Going over the budget means
// trimming, or a deliberate decision recorded in the PR that raises it —
// never a silent bump.
//
// No test file ships. The CLI's own tests (lib/**/*.test.mjs) are excluded
// through a "files" negation in package.json, and checkForbiddenFiles asserts
// they stay out. The template's tests (template/**/*.test.{mjs,ts,tsx} and
// the rest) are excluded by template/.npmignore, so installed workspaces never
// receive them, and checkForbiddenFiles asserts that too.
const SIZE_LIMIT_BYTES = 475 * 1024;

function runDryRun() {
  const raw = execSync('npm pack --dry-run --json', {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('npm pack --dry-run --json returned unexpected shape');
  }
  return parsed[0];
}

function isTextFile(path) {
  const base = path.split('/').pop();
  if (TEXT_FILENAMES.has(base)) return true;
  // Treat dotfiles by their full extension chain (e.g. .md.skip -> .skip).
  const ext = extname(path);
  if (TEXT_EXTENSIONS.has(ext)) return true;
  // Catch .md.skip explicitly — extname returns .skip which we already allow.
  return false;
}

function lineNumberAt(content, index) {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) {
    if (content[i] === '\n') line++;
  }
  return line;
}

function snippetAround(content, index, matchLength) {
  const lineStart = content.lastIndexOf('\n', index - 1) + 1;
  let lineEnd = content.indexOf('\n', index + matchLength);
  if (lineEnd === -1) lineEnd = content.length;
  return content.slice(lineStart, lineEnd).trim().slice(0, 160);
}

function scanContentDenylist(files) {
  const violations = [];

  // Patterns that are unconditionally a leak.
  const absolutePathPatterns = [
    { name: 'macOS home path', re: /\/Users\/[A-Za-z0-9_.-]+/g },
    { name: 'linux home path', re: /\/home\/[a-z][a-z0-9_-]*\//g },
  ];

  // Context-bound user matches — only flag where "myron" appears in a way
  // that would actually identify the maintainer. Bare prose mentions like
  // "the convention is `shared-context/{username}/`" do not match.
  const contextBoundUserPatterns = [
    { name: 'frontmatter author', re: /^author:\s*myron/gim },
    { name: 'frontmatter user', re: /^user:\s*myron/gim },
    { name: 'shared-context user dir', re: /shared-context\/myron/g },
    { name: 'CLI --user value', re: /--user\s+["']?myron["']?/g },
  ];

  // Exact dogfood-slug matches that should never appear in a published
  // template. Bare "ukt-solutions" is allowed because it appears legitimately
  // in package.json `repository`/`homepage`/`bugs`.
  const dogfoodPatterns = [
    { name: 'dogfood workspace slug', re: /ukt-solutions\/ulysses-workspace/g },
    { name: 'maintainer username', re: /myrondavis/g },
    { name: 'maintainer org', re: /omnivativ/g },
  ];

  const allPatterns = [
    ...absolutePathPatterns,
    ...contextBoundUserPatterns,
    ...dogfoodPatterns,
  ];

  for (const file of files) {
    if (!isTextFile(file.path)) continue;
    const fullPath = join(REPO_ROOT, file.path);
    let content;
    try {
      content = readFileSync(fullPath, 'utf8');
    } catch {
      continue; // Symlink, missing, or unreadable — skip rather than crash.
    }
    for (const { name, re } of allPatterns) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(content)) !== null) {
        violations.push({
          kind: 'content-leak',
          details: `${file.path}:${lineNumberAt(content, match.index)} [${name}] ${snippetAround(content, match.index, match[0].length)}`,
        });
      }
    }
  }

  return violations;
}

export function checkForbiddenFiles(files) {
  const forbidden = [
    { name: '.env file', re: /\.env(\..+)?$/ },
    { name: '.DS_Store', re: /\.DS_Store$/ },
    { name: 'node_modules', re: /node_modules\// },
    { name: 'CLI test file', re: /^lib\/.*\.test\.mjs$/ },
    // template/.npmignore keeps the template's tests out; this catches one
    // that slips past it, in any language they are written in.
    { name: 'template test file', re: /^template\/.*\.test\.(?:[cm]?js|tsx?)$/ },
    { name: 'settings.local.json', re: /template\/_claude\/settings\.local\.json$/ },
    // The template stores these under the inert names _claude/ and
    // _mcp.json; the protected live names must never creep back in, or
    // headless workers lose the ability to edit the template.
    { name: 'protected .claude/ in template', re: /^template\/\.claude\// },
    { name: 'protected .mcp.json in template', re: /^template\/\.mcp\.json$/ },
    { name: 'local-only path', re: /local-only-/ },
    { name: 'shared-context in template', re: /template\/shared-context\// },
    { name: 'work-sessions in template', re: /template\/work-sessions\// },
    // The canonical rule is generated in each workspace by
    // build-workspace-context.mjs, from that workspace's own locked files. A
    // copy in the template would be installed into every workspace, as a
    // rule loading beside the generated one or as a .skip an update would
    // offer to activate — and, carrying the generator's header, it would
    // read as the generated file itself (gh:315).
    { name: 'generated canonical rule', re: /^template\/_claude\/rules\/canonical\.md(?:\.skip)?$/ },
  ];
  const violations = [];
  for (const file of files) {
    for (const { name, re } of forbidden) {
      if (re.test(file.path)) {
        violations.push({
          kind: 'forbidden-file',
          details: `${file.path} [${name}]`,
        });
      }
    }
  }
  return violations;
}

// Shipped code never builds a command line for a shell (gh:129). The rules,
// and the one reviewed exception (`audit:allow-shell`), live in
// shell-exec-scan.mjs, which has its own tests.
function checkShellExec(files) {
  return scanShellExecFiles(files, REPO_ROOT);
}

function checkRequiredFiles(files) {
  const required = [
    'bin/create.mjs',
    // bin/create.mjs reads its command line through it before anything else,
    // so without it no invocation runs, --help included.
    'lib/cli-args.mjs',
    // The note both scaffold forms end with. bin/create.mjs imports it with
    // the rest, so without it no invocation runs.
    'lib/plugin-trust.mjs',
    'lib/init.mjs',
    'lib/upgrade.mjs',
    'template/CLAUDE.md.tmpl',
    'template/repo-claude.md.tmpl',
    'template/_gitignore',
    'template/.claudeignore',
    'template/_claude/settings.json',
    // The plugin the machinery ships as: the manifest that makes the folder
    // load as a plugin, and the registration of its hooks. Without the first
    // nothing loads; without the second no hook runs.
    'template/_claude/skills/ulysses/.claude-plugin/plugin.json',
    'template/_claude/skills/ulysses/hooks/hooks.json',
    'template/_claude/skills/ulysses/scripts/forges/interface.mjs',
    'template/_claude/skills/ulysses/scripts/forges/github.mjs',
    'template/_claude/skills/ulysses/scripts/forges/gitlab.mjs',
    'template/_claude/skills/ulysses/scripts/trackers/gitlab-issues.mjs',
    // The context-placement skill and the memory-guidance rule both instruct
    // Claude to price a placement before writing it. If this script does not
    // ship, that instruction silently becomes advice nobody can follow.
    'template/_claude/skills/ulysses/scripts/context-footprint.mjs',
    // The chat record is the durable per-chat state (gh:132). Without it a
    // task has nowhere to be recorded: scope, concerns and open tasks all
    // live there.
    'template/_claude/skills/ulysses/scripts/chat-record.mjs',
    // Task worktrees are the task lifecycle's on-disk half (gh:132 stage 2).
    // Without this script /start-work cannot create them and /complete-work
    // cannot find the task from a chat at the launcher.
    'template/_claude/skills/ulysses/scripts/task-worktree.mjs',
    // The task lifecycle's PR half (gh:163): push + one PR per repo, then
    // ordered merge, launcher pull, and issue close. Without it task
    // completion falls back to hand-written adapter blocks.
    'template/_claude/skills/ulysses/scripts/task-pr.mjs',
    'template/_claude/skills/ulysses/scripts/classify-update.mjs',
    // The template baseline behind three-way update classification (gh:183):
    // classify-update.mjs imports it, and lib/init.mjs + lib/scaffold.mjs
    // write the baseline through it. Without it every update treats template
    // changes as local edits and asks per file.
    'template/_claude/skills/ulysses/scripts/template-baseline.mjs',
    // The map from the layout a workspace had before the plugin onto the
    // plugin. classify-update.mjs, template-baseline.mjs and
    // template-merge.mjs import it: without it none of the three loads, and
    // no update can classify or merge anything.
    'template/_claude/skills/ulysses/scripts/plugin-move.mjs',
    // The scripted audit behind /maintenance audit and the post-update
    // verification in /workspace-update (gh:180). Without it both skills fall
    // back to hand-walking seven sections of prose checks per run.
    'template/_claude/skills/ulysses/scripts/maintenance-audit.mjs',
    // The --help that every script with arguments prints (gh:305). Each
    // imports it ahead of its own parsing, so without it none of them loads.
    'template/_claude/skills/ulysses/lib/usage.mjs',
    'LICENSE',
  ];
  const present = new Set(files.map((f) => f.path));
  return required
    .filter((path) => !present.has(path))
    .map((path) => ({ kind: 'missing-required', details: path }));
}

function checkSettingsSanity() {
  const settingsPath = join(REPO_ROOT, 'template/_claude/settings.json');
  const violations = [];
  let raw;
  try {
    raw = readFileSync(settingsPath, 'utf8');
  } catch (err) {
    violations.push({
      kind: 'settings-unreadable',
      details: `${settingsPath}: ${err.message}`,
    });
    return violations;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    violations.push({
      kind: 'settings-invalid-json',
      details: `${settingsPath}: ${err.message}`,
    });
    return violations;
  }

  const allow = parsed?.permissions?.allow;
  if (!Array.isArray(allow)) {
    violations.push({
      kind: 'extra-permissions',
      details: `${settingsPath}: permissions.allow is missing or not an array`,
    });
  } else {
    const extras = allow.filter((entry) => !SAFE_PERMISSIONS.has(entry));
    if (extras.length > 0) {
      violations.push({
        kind: 'extra-permissions',
        details: `${settingsPath}: unexpected entries ${JSON.stringify(extras)}`,
      });
    }
  }

  const deny = parsed?.permissions?.deny;
  if (!Array.isArray(deny)) {
    violations.push({ kind: 'missing-deny', details: `${settingsPath}: permissions.deny is missing or not an array` });
  }

  // The hooks the template ships are registered by the plugin (hooks.json
  // under the plugin root); settings.json registers none of its own.
  violations.push(...checkSettingsHasNoHooks(REPO_ROOT));

  const leakPatterns = [
    { name: 'macOS home path', re: /\/Users\// },
    { name: 'linux home path', re: /\/home\// },
    { name: 'sk- token', re: /sk-[a-zA-Z0-9]{20,}/ },
    { name: 'Bearer token', re: /Bearer\s+/i },
    { name: 'GitHub PAT', re: /ghp_/ },
  ];
  for (const { name, re } of leakPatterns) {
    if (re.test(raw)) {
      violations.push({
        kind: 'settings-leak',
        details: `${settingsPath}: matched ${name}`,
      });
    }
  }

  return violations;
}

function checkSizeBound(totalBytes) {
  if (totalBytes > SIZE_LIMIT_BYTES) {
    return [
      {
        kind: 'size-warning',
        details: `tarball is ${totalBytes} bytes, ceiling is ${SIZE_LIMIT_BYTES} (${(SIZE_LIMIT_BYTES / 1024).toFixed(0)} kB)`,
      },
    ];
  }
  return [];
}

function countDirEntries(dir, predicate) {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter((name) => predicate(name, join(dir, name))).length;
}

/**
 * How many hooks the plugin ships, by name: each non-test, non-underscore
 * .mjs file in hooksDir (a *.test.mjs shares the folder, and `_` marks a
 * helper), together with the function hooks hooksDir/_function-hooks.mjs
 * lists. A hook part-way through its port is in both and counts once.
 */
export async function countShippedHooks(hooksDir) {
  const commandHooks = existsSync(hooksDir)
    ? readdirSync(hooksDir)
      .filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && !name.startsWith('_'))
      .map((name) => name.slice(0, -'.mjs'.length))
    : [];
  const list = join(hooksDir, '_function-hooks.mjs');
  const functionHooks = existsSync(list) ? (await import(pathToFileURL(list).href)).FUNCTION_HOOKS : [];
  return new Set([...commandHooks, ...functionHooks]).size;
}

function checkReadmeCounts(hookCount) {
  const readmePath = join(REPO_ROOT, 'README.md');
  const readme = readFileSync(readmePath, 'utf8');

  // Pull each claim out of the prose. Patterns target the README's "What you
  // get" bullet list — adjust here if that section is rephrased.
  const claims = {
    skills: readme.match(/(\d+)\s+skills/i),
    activeRules: readme.match(/(\d+)\s+active rules/i),
    optionalRules: readme.match(/(\d+)\s+optional\s+`?\.skip`?\s+rules/i),
    hooks: readme.match(/(\d+)\s+hooks/i),
  };

  const skillsDir = join(PLUGIN_DIR, 'skills');
  const rulesDir = join(REPO_ROOT, 'template/_claude/rules');

  const actual = {
    skills: countDirEntries(skillsDir, (_name, full) => {
      try {
        return statSync(full).isDirectory();
      } catch {
        return false;
      }
    }),
    activeRules: countDirEntries(
      rulesDir,
      (name) => name.endsWith('.md') && !name.endsWith('.md.skip'),
    ),
    optionalRules: countDirEntries(rulesDir, (name) => name.endsWith('.md.skip')),
    hooks: hookCount,
  };

  const labels = {
    skills: 'skills',
    activeRules: 'active rules',
    optionalRules: 'optional .skip rules',
    hooks: 'hooks',
  };

  const violations = [];
  for (const key of Object.keys(claims)) {
    const match = claims[key];
    if (!match) {
      violations.push({
        kind: 'count-drift',
        details: `${labels[key]}: README does not state a count (regex did not match)`,
      });
      continue;
    }
    const claimed = Number(match[1]);
    if (claimed !== actual[key]) {
      violations.push({
        kind: 'count-drift',
        details: `${labels[key]}: README claims ${claimed}, filesystem has ${actual[key]}`,
      });
    }
  }
  return violations;
}

// What template/CLAUDE.md.tmpl imports (gh:315). The shared index is an
// import: navigation, read from the root. Canonical is not. It is generated
// in each workspace as a rule under .claude/rules/, which loads in every
// session that can see the workspace — where an import in the root CLAUDE.md
// reaches a session started at the root alone. Imported as well, it would
// load twice in that one.
export function checkCLAUDEMdTmpl(root = REPO_ROOT) {
  const tmplPath = join(root, 'template/CLAUDE.md.tmpl');
  const content = readFileSync(tmplPath, 'utf8');
  const violations = [];
  if (!content.includes('## Quick Reference'))
    violations.push({ kind: 'claude-md-tmpl', details: 'missing "## Quick Reference" heading' });
  if (!content.includes('@workspace-context/index.md'))
    violations.push({ kind: 'claude-md-tmpl', details: 'missing "@workspace-context/index.md" import' });
  if (content.includes('@workspace-context/canonical.md'))
    violations.push({
      kind: 'claude-md-tmpl',
      details: '"@workspace-context/canonical.md" import: canonical is generated as a rule at .claude/rules/canonical.md and loads from there, so the import would load it twice',
    });
  // The size of the template's content, with line endings as they are
  // authored (LF). A Windows autocrlf checkout stores a CR on every line;
  // that belongs to the checkout, not to the template — 2960 bytes of
  // template read as 3011 there, over the ceiling.
  const bytes = Buffer.byteLength(content.replace(/\r\n/g, '\n'), 'utf8');
  if (bytes >= 3000)
    violations.push({ kind: 'claude-md-tmpl', details: `CLAUDE.md.tmpl is ${bytes} bytes (ceiling 3000)` });
  return violations;
}

// Every skill directory under the plugin's skills/ — template/_claude/skills/
// ulysses/skills/, which installs as .claude/skills/ulysses/skills/ — must be
// listed in CLAUDE.md.tmpl as `/{name}`: the skill list is how sessions
// discover what exists, and an unlisted skill is invisible to every workspace.
// Workspaces may exclude skills locally; the template ships none excluded.
function checkSkillListings() {
  const tmpl = readFileSync(join(REPO_ROOT, 'template/CLAUDE.md.tmpl'), 'utf8');
  const skillsDir = join(PLUGIN_DIR, 'skills');
  const violations = [];
  let names = [];
  try {
    names = readdirSync(skillsDir).filter((name) => {
      try {
        return statSync(join(skillsDir, name)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch (err) {
    return [{ kind: 'skill-listing', details: `cannot read ${skillsDir}: ${err.message}` }];
  }
  for (const name of names) {
    if (!tmpl.includes(`/${name}`)) {
      violations.push({
        kind: 'skill-listing',
        details: `skill "${name}" is not listed as /${name} in template/CLAUDE.md.tmpl`,
      });
    }
  }
  return violations;
}

function checkMcpJson() {
  const mcpPath = join(REPO_ROOT, 'template/_mcp.json');
  try {
    const parsed = JSON.parse(readFileSync(mcpPath, 'utf8'));
    if (typeof parsed?.mcpServers !== 'object' || parsed.mcpServers === null)
      return [{ kind: 'mcp-json', details: 'template/_mcp.json: missing or invalid mcpServers key' }];
  } catch (err) {
    return [{ kind: 'mcp-json', details: `template/_mcp.json: ${err.message}` }];
  }
  return [];
}

async function main() {
  const result = runDryRun();
  const files = result.files;

  const violations = [
    ...scanContentDenylist(files),
    ...checkForbiddenFiles(files),
    ...checkShellExec(files),
    ...checkRequiredFiles(files),
    ...checkSettingsSanity(),
    ...checkPluginManifest(),
    ...checkHooksExecForm(),
    ...checkHooksRegistered(),
    ...checkNoLegacyPaths(),
    ...checkNoInlineNode(),
    ...checkSizeBound(result.size),
    ...checkReadmeCounts(await countShippedHooks(join(PLUGIN_DIR, 'hooks'))),
    ...checkCLAUDEMdTmpl(),
    ...checkSkillListings(),
    ...checkMcpJson(),
  ];

  if (violations.length > 0) {
    process.stderr.write('Audit failed:\n');
    for (const v of violations) {
      process.stderr.write(` - ${v.kind}: ${v.details}\n`);
    }
    process.exit(1);
  }

  const kb = (result.size / 1024).toFixed(1);
  process.stdout.write(`Audit OK — ${files.length} files, ${kb} kB.\n`);
  process.exit(0);
}

if (isMainModule(import.meta.url)) await main();
