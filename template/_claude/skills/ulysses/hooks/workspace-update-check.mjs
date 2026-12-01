#!/usr/bin/env node
// SessionStart hook — detect a pending workspace update payload. Before each
// tool call the hooks module (register.tsx) gives the same notice in-process;
// _update-notice.mjs builds the text for both.
import { existsSync, openSync, readSync, closeSync } from 'fs';
import { join } from 'path';
import { getWorkspaceRoot, isHookDisabled, readJSON, readStdin, respond } from './_utils.mjs';
import { chatStartedAt, updateNotice } from './_update-notice.mjs';

const root = getWorkspaceRoot();
if (isHookDisabled(root, 'workspace-update-check')) process.exit(0);
const payloadDir = join(root, '.workspace-update');

// Fast bail if no payload exists
if (!existsSync(payloadDir)) {
  respond();
  process.exit(0);
}

// The plugin registers this on SessionStart. A workspace may still register
// it on PreToolUse in its own settings.json, and the context's shape names the
// event that fired, so read it from the hook's input.
const input = await readStdin();
const event = input.hook_event_name === 'PreToolUse' ? 'PreToolUse' : 'SessionStart';

const manifest = readJSON(join(payloadDir, '.manifest.json'));
const config = readJSON(join(root, 'workspace.json'));

// When this chat began: the timestamp of its transcript's first record. The
// transcript can be large, so only its head is read; anything unreadable is
// "unknown".
function transcriptHead(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return '';
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(65536);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

respond(updateNotice({ manifest, config, chatStartedAt: chatStartedAt(transcriptHead(input.transcript_path)) }), event);
