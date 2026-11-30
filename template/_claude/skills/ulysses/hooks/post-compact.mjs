#!/usr/bin/env node
// PostCompact hook — keep the compaction summary in the chat's drawer.
//
// PostCompact reaches no one (gh:241): the docs give it no decision control
// and no context channel, and it discards systemMessage. What it does get is
// the summary the compaction produced, in `compact_summary`. The hook writes
// that summary to the chat drawer, as compaction-{time}.md, so the record of
// what the summary kept, and of what pre-compact asked it to list as not yet
// captured, outlives the next compaction. session-start's `compact` line tells
// Claude where these files are.
//
// It prints nothing: Claude Code shows a PostCompact hook's stdout to the
// operator, and a side effect has nothing to say. Any failure is swallowed,
// because a summary that could not be kept is no reason to fail a compaction.
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getWorkspaceRoot, isHookDisabled, readStdin } from './_utils.mjs';
import { drawerPath, readSessionRegistry, resolveChatName } from '../scripts/chat-record.mjs';

const root = getWorkspaceRoot();
if (isHookDisabled(root, 'post-compact')) process.exit(0);

try {
  const input = await readStdin();
  const sessionId = input.session_id;
  const summary = typeof input.compact_summary === 'string' ? input.compact_summary.trim() : '';
  if (sessionId && summary) {
    let registryName = null;
    try {
      registryName = readSessionRegistry().find((r) => r.sessionId === sessionId)?.name ?? null;
    } catch {}
    const chat = resolveChatName(root, { sessionId, registryName });
    const now = new Date();
    // Colons are not allowed in Windows file names.
    const stamp = now.toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
    const dir = drawerPath(root, chat);
    mkdirSync(dir, { recursive: true });
    const trigger = input.trigger === 'manual' || input.trigger === 'auto' ? input.trigger : 'unknown';
    writeFileSync(
      join(dir, `compaction-${stamp}.md`),
      `# Compaction summary\n\nCompacted at ${now.toISOString()} (${trigger}).\n\n${summary}\n`,
    );
  }
} catch {}
