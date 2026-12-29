---
name: maintenance
description: Workspace maintenance — audit integrity, clean up stale context, suggest merges, and tidy away what finished work left behind (worktrees, branches, old notes). Run periodically, before /release, or when a session start says there is something to tidy.
---

# Maintenance

Keep the workspace healthy. Combines integrity auditing with active cleanup recommendations.

## Parameters
- `/maintenance` — full run (audit + cleanup)
- `/maintenance audit` — integrity checks only (read-only)
- `/maintenance cleanup` — stale context, suggested merges, reconciliation only
- `/maintenance tidy` — only what finished work left behind: worktrees, branches, empty chat records and old notes. It skips the audit and the cleanup, and follows **Tidy** below

## Audit

Read-only integrity checks. Reports problems but never modifies files.

The mechanical checks are scripted (gh:180) — run the audit and present its report:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/maintenance-audit.mjs" --root .
```

The report prints one block per section — ✓ ok lines, ✗ issues, ⚠ warnings, ℹ infos — then a result summary. Severity drives the exit code: any issue-severity finding → exit `1`, otherwise `0` (a non-zero exit is the report above it, not a crash). `--offline` skips the two network reads, section 7's registry check and section 8's forge login lookup; `--json` emits `{issues, summary}` instead of the human report when another step needs the machine-readable numbers.

Sections 1–8 below explain what the script checks, so its findings can be interpreted. Each also names what it does not carry — those residual checks Claude performs alongside the script run.

### 1. Cross-reference consistency
The script checks the CLAUDE.md skill list against `.claude/skills/` in both directions, and walks CLAUDE.md's `@`-import graph for dangling imports. A missing `local-only-*` file is info, not an issue — expected on machines that never generated it. So is a missing `CODEBASE.md` whose include outlived it: the next `/workspace-update` drops the include. An `@workspace-context/canonical.md` line left in CLAUDE.md is info too: the canonical truths load from `.claude/rules/canonical.md`, and the line loads nothing.

Semantic drift between context files — one saying "2 mandatory rules" when there are now 4, or two files contradicting each other — is not mechanically decidable; cleanup step 11's reconciliation covers it.

### 2. Frontmatter integrity
For each non-gitignored workspace-context `.md`, the script checks:
- Frontmatter parses
- `branch` references a branch that still exists
- `repo`/`repos` reference repos in workspace.json
- `lifecycle: active` untouched in 7+ days (stale candidate)
- `lifecycle: resolved` (info — confirm /complete-work has processed it)
- `confidence`, when set, is one of `high`, `medium`, `low`

### 3. Workspace structure
The script checks that workspace.json and CLAUDE.md are present and parseable, that `workspace-context/` and `.claude/rules`, `skills`, `scripts` directories exist, and that every manifest repo is cloned under `repos/`.

A `workspace-context/locked/` directory is a warning. Older scaffolds created it at that path, but canonical truths load only from `workspace-context/shared/locked/`. When it is empty, offer to delete it. When it holds files, show them and ask which belong in `shared/locked/` before moving anything. Never delete or move without the operator's yes.

It also checks the template-modification registry (`.claude/template-modifications.json`, the workspace's record of files it owns outright or deliberately edits): legacy keys still in workspace.json (`workspace.localFiles`, `workspace.templateModifications`), keys that escape `.claude/` (the registry covers `.claude/` paths only — root files are handled by their own merge paths), and registrations whose file has gone back to the template's baseline content are info — `/workspace-update` offers the cleanups. A registry that doesn't parse is a warning: its localFiles exclusions and reasons are being ignored, and the update flow stops on it.

Sessions still under the old session lifecycle are one info line. New work is always a task, so whatever sits under the sessions directory (`workspace.workSessionsDir`, default `work-sessions/`) is work from before the task lifecycle: the script counts the entries whose names do not start with a dot — an archive under `.archived/` is not a session — and names them with a pointer to `/migrate-sessions`, which inventories them and finishes, archives or removes each one with the operator. The count comes from the directory alone, read at the launcher even when the audit runs from a worktree; `workspace.sessionModel` is not consulted. The line is information, not a fault: suggest `/migrate-sessions` and leave the decision to the operator.

`workspace.disabledHooks` is where a workspace switches off a hook that the Ulysses plugin runs — each entry is a hook's name: for a command hook, its script's file name without `.mjs`; for one in the plugin's hooks module, the name `hooks/_function-hooks.mjs` lists. The script checks each entry against the hooks this template ships: a name that matches none — a typo, or a hook a later template renamed or removed — is one info line. The entry switches nothing off, so no guard is off; suggest removing it or correcting the name. That edits `workspace.json`, so the change goes in a commit.

A Claude Code too old for the plugin is a warning. The plugin's manifest names the oldest Claude Code it runs on (`engines` in `.claude/skills/ulysses/.claude-plugin/plugin.json`), and below it Claude Code takes the whole plugin off: no Ulysses skills, and none of its hooks, so nothing else explains why `/start-work` is unknown. The script reads the version from the workspace's newest transcript, as `/workspace-update` does, and warns when it is below that floor. An unknown version says nothing. The fix is to update Claude Code, which the operator does; nothing in the workspace changes.

A rule the workspace holds under both names — `{name}.md` active and a `{name}.md.skip` beside it, left by a copy where a rename was meant or by an earlier update — is one info line on the `.skip` (gh:309). Only the `.md` loads: the `.skip` beside it does nothing, and no update rewrites it, so nothing is broken. Offer to delete the `.skip`, never without the operator's yes. When an update is staged or overdue, suggest running `/workspace-update` first: it compares that copy with the template's and the baseline's before offering to delete it, which the audit does not.

`account` on `workspace.forge` or `workspace.tracker` names the GitHub account the workspace runs as (gh:278), and the script reads it where it reads `writeIdentity`. One that would refuse at an adapter — not a GitHub login, given beside a `writeIdentity`, or on a GitLab block — is an issue on `workspace.json`, and every operation of that adapter refuses until it is fixed; a block refused this way gets that issue and no account warning. The script judges the forge's type from `workspace.json` alone: an `account` on a forge whose GitLab type is only inferred from the origin passes the audit and is refused when the forge is built. The script also compares it with the account `gh` has active, read from gh's config file:

- A mismatch is a warning naming both logins. Nothing needs repairing — Ulysses's own calls and pushes already run as the workspace account — but a bare `gh` command in a chat then acts as the active one, and the 403 or 404 that follows should not be read as a permissions problem.
- A forge account over a `github-issues` tracker that has neither an `account` nor a `writeIdentity` is a warning: the tracker's issue operations still run as the active account. When the operator wants them under the workspace account too, the fix is `workspace.tracker.account`, set to the account the tracker repo belongs to; that edits `workspace.json`, so it goes in a commit.

### 4. Git state
The script covers the launcher itself: on its default branch, tracked tree clean. Untracked paths are info — gitignored content is not counted. For each project repo whose `repos.{repo}.branch` differs from its clone's origin HEAD, it adds an info finding naming both branches: task branches start from the configured one, so a stale value silently gives every task the wrong base, while an integration branch such as `develop` is a deliberate difference to leave as it is (gh:255).

It also lists leftover Claude Code agent worktrees (gh:205). A subagent with worktree isolation gets `.claude/worktrees/agent-{id}/` on a `worktree-agent-{id}` branch — in the workspace repo and in each `repos/*/`. Claude Code removes a clean one when the subagent finishes and sweeps the rest past `cleanupPeriodDays`, but the sweep keeps any worktree holding work, and a subagent that commits without pushing is exactly that, indefinitely. Per its docs, Claude Code locks a worktree while its agent runs. Each leftover is one info finding plus a `summary.agentWorktrees` entry (`--json`) carrying the facts and a scripted verdict that fails closed: `removable` is true only when the directory still matches git's record of the worktree (not prunable, toplevel intact), the worktree is clean (untracked files count as dirty), it holds no work of its own (`commitsBeyond: 0`, or only non-merge commits whose patch-ids all landed on `base` per `git cherry` — which sees rebase and cherry-pick landings `--merged` misses; a squash merge leaves patch-ids unmatched, so a squash-merged branch is deliberately not removable), it is not locked, it has been idle for over an hour (newest of the HEAD reflog entry and the directory mtime), and no chat-record task claims the branch — records that cannot be read count as unknown, not none. `reasons` lists every failed gate. Cleanup step 10 offers removal only for `removable: true` entries — the safety call is scripted, not re-derived from prose.

The remaining worktree-level checks are not carried by the script; perform them alongside it:
- Worktrees with no recent commits? (orphaned)
- Local branches with no remote tracking? (unpushed work)
- Worktrees whose branch has already been merged? (cleanup candidates)
- Orphan worktree records in project repos — run `git -C repos/{repo} worktree list` for each repo and flag any `prunable` markers. These are usually left behind when a worktree folder is removed by hand instead of with `git worktree remove`. Suggest `git worktree prune` on the affected repo.
- Task-model state (gh:146), three checks (command values go in single quotes, and a `'` inside a value is written `'\''`):
  - **Unrecorded task worktrees** — list `repos/*/.claude/worktrees/*` and `.claude/worktrees/*`, read each candidate's branch (`git -C '{path}' rev-parse --abbrev-ref HEAD`), and keep only those on a task-prefixed branch (`feature/`, `bugfix/`, `chore/`) — Claude Code's own worktrees carry other branch names, so the prefix filter skips them without guessing a name convention. Cross-reference the chat records (`node "${CLAUDE_PLUGIN_ROOT}/scripts/chat-record.mjs" --root . --list`): a task-prefixed worktree no record entry claims is *unrecorded* — it may be a legitimate no-tracker task (those are never recorded), so present it and ask before suggesting `node "${CLAUDE_PLUGIN_ROOT}/scripts/task-worktree.mjs" --root . --remove --repo '{repo}' --branch '{branch}'`.
  - **Stale record entries** — a record task entry whose worktree is gone (neither `repos/{repo}/.claude/worktrees/{slug}/` nor, for `repo: "."`, `.claude/worktrees/{slug}/` exists). Suggest `node "${CLAUDE_PLUGIN_ROOT}/scripts/chat-record.mjs" --root . --remove-task --chat '{chat}' --work-item '{workItem}' --branch '{branch}' --repo '{repo}'` (omit `--repo` or `--work-item` when the entry has none; with both omitted the removal takes every entry on the branch, whatever its repo or work item, so first check that no other entry on it has a live worktree). Always pass `--branch`: without it the removal takes every branch of the item/repo (gh:206), a sibling branch with a live worktree included.
  - **Merged but never completed** — a recorded task branch that already merged. Judge merged-ness by the forge's merged PRs for that repo, matching on head branch — never `git branch --merged`, which a squash merge (never an ancestor) silently misses. `/complete-work` never ran. Suggest running `/complete-work` for that branch (detection from the chat record finds it).

### 5. Workspace-context auto-file integrity
The script regenerates `workspace-context/index.md`, `.claude/rules/canonical.md`, and each `workspace-context/team-member/{user}/index.md` in memory and compares fingerprints — the same semantics as `build-workspace-context.mjs --check`:
- Missing or stale artifact → issue; regenerate with `node "${CLAUDE_PLUGIN_ROOT}/scripts/build-workspace-context.mjs" --write --root .`
- A missing gitignored per-user index → info (regenerated per machine, the normal fresh-checkout state)
- A `workspace-context/canonical.md` still on disk → issue: it is the old place of the generated file, and it loads canonical a second time wherever CLAUDE.md imports it. The same `--write` removes it
- A `.claude/rules/canonical.md` the builder did not write → issue: the builder never overwrites it, so canonical cannot be generated. Offer to rename that rule, then regenerate
- Canonical body over budget after trim and stub → warning, deferred to cleanup triage
- Trimmed or stubbed but within budget → info

The canonical budget is opt-in: `workspace.canonicalBudgetBytes` off (absent or `null`) means canonical ships every locked file in full and over-budget cannot occur. When set, selection walks `ok` → `trimmed` → `stubbed` → `over-budget` as the generator gives up progressively more reference content to fit: `trimmedFiles` are reference files whose `<!-- canonical:trim --> ... <!-- canonical:end-trim -->` spans were dropped, `stubbedFiles` are reference files reduced to a one-line breadcrumb. `over-budget` means the budget is still exceeded after stubbing — regeneration cannot fix it; the locked content itself needs triage via `/maintenance cleanup` (step 12). Stale wins over over-budget: a stale canonical is reported as stale, hiding any over-budget condition until it is regenerated.

Residual, not in the script: while reading the indexes, flag filename-slug-only descriptions (e.g., "project status" with no period) — usually the source file is missing a `description:` or has no usable opening sentence. Suggest adding `description:`; the index picks it up on the next regeneration.

### 6. Always-loaded context budget
The script measures everything Claude reads at launch — CLAUDE.md, its @-imports, and the active rules — against `workspace.alwaysLoadedBudgetBytes`. Rules with `paths:` frontmatter are conditional (they load only when a matching file is touched) and count separately; with no budget in workspace.json the check passes trivially.

Within budget → an OK line (`✓ Always-loaded context: 43 KB / 64 KB`). Over → a warning — the workspace still functions; this is drift, not breakage — naming the top contributors. Fixes: scope situational rules with `paths:` frontmatter, or move reference content to `shared/`.

### 7. Template freshness
The script invokes `refreshIfStale` with a 24h TTL regardless of `workspace.versionCheck.ambient` — the user explicitly ran `/maintenance` — and reports:
- `outdated` → warning: `Template v{current} → v{latest} available. Run npx @ulysses-ai/create-workspace@{latest} --upgrade.`
- `current` with a `prerelease` → info, in place of the ✓ line: `Template v{current} is up to date; release candidate v{prerelease} is available. Run npx @ulysses-ai/create-workspace@{prerelease} --upgrade.` — "release candidate" for an `rc` build, "pre-release" for a `beta` one.
- `current` → ✓ Template is up to date (v{latest})
- `unknown` → warning: could not reach the npm registry
- `skipped: 'uninitialized'` → info: workspace not initialized, freshness check unavailable

The comparison follows the workspace's channel: a stable release against `latest`, a pre-release against the higher of `latest` and its channel's dist-tag. A `prerelease` is a pre-release the workspace does not compare against — `rc` for a workspace on the newest beta, the higher of `beta` and `rc` for one on a stable release — so it is offered, never urged. It does not make the workspace outdated, the audit is the only place that reports it, and the session-start banner stays silent about it.

An `outdated` result also rewrites the `local-only-template-freshness.md` banner and the version cache, as this check always has.

### 8. Team identity
The team roster (`workspace.json` → `workspace.team`, gh:133) records who the team members are, keyed by their `team-member/` folder name, and links each name to the person's forge login, git emails and any aliases. It is opt-in. With no roster, or an empty one, nothing is checked and the section prints one ✓ line saying so. With a roster, the script reports:
- A roster that contradicts itself: an issue on `workspace.json`. Examples are an invalid key, a forge login or git email given to two members, or an alias that is also a member's name or belongs to two members. Names are compared ignoring case, since macOS and Windows treat `Alex/` and `alex/` as one folder. The merge in cleanup step 14 refuses to run until the roster is consistent. Unknown fields in an entry, such as a mistyped `gitEmail`, are warnings.
- A `team-member/` folder whose name is a member's alias: a warning. One person's context is split across two folders, and cleanup step 14 merges them. A folder no member claims is also a warning. Either add it to the roster, or list it in its owner's `aliases` so it can be merged. Folders without files are ignored, and a member with no folder yet is fine.
- This machine's identity, read at the launcher even when the audit runs from a worktree: warnings when `workspace.user` is an alias (switch with `team-roster.mjs --set-user {owner}`) or is missing from the roster, and when the git email or the forge login belongs to a different member. A git email nobody claims, from a member who has emails recorded, is also a warning — most likely a wrong `git config user.email` — and it offers the config fix before the option to record the address. An email from a member with none recorded, or a forge login the roster doesn't have yet, is an info suggesting `team-roster.mjs --add {user} --email …` / `--forge …`.
- With no `account` set on either block and no `writeIdentity` on either: an info when `workspace.user`'s roster entry holds a forge login that is not the account `gh` has active (gh:278). It is the shape of someone who keeps this workspace's repos on another of their accounts, and it names the setting for that, `workspace.forge.account` — and `workspace.tracker.account` too over a `github-issues` tracker, which sets its own. It is a hint, not drift — ask whether the repos belong to that login before offering to set it, and put the change in a commit, since it edits `workspace.json`. The script leaves it out when the forge is off, when it is GitLab's by `type` or by a `host` with no `type`, and when the identity findings above have already reported the machine as signed in as another member.

The forge login comes from `gh api user` (`glab api user` for `workspace.forge.type: "gitlab"`). It is the one network read here, and `--offline` skips it. The active account comes from gh's config file (`gh config get -h github.com user`), which is no network read, so `--offline` keeps the checks that compare with it — this one and section 3's. The session-start hook prints the same machine warnings at every launch, apart from the forge login, and says at once when gh's active account is none of the workspace's.

## Cleanup

Active recommendations. Flags problems and suggests fixes, but asks before acting.

### 9. Component age check

Scan the following file sets for a YAML frontmatter `updated:` field:
- `.claude/rules/*.md` (active rules only — `.md.skip` files are included too, since the rule content can still drift)
- `.claude/skills/*/SKILL.md` (the workspace's own skills)
- `.claude/skills/ulysses/skills/*/SKILL.md`, `.claude/skills/ulysses/agents/*.md` and `.claude/skills/ulysses/hooks/*.mjs` (the Ulysses plugin's)

For each file that has an `updated:` field, compute the age in days from today. If the age exceeds 180 days, flag the file as a stale component candidate. Print the file name, the `updated:` date, and the age in days so the contributor knows how far the file has drifted.

Files without an `updated:` field are skipped — the check is opt-in and activates the discipline incrementally as contributors add frontmatter to the files they own. To start tracking a file, add `updated: <today>` to its frontmatter; the check will surface it if it goes stale.

When stale candidates are found, surface them as warnings in the output format and link to `config-review.md.skip` (in `.claude/rules/`) as the opt-in rule that documents the review cadence and rationale.

### 10. Stale context
- Ephemeral files not updated in 7+ days — suggest resolve, update, or archive
- Sessions still under the old session lifecycle (audit section 3's info line) — suggest `/migrate-sessions`, which finishes, archives or removes each one with you
- Unrecorded task-prefixed worktrees (no chat-record entry claims them; may be no-tracker tasks) — ask, then suggest `task-worktree.mjs --remove`
- Leftover Claude Code agent worktrees (gh:205) — the audit script's info findings (or `summary.agentWorktrees` via `--json`) carry each one's facts with a scripted `removable` verdict and the `reasons` behind it. Offer removal one worktree at a time, always asking first, and only for entries marked `removable: true` — the script has already verified the directory matches git's record of the worktree, it is clean (untracked files count as dirty), it holds no work of its own (`commitsBeyond: 0`, or only non-merge commits whose patch-ids all landed on the base per `git cherry`; a squash merge leaves patch-ids unmatched and is deliberately not removable), it is unlocked, idle for over an hour, and claimed by no chat-record task. Never widen these criteria by hand. For `removable: false` entries, report the `reasons` and leave the worktree alone — locked means locked: Claude Code considers an agent running, and nothing in this flow overrides it. Removal, run from the launcher root, is `git -C <repo-dir> worktree remove <absolute-path>` (never `-f` — a refusal means the worktree no longer matches the recorded facts) then `git -C <repo-dir> branch -D <branch>`, with `<repo-dir>` the owning repo — the workspace root itself for `repo: "."`, `repos/{repo}/` otherwise — and `<absolute-path>` the entry's `absolutePath` fact. Never touch task worktrees: task-prefixed branches never reach the agent list, and claimed agent branches are already excluded by the script.
- Chat-record task entries whose worktree is gone — suggest `chat-record.mjs --remove-task`
- Recorded task branches already merged (per the forge's merged PRs, not `git branch --merged`) — suggest `/complete-work`
- Braindumps that overlap significantly — suggest merging (e.g., "workspace-branching.md and persistent-work-sessions.md cover the same topic")
- Handoffs referencing deleted branches — suggest resolve or remove

### 11. Context reconciliation
- Read recent workspace-context writes (last session or last N files by updated date)
- For each, scan other workspace-context files for references that are now stale
- Surface: "{file} says X but {newer-file} now says Y. Update {file}?"
- This is the capture-time cross-check, run retroactively instead of inline

### 12. Canonical budget triage

This step runs only when a canonical budget is set (`workspace.canonicalBudgetBytes` holds a number) and the post-regen `--check` from the cleanup regen pass (Flow step 4) still reports `selectionStatus: 'over-budget'`. With the budget off — absent or `null` in workspace.json — `--check` can never report over-budget, so this step is unreachable. Skip it too if the regular regen pass cleared the budget, or if `--check` was already `ok`, `trimmed`, or `stubbed` after that pass.

The rest of cleanup is suggestion-list-with-confirmation: surface a candidate, ask before applying, move on. Triage is the one meaningfully more interactive surface in `/maintenance`. It runs as a small REPL: present the budget state and a triage menu, take one action, re-run `--check`, present the menu again with the new state. No suggestion is auto-applied; every action is the user's choice.

Inputs to gather before the first menu render:

- The `canonical` block from the `--check` JSON: `budget`, `current`, `overBy`, `selectionStatus`, `trimmedFiles`, `stubbedFiles`.
- Each `workspace-context/shared/locked/*.md` file with its on-disk byte size and frontmatter `priority`.
- Per file, a list of `## Section heading` spans with byte sizes — use a simple `^## ` boundary scan, not a full markdown AST. Locked files are short and shallow enough that the naive split is sufficient; if a file ever has nested headings that confuse it, fall back to opening the file in an editor (option `[c]` below).

Render the state and present this menu:

```
Canonical budget: 40960 bytes. Current: 47802 bytes. Over by 6842 bytes.

Locked files by size:
  1. project-status.md           (priority: reference, 18432 bytes)  ← stubbed in canonical
  2. post-release-discipline.md  (priority: critical, 12104 bytes)
  3. naming-conventions.md       (priority: critical,  4218 bytes)
  4. cross-platform.md           (priority: critical,   702 bytes)
  5. product-bias-risk.md        (priority: critical,  1346 bytes)

Largest sections in priority:critical files (eligible for promotion to reference or trim markers):
  - project-status.md > "What's Built" (5120 bytes)
  - post-release-discipline.md > "Backstop: branch protection" (3892 bytes)
  - post-release-discipline.md > "Why" (2104 bytes)

Triage (one at a time):
  [a] Demote a file from critical to reference
  [b] Add canonical:trim markers around a specific section
  [c] Open a locked file in the editor for manual edits
  [d] Skip — accept the over-budget warning
  [q] Done
```

For each chosen action:

- **`[a]` Demote.** Ask which file. Rewrite its frontmatter `priority: critical` → `priority: reference`. No body changes. Re-run `--check`, re-render the menu with the new state.
- **`[b]` Add trim markers.** Ask which `file > section`. Wrap the section by inserting `<!-- canonical:trim -->` on its own line just before the section heading and `<!-- canonical:end-trim -->` on its own line just after the section's last line (the line before the next `^## ` heading or EOF). Re-run `--check`, re-render.
- **`[c]` Open in editor.** Print the file path and pause. The user edits manually, returns, and confirms — then re-run `--check` and re-render.
- **`[d]` Skip.** Accept the over-budget state for this run; record the acknowledgement in the run summary. Audit will continue to surface the warning on subsequent runs.
- **`[q]` Done.** Exit triage. Report the final `--check` status as the run result.

Trim markers and demotions only matter for `priority: reference` files — `<!-- canonical:trim -->` spans on a `priority: critical` file are inert until the file is demoted. The triage flow never auto-decides which file to demote or which section to wrap; it surfaces the data, presents options, and waits.

### 13. Forge configuration

Read `workspace.json`. If `workspace.tracker?.type === 'github-issues'` and `workspace.forge` is unset, emit a notice (not an error):

```
ℹ workspace.json has tracker.type='github-issues' but no workspace.forge field.
  Skills default to GitHub forge operations; add `"forge": {"type": "github"}`
  to workspace.json to make the choice explicit. See .claude/rules/forge-operations.md.
```

This is migration guidance for workspaces created before the `forge` field landed — the field is back-compat with a sensible default, so the unset case is not a bug, just an opportunity to make the implicit explicit. If `workspace.forge.type` is set to a value with no adapter at `.claude/skills/ulysses/scripts/forges/{type}.mjs`, that IS an error and goes in the Issues section.

### 14. Team roster

Act on section 8's findings, one at a time, asking first.

- **Alias folder.** Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/team-roster.mjs" --merge-alias '{alias}' --root .` (a dry run) and show the plan. It lists the files to move into the owner's folder, the generated `index.md` to drop, and any `references` to the old folder elsewhere in the tree. A `conflicts` entry blocks the merge, and `--apply` refuses while any remain. Usually the same path exists in both folders, or two names differ only in case (one file on macOS and Windows): ask which copy to keep. An entry with no `to` is a tracked file deleted from disk: restore it or `git rm` it. Once none remain, and on yes, re-run with `--apply`. Tracked files move with `git mv` so their history follows them, local-only drafts are renamed, symlinks move as links, and `author: {alias}` frontmatter becomes the owner. If it stops part-way, it says how many files moved; fix the cause and run `--apply` again, which picks up where it stopped. Update the listed `references` by hand, then commit the move on a `chore/` branch and open a PR, like any other change. The owner's teammates get the move when they pull. A teammate whose machine is still set to the alias sees a session-start warning with the `--set-user` command that repoints it.
- **Orphan folder.** Ask whose it is. Either add it as a member (`team-roster.mjs --add {folder} --root .`), or add it to the owner's `aliases` and treat it as an alias folder.
- **This machine.** For a `workspace.user` that is an alias, offer `team-roster.mjs --set-user {owner} --root .`. It writes `.claude/settings.local.json`, repoints `CLAUDE.local.md` and regenerates the indexes; restart Claude Code afterwards so the new context loads. For an unknown git email, ask which it is: a mistake (offer `git config user.email '{recorded}'` in the repos it affects, and check the unpushed commits for the wrong author) or a new address (offer the `--add` command). For an email or login to record, offer the `--add` command from the finding. That edits `workspace.json`, so it goes in a commit.
- **No roster yet.** On a workspace with more than one `team-member/` folder, suggest starting one: `team-roster.mjs --add {name} --name "{display name}" --detect --root .` for yourself, and an entry per teammate (`--forge` and `--email` where known, `--alias` for any folder that is really theirs). Never guess who owns a folder from git history. Whoever created a folder's files is not necessarily its owner: a teammate may have extracted someone else's context. Ask.

### 15. Health metrics
- Canonical budget — read from the audit script's section 5 outcome (the same regenerate-and-compare it already ran). When a budget is set, reported as `current / budget` bytes with the selection status (e.g., `full`, `2 reference files trimmed`); over-budget cases are deferred to the cleanup triage flow rather than re-reported here. When off, report the step 5 one-liner: `• Canonical budget: off (alwaysLoadedBudgetBytes covers the total)`.
- Always-loaded context — read from the audit script's section 6 outcome, reported the same way (`current / budget` bytes); over-budget is already surfaced as a warning there.
- Number of ephemeral files — flag if accumulating without resolution
- Session log stats (if `workspace-scratchpad/session-log.jsonl` exists):
  - Sessions without capture
  - Average session length
  - Compaction-to-capture ratio

## Tidy

`/maintenance tidy` clears what finished work left behind. A full `/maintenance` run ends with it too. It is short on purpose: one scan, one list, one yes, then the notes.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/tidy.mjs" --root '{launcher-root}'
```

`{launcher-root}` is the path on the SessionStart hook's `Workspace root:` line, and `{chat}` below is the name on its `Chat record:` line. The launcher is the main checkout: from a chat that sits in a worktree of the workspace, pass the checkout above `.claude/worktrees/`.

The script decides what is finished, and its header says by which rules. Never widen them by hand, and never remove an item another way because the script refused it.

1. **Show `finished` as one list, and ask once for all of it.** Group it by worktrees, branches (here and on the forge) and chat records. For a worktree, name the branch that goes with it, and every file in `copies`: those exist nowhere else, and are copied to this chat's folder before the worktree goes. A deleted forge branch is gone for the whole team, so say which ones are on the forge. The operator may leave items out. On a yes, pass the agreed ids:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/tidy.mjs" --root '{launcher-root}' --chat '{chat}' --apply '{id}' --apply '{id}'
   ```

   The script scans again before it removes anything, so an item that changed since the list was made is refused. Report what is in `done`, with each `copiedTo` folder, and what is in `refused`, with its reason.

2. **Then the old notes, sorted into promote, keep and delete.** Skip this when `notes` is empty. Read them first, and suggest one of the three for each, with half a line of why:
   - **Promote** what a teammate or a later chat would need: a decision and its reasons, research not written down elsewhere. `/promote` moves it.
   - **Keep** what belongs to work that is not finished, and anything you cannot judge.
   - **Delete** what is spent: a plan whose work has merged, a PR body, a `compaction-*.md` summary whose points are captured elsewhere. A note is the only copy, so nothing brings it back: say so, and ask before deleting. On a yes, pass the `note:` ids to `--apply` as above.

   With many notes, go chat by chat instead of listing every file.

3. **Last, name what is `uncertain`,** with the reasons the script gives, and `skipped` if it holds anything. These are never part of the yes. For one the operator wants gone all the same, say what would be lost, and leave it to them.

With nothing in `finished` or `notes`, say so in one line and stop.

## Output Format

```
/maintenance results:

Issues (3):
  ✗ workspace-context/team-member/alice/old-handoff.md references branch feature/old
    but that branch was deleted
  ✗ 2 inflight files exist but no open task owns them (orphaned?)
  ✗ Canonical exceeds budget: 47 KB / 40 KB. 2 reference files were stubbed;
    canonical is still 6.8 KB over. Run /maintenance cleanup to triage.

Warnings (2):
  ⚠ workspace-context/team-member/alice/workspace-analytics.md not updated in 8 days
  ⚠ Worktree repos/my-app/.claude/worktrees/old-feature has no commits in 5 days

Cleanup suggestions (2):
  ⊕ workspace-branching.md and persistent-work-sessions.md overlap
    significantly — merge into one?
  ⊕ onboarding.md still says "/braindump side" but /aside replaced it — update?

OK (6):
  ✓ All CLAUDE.md skill references valid
  ✓ Workspace structure matches rule
  ✓ workspace.json repos all present
  ✓ Canonical: 17 KB / 40 KB (full)
  ✓ Always-loaded context: 43 KB / 64 KB
  ✓ Template is up to date (v0.14.0)
```

## Flow

1. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/maintenance-audit.mjs" --root .` and present its report — it carries audit sections 1–8. Add `--offline` when there is no network (it skips section 7 and section 8's forge login lookup), or `--json` when step 15's health metrics or cleanup step 10's agent-worktree pass want the machine-readable `summary.canonical` / `summary.alwaysLoaded` / `summary.agentWorktrees` numbers.
2. Perform the residual checks the script does not carry — the worktree-level git checks from audit section 4 (orphaned worktrees, unpushed branches, merged worktrees, prunable worktree records, the task-model checks against `chat-record.mjs --list`).
3. Read session-log.jsonl if it exists (feeds step 15's session log stats)
4. If cleanup mode: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/build-workspace-context.mjs" --check --root .` — exit `0` = clean (and within budget when one is set), `1` = artifact missing or stale, or canonical still at its old path → regenerate with `--write`, unless the JSON carries `blocked`: then a file the builder did not write is in the way, and it has to be renamed or moved first, as step 5 of the audit says, `2` = artifacts current but canonical body over budget (only possible with a budget set). The `canonical` block in the JSON drives the triage decision; `"budget": null` means the canonical budget is off. Then compare context files pairwise for overlap and scan for stale cross-references; if the post-regen `--check` reports `over-budget`, enter the canonical-budget triage flow described in cleanup step 12.
5. Compile and present findings grouped by severity (Output Format above): the script's findings plus the residual checks, with cleanup suggestions from steps 3–4 folded in.
6. On a full run, go on with **Tidy**. `/maintenance tidy` is that section alone, without steps 1–5; `audit` and `cleanup` leave it out.

## Notes
- Audit mode is always read-only — never modifies files
- Cleanup and tidy ask before acting on any suggestion
- Run before /release to catch drift before it compounds
- Run after long gaps between sessions to surface stale context
- Consider running at the start of each work session
