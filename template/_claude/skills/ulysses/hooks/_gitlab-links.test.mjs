#!/usr/bin/env node
// Tests for _gitlab-links.mjs, the pure half of the GitLab link previews in
// the hooks module (register.tsx). The module's own tests, register.test.tsx,
// cover asking glab and drawing.
// Run: node template/_claude/skills/ulysses/hooks/_gitlab-links.test.mjs
import { age, findLinks, lacksApprovals, previewQuery, previewText, readPreviews, usesGitlab } from './_gitlab-links.mjs';

let failed = 0;
let passed = 0;
function check(actual, expected, label) {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a === b) passed++;
  else {
    failed++;
    console.error(`  FAIL: ${label}\n    expected: ${b}\n    got:      ${a}`);
  }
}

// === Does the workspace use GitLab? ===
const ws = (workspace, remote) => ({ workspace, repos: remote ? { app: { remote } } : {} });
check(usesGitlab(ws({ forge: { type: 'gitlab' } })), true, 'a GitLab forge');
check(usesGitlab(ws({ forge: { type: 'github' }, tracker: { type: 'gitlab-issues' } })), true, 'a GitLab tracker beside a GitHub forge');
check(usesGitlab(ws({ forge: false, tracker: { type: 'gitlab-issues' } })), true, 'a GitLab tracker with the forge off');
check(usesGitlab(ws({ forge: { type: 'github' }, tracker: null }, 'https://gitlab.com/a/b.git')), false, 'a forge that says GitHub is taken at its word');
check(usesGitlab(ws({}, 'https://gitlab.com/a/b.git')), true, 'no forge type: an https gitlab.com remote');
check(usesGitlab(ws({}, 'git@gitlab.com:a/b.git')), true, 'no forge type: an scp-style gitlab.com remote');
check(usesGitlab(ws({ forge: { host: 'Git.Example.com' } }, 'ssh://git@git.example.com:2222/a/b.git')), true, 'no forge type: a remote on the configured host');
check(usesGitlab(ws({}, 'https://github.com/a/b.git')), false, 'no forge type: a GitHub remote');
check(usesGitlab(ws({}, 'https://gitlab.com.example.org/a/b.git')), false, 'a host that only starts like gitlab.com');
check(usesGitlab(ws({ forge: false }, 'https://gitlab.com/a/b.git')), false, 'the forge switched off');
for (const config of [null, {}, { workspace: null }, { workspace: 'x', repos: null }, { repos: { app: null } }]) {
  check(usesGitlab(config), false, `an unusable config: ${JSON.stringify(config)}`);
}

// === Finding links ===
const MR = 'https://gitlab.com/acme/tools/api/-/merge_requests/12';
const TICKET = 'https://gitlab.com/acme/tools/api/-/work_items/7';
const keys = (text) => findLinks(text).map((link) => link.key);
check(keys(`[x](${MR}), ${TICKET} and ${MR}#note_3`), ['gitlab.com/acme/tools/api!12', 'gitlab.com/acme/tools/api#7'], 'each item once, in order');
check(keys('https://git.example.com:8443/a/b/-/issues/3'), ['git.example.com:8443/a/b#3'], 'a self-managed host with a port');
check(keys('https://github.com/a/b/pull/3 https://gitlab.com/a/b/-/pipelines/9 https://gitlab.com/a/b'), [], 'other addresses');
check(keys(`\`${MR}\`\n\`\`\`\n${TICKET}\n\`\`\`\n~~~\n${TICKET}\n~~~`), [], 'code is not looked at');
check(keys(`\`\`\`\n${MR}`), [], 'nor a fence still open');
check(findLinks(Array.from({ length: 30 }, (_, i) => `https://gitlab.com/a/b/-/issues/${i + 1}`).join(' ')).length, 20, 'at most 20 a reply');

// === The query ===
const links = findLinks(`${MR} ${TICKET}`);
const query = previewQuery(links);
check(query.startsWith('query{r0:project(fullPath:"acme/tools/api"){mergeRequest(iid:"12"){'), true, 'a read-only query, an alias per link');
check(query.includes('r1:project(fullPath:"acme/tools/api"){issue(iid:"7"){'), true, 'a ticket is asked as an issue');
check(query.includes('approvalsLeft'), true, 'approval counts are asked for');
check(previewQuery(links, { approvals: false }).includes('approvals'), false, 'and left out for Community Edition');
check(lacksApprovals(`{"errors":[{"message":"Field 'approvalsRequired' doesn't exist on type 'MergeRequest'"}]}`), true, 'its refusal is recognized');
check(lacksApprovals('glab: 401 Unauthorized'), false, 'another failure is not');

// === The answer ===
const mrNode = {
  title: 'Fix [the] login', state: 'opened', draft: false, createdAt: '2026-12-23T00:00:00Z', author: { username: 'sam' },
  diffStatsSummary: { additions: 5, deletions: 2, fileCount: 3 }, headPipeline: { status: 'WAITING_FOR_RESOURCE' },
  approved: false, approvalsRequired: 2, approvalsLeft: 1, resolvableDiscussionsCount: 4, resolvedDiscussionsCount: 1,
};
const ticketNode = {
  title: 'Login\u001b[31m fails', state: 'closed', createdAt: '2026-12-22T00:00:00Z', author: { username: 'kim' },
  assignees: { nodes: [{ username: 'sam' }] }, labels: { nodes: [{ title: 'bug' }, { title: 'backend' }] },
};
const answer = (mr, ticket) => JSON.stringify({ data: { r0: { mergeRequest: mr }, r1: { issue: ticket } } });
const [mr, ticket] = readPreviews(links, answer(mrNode, ticketNode));
check([mr.state, mr.author, mr.changes], ['open', 'sam', '+5 −2 · 3 files'], 'a merge request: state, author, changes');
check(mr.status, ['pipeline waiting for resource', '1/2 approvals', '3 unresolved'], 'its pipeline, approvals and threads');
check([ticket.state, ticket.people, ticket.changes], ['closed', '@sam · bug, backend', null], 'a ticket: state, assignees, labels');
check(ticket.title, 'Login [31m fails', 'control characters never reach a terminal');
check(readPreviews(links, answer({ ...mrNode, draft: true }, null)).map((p) => p?.state ?? null), ['draft', null], 'a draft; a ticket GitLab does not know');
check(readPreviews(links, answer({ ...mrNode, state: 'merged', draft: true }, null))[0].state, 'merged', 'merged wins over draft');
const bare = readPreviews(links, answer({ title: 'T', state: 'opened', approved: true }, { title: 'U', state: 'opened' }));
check([bare[0].changes, bare[0].status, bare[0].author], [null, ['approved'], ''], 'fields the host leaves out are left out');
check(bare[1].people, null, 'a ticket with nobody on it and no labels');
for (const out of ['', 'not json', 'null', '{"data":null}', '{"errors":[]}']) {
  check(readPreviews(links, out), [null, null], `no answer in ${JSON.stringify(out)}`);
}

// === Age ===
const now = Date.parse('2026-12-23T12:00:00Z');
check(['2026-12-23T11:39:00Z', '2026-12-23T05:00:00Z', '2026-12-22T00:00:00Z', '2026-12-13T12:00:00Z', '2026-12-23T12:05:00Z'].map((t) => age(Date.parse(t), now)),
  ['21m ago', '7h ago', '36h ago', '10d ago', '0m ago'], 'minutes, hours, days, and a clock running behind');
check(age(NaN, now), '', 'an unknown time says nothing');

// === The text ===
const draw = (text) => previewText(text, (key) => (key.endsWith('!12') ? mr : key.endsWith('#7') ? ticket : null));
const TITLED = `🟢 [acme/tools/api!12 · Fix \\[the\\] login](${MR})`;
check(draw(`See ${MR}, then **${MR}**.`), `See ${TITLED}, then **${TITLED}**.`, 'a bare address gets its name and title; punctuation stays outside');
check(draw(`<${MR}>`), TITLED, 'an address in angle brackets');
check(draw(`[${MR}](${MR})`), TITLED, 'a link whose words are its address');
check(draw(`[!12](${MR}) [api!12](${MR}) [MR !12](${MR})`), ['!12', 'api!12', 'MR !12'].map((w) => `🟢 [${w} · Fix \\[the\\] login](${MR})`).join(' '), 'words that only name the item get the title');
check(draw(`[the login fix](${MR}#note_3)`), `🟢 [the login fix](${MR}#note_3)`, 'words of its own are kept, with the mark alone');
check(draw(`[x](${MR} "hint")`), `🟢 [x](${MR} "hint")`, 'a quoted title is kept');
for (const [text, label] of [
  [`\`${MR}\` and\n\`\`\`\n[!12](${MR})\n\`\`\``, 'code'],
  [`![shot](${MR})`, 'an image'],
  [`[a [nested] name](${MR})`, 'words with brackets in them'],
  [`[ref]: ${MR}`, 'a reference definition'],
  [`<a href="${MR}">x</a>`, 'an HTML attribute'],
  ['[!3](https://gitlab.com/a/b/-/merge_requests/3)', 'a link with no preview'],
  [`[see ${MR}](https://example.com/x)`, 'a GitLab address inside another link'],
  ['[#3](https://github.com/a/b/pull/3)', 'a GitHub link'],
]) check(draw(text), text, `left as written: ${label}`);
const long = previewText(MR, () => ({ ...mr, title: '🎉'.repeat(60) }));
check(long, `🟢 [acme/tools/api!12 · ${'🎉'.repeat(49)}…](${MR})`, 'a long title is cut between characters');

console.log(`Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
