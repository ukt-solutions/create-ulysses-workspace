#!/usr/bin/env node
// SessionStart hook — refresh the template freshness banner if cache is stale.
// Runs unless workspace.versionCheck.ambient is false.
// Always silent: surfaces only via the local-only-template-freshness.md banner,
// which CLAUDE.md includes via @ syntax. Never blocks session start.
import { getWorkspaceRoot, isHookDisabled, readJSON, respond } from './_utils.mjs';
import { refreshIfStale } from '../lib/freshness.mjs';

const TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const root = getWorkspaceRoot();
if (isHookDisabled(root, 'version-freshness-check')) process.exit(0);
const config = readJSON(`${root}/workspace.json`);

// On when the setting is absent: this banner is the only thing that tells a
// workspace a newer template exists. VERSIONING.md documents the default.
const AMBIENT_DEFAULT = true;
const ambient = config?.workspace?.versionCheck?.ambient ?? AMBIENT_DEFAULT;

if (!ambient) {
  respond();
  process.exit(0);
}

try {
  await refreshIfStale({ workspaceRoot: root, ttlMs: TTL_MS });
} catch {
  // Hooks must never block session start. The banner reflects last-known
  // state; the user sees stale but never broken.
}
respond();
