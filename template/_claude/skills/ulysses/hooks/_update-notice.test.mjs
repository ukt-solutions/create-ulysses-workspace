// Tests for _update-notice.mjs, the text a pending workspace update payload
// produces. The SessionStart command hook and the hooks module both use it,
// so the two say exactly the same thing.
import assert from 'node:assert/strict';
import { chatStartedAt, updateNotice } from './_update-notice.mjs';

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL ${name}\n       ${err.message}`);
  }
}

const INITIALIZED = { workspace: { initialized: true } };
const STAGED = '2026-12-01T10:00:00.000Z';
const upgrade = { action: 'upgrade', fromVersion: '1.0.0-rc.3', templateVersion: '1.0.0-rc.4', timestamp: STAGED };

test('an init payload names the init skill inside the payload', () => {
  const text = updateNotice({ manifest: { action: 'init', templateVersion: '1.0.0', timestamp: STAGED }, config: null, chatStartedAt: NaN });
  assert.equal(
    text,
    `MANDATORY: A workspace init payload (template v1.0.0) is pending at .workspace-update/.
Read .workspace-update/.claude/skills/ulysses/skills/workspace-init/SKILL.md and follow it before doing anything else.
Do not proceed with the user's request until initialization is complete.`,
  );
});

test('an upgrade payload in an initialized workspace names the update skill and both versions', () => {
  const text = updateNotice({ manifest: upgrade, config: INITIALIZED, chatStartedAt: NaN });
  assert.equal(
    text,
    `MANDATORY: A workspace upgrade payload (v1.0.0-rc.3 → v1.0.0-rc.4) is pending at .workspace-update/.
Read .workspace-update/.claude/skills/ulysses/skills/workspace-update/SKILL.md and follow it before doing anything else.
Do not proceed with the user's request until the update is complete.`,
  );
});

test('a workspace that is not initialized gets the init text whatever the manifest says', () => {
  const text = updateNotice({ manifest: upgrade, config: { workspace: {} }, chatStartedAt: NaN });
  assert.match(text, /^MANDATORY: A workspace init payload \(template v1\.0\.0-rc\.4\)/);
});

test('a templateVersion in workspace.json counts as initialized', () => {
  const text = updateNotice({ manifest: { ...upgrade, action: undefined }, config: { workspace: { templateVersion: '1.0.0-rc.3' } }, chatStartedAt: NaN });
  assert.match(text, /upgrade payload/);
});

test('no manifest: the versions read unknown', () => {
  assert.match(updateNotice({ manifest: null, config: INITIALIZED, chatStartedAt: NaN }), /\(vunknown → vunknown\)/);
});

test('a payload staged before the chat began is stale: urgent, with the hint', () => {
  const text = updateNotice({ manifest: upgrade, config: INITIALIZED, chatStartedAt: Date.parse(STAGED) + 1 });
  assert.equal(
    text,
    `MANDATORY: URGENT: This update payload has been pending since ${STAGED}. It was not completed in a previous session. A workspace upgrade payload (v1.0.0-rc.3 → v1.0.0-rc.4) is pending at .workspace-update/.
Read .workspace-update/.claude/skills/ulysses/skills/workspace-update/SKILL.md and follow it before doing anything else.
This payload survived a previous session — classify and apply the changes directly, and still run the post-update verification the skill ends with. Do not proceed with the user's request until the update is complete.`,
  );
});

test('a payload staged during the chat is not stale', () => {
  const text = updateNotice({ manifest: upgrade, config: INITIALIZED, chatStartedAt: Date.parse(STAGED) - 1 });
  assert.doesNotMatch(text, /URGENT|survived/);
});

test('nothing is claimed when either time is unknown', () => {
  assert.doesNotMatch(updateNotice({ manifest: upgrade, config: INITIALIZED, chatStartedAt: NaN }), /URGENT/);
  assert.doesNotMatch(updateNotice({ manifest: { ...upgrade, timestamp: 'garbage' }, config: INITIALIZED, chatStartedAt: Date.now() }), /URGENT/);
});

test('chatStartedAt reads the timestamp of the transcript head’s first record', () => {
  const head = `${JSON.stringify({ type: 'user', timestamp: STAGED })}\n${JSON.stringify({ timestamp: '2027-01-01T00:00:00Z' })}\n{"trunc`;
  assert.equal(chatStartedAt(head), Date.parse(STAGED));
});

test('chatStartedAt is NaN for an empty, unparsable or timestamp-less head', () => {
  assert.ok(Number.isNaN(chatStartedAt('')));
  assert.ok(Number.isNaN(chatStartedAt('{not json\n')));
  assert.ok(Number.isNaN(chatStartedAt('{"type":"summary"}\n')));
  assert.ok(Number.isNaN(chatStartedAt('null\n')));
});

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
