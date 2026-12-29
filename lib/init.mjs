// lib/init.mjs
import { existsSync, readFileSync, writeFileSync, mkdirSync, cpSync, rmSync, renameSync } from 'fs';
import { join, basename, dirname } from 'path';
import { stagePayload } from './payload.mjs';
import { PLUGIN_TRUST_NOTE } from './plugin-trust.mjs';
import { writeBaseline } from '../template/_claude/skills/ulysses/scripts/template-baseline.mjs';

// Where the payload keeps the Ulysses plugin, and where a workspace installs
// it: .claude/skills/ulysses/, the same path in both. A folder holding
// .claude-plugin/plugin.json under .claude/skills/ loads as a Claude Code
// plugin with no install step once it is trusted — its skills resolve by bare
// name, its hooks are registered by its own hooks/hooks.json, and its agents
// are reached as ulysses:<name>.
const PLUGIN = ['.claude', 'skills', 'ulysses'];
const PLUGIN_NAME = `${PLUGIN.join('/')}/`;
const pluginPath = (root) => join(root, ...PLUGIN);

function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

/**
 * Install the Ulysses plugin from the payload as one unit, when the target
 * has none. Returns whether it was installed.
 *
 * One unit, because that is what makes it a plugin: the manifest, the hooks
 * and their registration, the skills, the agents and the scripts they call
 * only work together. A target that already has the plugin keeps its own —
 * the rules of the workspace are the template's business from there, and
 * /workspace-update compares file by file.
 *
 * The new tree is copied to a sibling staging directory and swapped in only
 * once the copy succeeded. A copy that fails partway leaves no half-installed
 * plugin behind and removes its staging directory; /workspace-init can still
 * install the rest from the payload, so this warns rather than failing.
 */
function installPlugin(targetDir, payloadDir, { copyPlugin = cpSync } = {}) {
  const src = pluginPath(payloadDir);
  const dest = pluginPath(targetDir);
  if (!existsSync(src)) {
    console.error(`  Warning: the payload carries no Ulysses plugin at ${PLUGIN_NAME} — /workspace-init installs the template from the payload.`);
    return false;
  }
  if (existsSync(dest)) return false;

  const skillsDir = dirname(dest);
  mkdirSync(skillsDir, { recursive: true });
  const incoming = join(skillsDir, '.ulysses.incoming');
  rmSync(incoming, { recursive: true, force: true });
  try {
    copyPlugin(src, incoming, { recursive: true });
    try {
      renameSync(incoming, dest);
    } catch {
      // A rename across filesystems, or onto a slow handle — a plain copy of
      // the already-verified staging tree still completes the install.
      copyPlugin(incoming, dest, { recursive: true });
      rmSync(incoming, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(incoming, { recursive: true, force: true });
    console.error(`  Warning: could not install the Ulysses plugin (${err.message}) — /workspace-init installs it from the payload.`);
    return false;
  }
  console.log(`  Installed the Ulysses plugin (${PLUGIN_NAME})`);
  return true;
}

export async function initWorkspace(targetDir, opts = {}) {
  const name = basename(targetDir);
  const workspaceJsonPath = join(targetDir, 'workspace.json');
  const claudeMdPath = join(targetDir, 'CLAUDE.md');
  const gitignorePath = join(targetDir, '.gitignore');

  console.log(`\n  @ulysses-ai/create-workspace@latest --init`);
  console.log(`  Target: ${targetDir}\n`);

  // Stage payload
  const { toVersion, payloadDir } = stagePayload(targetDir, { action: 'init' });
  console.log(`  Staged template payload (v${toVersion})`);

  // The template's machinery — the skills, agents, hooks, scripts and lib —
  // is the Ulysses plugin, and it is installed as one unit. /workspace-init
  // is one of its skills, so nothing else can run before it is there. What
  // the workspace decides for itself — its rules, its configs — is left to
  // that skill's Step 5, each file with the operator's yes.
  // The payload keeps live names (.claude/, .mcp.json) — stagePayload()
  // maps them back from the template's inert names.
  installPlugin(targetDir, payloadDir, opts);

  // Ensure workspace-context/shared/locked/ exists — the directory
  // build-workspace-context.mjs reads canonical team truths from. The
  // canonical rule (.claude/rules/canonical.md) and index.md are generated
  // later by /workspace-init; this just guarantees the source directory is
  // in place.
  ensureDir(join(targetDir, 'workspace-context', 'shared', 'locked'));

  // Everything else (repos/, workspace-scratchpad/) is lazy-created by
  // scripts and hooks when they first need to write.
  // We intentionally do NOT pre-create these dirs — they get made on demand.

  // Create workspace.json from template if missing. Single source of truth
  // for shape is template/workspace.json.tmpl — mirrors the CLAUDE.md.tmpl
  // handling below.
  if (!existsSync(workspaceJsonPath)) {
    const wsTmplPath = join(payloadDir, 'workspace.json.tmpl');
    const wsTmpl = readFileSync(wsTmplPath, 'utf-8').replace(/\{\{project-name\}\}/g, name);
    const workspaceConfig = JSON.parse(wsTmpl);
    workspaceConfig.workspace.templateVersion = toVersion;
    writeFileSync(workspaceJsonPath, JSON.stringify(workspaceConfig, null, 2) + '\n');
    console.log('  Created workspace.json');
  }

  // Replace CLAUDE.md with template version (back up existing)
  const tmplPath = join(payloadDir, 'CLAUDE.md.tmpl');
  let claudeContent;
  if (existsSync(tmplPath)) {
    claudeContent = readFileSync(tmplPath, 'utf-8').replace(/\{\{project-name\}\}/g, name);
  } else {
    claudeContent = `## Workspace: ${name}\n\nThis is a claude-workspace. All conventions are defined in .claude/rules/.\n`;
  }

  if (existsSync(claudeMdPath)) {
    cpSync(claudeMdPath, claudeMdPath + '.bak');
    console.log('  Backed up existing CLAUDE.md to CLAUDE.md.bak');
  }
  writeFileSync(claudeMdPath, claudeContent);
  console.log('  Created CLAUDE.md');

  // Set up .gitignore
  const payloadGitignore = join(payloadDir, '_gitignore');
  if (existsSync(payloadGitignore)) {
    if (existsSync(gitignorePath)) {
      const existing = readFileSync(gitignorePath, 'utf-8');
      const template = readFileSync(payloadGitignore, 'utf-8');
      const existingLines = new Set(existing.split('\n').map(l => l.trim()));
      const newLines = template.split('\n').filter(l => l.trim() && !existingLines.has(l.trim()));
      if (newLines.length > 0) {
        writeFileSync(gitignorePath, existing.trimEnd() + '\n\n# From workspace template\n' + newLines.join('\n') + '\n');
        console.log('  Merged template entries into .gitignore');
      }
    } else {
      cpSync(payloadGitignore, gitignorePath);
      console.log('  Created .gitignore');
    }
  }

  // Set up .claudeignore
  const payloadClaudeignore = join(payloadDir, '.claudeignore');
  const claudeignorePath = join(targetDir, '.claudeignore');
  if (existsSync(payloadClaudeignore)) {
    if (existsSync(claudeignorePath)) {
      const existing = readFileSync(claudeignorePath, 'utf-8');
      const template = readFileSync(payloadClaudeignore, 'utf-8');
      const existingLines = new Set(existing.split('\n').map(l => l.trim()));
      const newLines = template.split('\n').filter(l => l.trim() && !existingLines.has(l.trim()));
      if (newLines.length > 0) {
        writeFileSync(claudeignorePath, existing.trimEnd() + '\n\n# From workspace template\n' + newLines.join('\n') + '\n');
        console.log('  Merged template entries into .claudeignore');
      }
    } else {
      cpSync(payloadClaudeignore, claudeignorePath);
      console.log('  Created .claudeignore');
    }
  }

  // Record the template baseline — the sha256 of every verbatim payload file —
  // so the first /workspace-update can tell template changes from local edits
  // three ways (gh:183). Entries always hold the payload's content, so the
  // components /workspace-init installs verbatim are already covered;
  // /workspace-init refreshes the baseline after the full install anyway.
  writeBaseline(targetDir, payloadDir, { version: toVersion });
  console.log('  Wrote template baseline (.claude/.template-baseline.json)');

  console.log(`
  Workspace initialized (v${toVersion}).

  Next steps:
    cd ${targetDir}
    claude
    /workspace-init

${PLUGIN_TRUST_NOTE}
`);
}
