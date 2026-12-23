#!/usr/bin/env node
// Refresh the template-freshness banner once a template update has landed.
//
// The banner, local-only-template-freshness.md at the workspace root, is
// imported by CLAUDE.md and says which template version the workspace is
// on. Only the session-start hook and /maintenance rewrite it, so once
// /workspace-update has taken a workspace to a new version the banner can
// go on offering the update just applied until the next session start — and
// for good where workspace.versionCheck.ambient is false, which switches
// the hook off. This script is the update's last step. It runs the hook's
// check as an explicit operator step, whatever that setting says, and the
// hook's rules apply: a version cache younger than 24 hours is reused, and
// the registry is asked at most once.
//
// Usage:
//   node refresh-template-banner.mjs --root <workspace-root>
//
// --root is the workspace whose banner is refreshed, the launcher. It
// defaults to the current working directory and is never derived from this
// script's location.
//
// Output: the check's result as one JSON object on stdout, in the shape
// lib/freshness.mjs documents — status outdated, current or unknown, or a
// skipped result — or { "error": "<message>" } when the check could not run.
//
// Exit codes:
//   0 — a result was printed, { "error": ... } included: a stale banner
//       must never fail an update
//   2 — bad arguments

import { realpathSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { refreshIfStale } from '../lib/freshness.mjs';
import { wantsHelp, printUsage } from '../lib/usage.mjs';

const TTL_MS = 24 * 60 * 60 * 1000; // 24 hours, the hook's TTL

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch { return false; }
}

function parseArgs(argv) {
  const args = { root: process.cwd() };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--root needs a value');
      args.root = value;
      i++;
    } else {
      throw new Error(`Unknown arg: ${a}`);
    }
  }
  return args;
}

// One run of the check: its result, or { error } when the check could not
// run. A failure is reported, never raised — the caller is the last step of
// an update that has already landed.
async function refreshTemplateBanner(workspaceRoot) {
  try {
    return await refreshIfStale({ workspaceRoot, ttlMs: TTL_MS });
  } catch (err) {
    return { error: err?.message || String(err) };
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const result = await refreshTemplateBanner(resolve(args.root));
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (isMainModule(import.meta.url)) {
  if (wantsHelp(process.argv)) {
    printUsage(import.meta.url);
  } else {
    main().catch((err) => {
      // Only a bad argument gets this far: the check reports its own failures
      // in its result.
      process.stderr.write(`refresh-template-banner: ${err.message}\n`);
      process.exitCode = 2;
    });
  }
}
