// The notice a pending workspace update payload produces. The SessionStart
// command hook (workspace-update-check.mjs) and the hooks module's tool-call
// hook (register.tsx) both build it here, so the two say exactly the same
// thing. No imports, so the module's sandbox can load it.

/**
 * When the chat began, from the head of its transcript: the timestamp of the
 * first record, in epoch ms. Anything unreadable is NaN, which claims nothing.
 */
export function chatStartedAt(head) {
  try {
    return Date.parse(JSON.parse(head.split('\n')[0]).timestamp);
  } catch {
    return NaN;
  }
}

/**
 * The MANDATORY text for a payload staged in .workspace-update/.
 *
 * `manifest` is the payload's .manifest.json and `config` the workspace.json,
 * each parsed or null. `chatStartedAt` is epoch ms or NaN.
 *
 * A payload is stale when it was staged before this chat began: it survived a
 * previous session (gh:247). Age alone says nothing — an update this chat is
 * applying is minutes old and in progress, not left over. When either time is
 * unknown, nothing is claimed.
 */
export function updateNotice({ manifest, config, chatStartedAt: started }) {
  const initialized = config?.workspace?.initialized === true || !!config?.workspace?.templateVersion;
  const action = manifest?.action || (initialized ? 'upgrade' : 'init');
  const version = manifest?.templateVersion || 'unknown';

  const staged = Date.parse(manifest?.timestamp ?? '');
  const stale = Number.isFinite(staged) && Number.isFinite(started) && staged < started;
  const urgency = stale
    ? `URGENT: This update payload has been pending since ${manifest.timestamp}. It was not completed in a previous session. `
    : '';
  const staleHint = stale
    ? 'This payload survived a previous session — classify and apply the changes directly, and still run the post-update verification the skill ends with. '
    : '';

  if (action === 'init' || !initialized) {
    return `MANDATORY: ${urgency}A workspace init payload (template v${version}) is pending at .workspace-update/.
Read .workspace-update/.claude/skills/ulysses/skills/workspace-init/SKILL.md and follow it before doing anything else.
${staleHint}Do not proceed with the user's request until initialization is complete.`;
  }
  const from = manifest?.fromVersion || 'unknown';
  return `MANDATORY: ${urgency}A workspace upgrade payload (v${from} → v${version}) is pending at .workspace-update/.
Read .workspace-update/.claude/skills/ulysses/skills/workspace-update/SKILL.md and follow it before doing anything else.
${staleHint}Do not proceed with the user's request until the update is complete.`;
}
