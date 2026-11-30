#!/usr/bin/env node
// PreCompact hook — ask the compaction summary to carry what isn't captured.
//
// PreCompact has one channel (gh:241): on exit 0, Claude Code hands the
// hook's plain-text stdout to the summarizer as instructions for the summary.
// It is not context for Claude, and JSON fields such as systemMessage are
// discarded. So the hook doesn't tell anyone to capture; it has the summary
// itself list what exists only in the conversation, which the chat then reads
// first thing after compaction. session-start, on its `compact` source, adds
// the matching reminder to run /braindump or /handoff.
import { getWorkspaceRoot, isHookDisabled } from './_utils.mjs';

const root = getWorkspaceRoot();
if (isHookDisabled(root, 'pre-compact')) process.exit(0);

const INSTRUCTIONS = `End the summary with a section headed "Not yet captured". In it, list each decision, finding, open question and next step from this conversation that is not already written down somewhere durable: a commit, a file in workspace-context/, a file in the chat drawer under workspace-scratchpad/chats/, or a tracker issue or comment. Give each one in a sentence or two, with enough detail to act on without the conversation. If everything is already written down, say so in one line. Close the section by recommending /braindump for reasoning and /handoff for workstream state.`;

process.stdout.write(`${INSTRUCTIONS}\n`);
