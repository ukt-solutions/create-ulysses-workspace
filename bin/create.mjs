#!/usr/bin/env node

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 9)) {
  console.error(`@ulysses-ai/create-workspace requires Node.js 20.9 or later.`);
  console.error(`  You have:  ${process.versions.node}`);
  console.error(`  Required:  >=20.9.0`);
  console.error(`  Try installing a newer Node via nvm, fnm, or the Node website.`);
  process.exit(1);
}

import { runPrompts } from '../lib/prompts.mjs';
import { scaffold } from '../lib/scaffold.mjs';
import { initGit, cloneRepos } from '../lib/git.mjs';
import { parseCliArgs, usageText } from '../lib/cli-args.mjs';
import { PLUGIN_TRUST_NOTE } from '../lib/plugin-trust.mjs';
import { readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const banner = '\n  Ulysses Workspace\n';

async function main() {
  // The command line is read before anything else, so --help, --version and
  // a mistyped flag are answered here and never reach the scaffold.
  const { help, version, unknownFlags } = parseCliArgs(process.argv.slice(2));

  if (help) {
    console.log(banner);
    console.log(usageText());
    return;
  }

  if (version) {
    // The package's own manifest, located from this file: the directory the
    // command was run in is somewhere else.
    const manifest = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    console.log(JSON.parse(readFileSync(manifest, 'utf-8')).version);
    return;
  }

  if (unknownFlags.length > 0) {
    for (const flag of unknownFlags) console.error(`  Unknown option: ${flag}`);
    console.error(`\n${usageText()}`);
    // exitCode rather than exit(1), which can end the process before the
    // usage has been written out.
    process.exitCode = 1;
    return;
  }

  console.log(banner);

  const initFlag = process.argv.includes('--init');
  const upgradeFlag = process.argv.includes('--upgrade');
  const migrateFlag = process.argv.includes('--migrate');

  // Deprecated --migrate
  if (migrateFlag) {
    console.error('  --migrate is deprecated. Use --init (fresh install) or --upgrade (template update).');
    console.error('');
    console.error('  Fresh install:    npx @ulysses-ai/create-workspace@latest --init [target-dir]');
    console.error('  Template update:  npx @ulysses-ai/create-workspace@latest --upgrade [target-dir]');
    console.error('');
    process.exit(1);
  }

  if (initFlag) {
    const { initWorkspace } = await import('../lib/init.mjs');
    const args = process.argv.slice(process.argv.indexOf('--init') + 1);
    const targetDir = resolve(args.find(a => !a.startsWith('--')) || '.');
    await initWorkspace(targetDir);
    return;
  }

  if (upgradeFlag) {
    const { upgradeWorkspace } = await import('../lib/upgrade.mjs');
    const args = process.argv.slice(process.argv.indexOf('--upgrade') + 1);
    const targetDir = resolve(args.find(a => !a.startsWith('--')) || '.');
    await upgradeWorkspace(targetDir, { allowDowngrade: process.argv.includes('--allow-downgrade') });
    return;
  }

  // Default: interactive scaffold
  const answers = await runPrompts();

  if (!answers) {
    console.log('Setup cancelled.');
    process.exit(0);
  }

  const workspacePath = await scaffold(answers);
  await initGit(workspacePath);

  if (answers.repos.length > 0) {
    await cloneRepos(workspacePath, answers.repos);
  }

  console.log(`
  \u2713 Workspace created at ${workspacePath}
  \u2713 Git repo initialized${answers.repos.length > 0 ? `\n  \u2713 ${answers.repos.length} repo(s) cloned to repos/` : ''}
  \u2713 Template payload staged for /workspace-init

  Next steps:
    cd ${workspacePath}
    claude
    /workspace-init
    /start-work blank

${PLUGIN_TRUST_NOTE}
  `);
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
