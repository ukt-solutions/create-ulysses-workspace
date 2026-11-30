#!/usr/bin/env node
// SessionStart + PreToolUse hook — detect pending workspace update payload
import { existsSync, openSync, readSync, closeSync } from 'fs';
import { join } from 'path';
import { getWorkspaceRoot, isHookDisabled, readJSON, readStdin, respond } from './_utils.mjs';

const root = getWorkspaceRoot();
if (isHookDisabled(root, 'workspace-update-check')) process.exit(0);
const payloadDir = join(root, '.workspace-update');

// Fast bail if no payload exists
if (!existsSync(payloadDir)) {
  respond();
  process.exit(0);
}

// Registered on SessionStart and on PreToolUse: the context's shape names
// the event that fired, so read it from the hook's input.
const input = await readStdin();
const event = input.hook_event_name === 'PreToolUse' ? 'PreToolUse' : 'SessionStart';

const manifest = readJSON(join(payloadDir, '.manifest.json'));
const config = readJSON(join(root, 'workspace.json'));
const initialized = config?.workspace?.initialized === true || !!config?.workspace?.templateVersion;
const action = manifest?.action || (initialized ? 'upgrade' : 'init');
const version = manifest?.templateVersion || 'unknown';

// When this chat began: the timestamp of its transcript's first record. The
// transcript can be large, so only its head is read; anything unreadable is
// "unknown".
function sessionStartedAt(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return NaN;
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(65536);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const first = buf.subarray(0, n).toString('utf8').split('\n')[0];
    return Date.parse(JSON.parse(first).timestamp);
  } catch {
    return NaN;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// A payload is stale when it was staged before this chat began: it survived
// a previous session (gh:247). Age alone says nothing — an update this chat
// is applying is minutes old and in progress, not left over. When either
// time is unknown, nothing is claimed.
const staged = Date.parse(manifest?.timestamp ?? '');
const started = sessionStartedAt(input.transcript_path);
const stale = Number.isFinite(staged) && Number.isFinite(started) && staged < started;
const urgency = stale
  ? `URGENT: This update payload has been pending since ${manifest.timestamp}. It was not completed in a previous session. `
  : '';
const staleHint = stale
  ? 'This payload survived a previous session — classify and apply the changes directly, and still run the post-update verification the skill ends with. '
  : '';

if (action === 'init' || !initialized) {
  respond(`MANDATORY: ${urgency}A workspace init payload (template v${version}) is pending at .workspace-update/.
Read .workspace-update/.claude/skills/ulysses/skills/workspace-init/SKILL.md and follow it before doing anything else.
${staleHint}Do not proceed with the user's request until initialization is complete.`, event);
} else {
  const from = manifest?.fromVersion || 'unknown';
  respond(`MANDATORY: ${urgency}A workspace upgrade payload (v${from} → v${version}) is pending at .workspace-update/.
Read .workspace-update/.claude/skills/ulysses/skills/workspace-update/SKILL.md and follow it before doing anything else.
${staleHint}Do not proceed with the user's request until the update is complete.`, event);
}
