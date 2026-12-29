---
name: migrate-sessions
description: Drain the work sessions a workspace still holds under the old session lifecycle, one at a time with the operator — finish a session's work through task-pr.mjs, archive it, or remove an empty shell. The drain script is restored from the workspace's own git history rather than shipped; nothing is deleted or pushed without the operator's yes.
---

# Migrate Sessions

Before the task lifecycle, work lived in sessions: a folder at `work-sessions/{session}/` (the sessions directory is `workspace.workSessionsDir`), holding the workspace worktree at `workspace/`, a nested worktree per project repo at `workspace/repos/{repo}/`, and a `session.md` tracker. New work is a task now, and no skill resumes a session, so every entry under the sessions directory is work from before the task lifecycle. This skill is how each one leaves it: landed through a pull request, archived, or removed when it is an empty shell. The session-start hook and the maintenance audit count what is left until the directory holds nothing but `.archived/`.

Rules that hold throughout:

- **This workspace only.** Never read, inventory or act on any other workspace or directory, even when asked to "do them all". Each workspace drains itself, by its own operator.
- **From the launcher root only**, never from a session folder or another worktree, and never the session that hosts this chat.
- **One session at a time, the operator decides.** The inventory proposes; it never decides. Lay out each session's evidence and ask.
- **Nothing is lost.** Archive moves, it never deletes. Deleting an archive is the operator's call (last section). A force push, an unbacked archive or archiving uncommitted work happens only on an explicit yes that names the session or branch.
- **Never push to a remote the operator does not own** — a third-party upstream, a read-only mirror, a push URL they don't recognise.

> **Quoting.** Command values go in single quotes, and a `'` inside a value is written `'\''`: chat text in double quotes would let `$(…)` or backticks run before the command starts.

## 1. Restore the drain script

The scripted drain, `migrate-sessions.mjs`, shipped with the template through v0.31.0-beta.0 and was then taken out of the package: only a workspace that still holds sessions needs it, and such a workspace usually has it in its own git history. Restore it from there, in a read-only checkout beside the launcher, so everything it imports comes with it.

1. **Clear a leftover checkout.** If `workspace-scratchpad/drain-tooling` is still registered from an interrupted run (`git worktree list` names it), remove it first with `git worktree remove --force 'workspace-scratchpad/drain-tooling'`. It is a read-only checkout of history; nothing of the operator's lives there.
2. **Find the last commit of this workspace that had it.** Renames count, so the commit that moved it into the plugin is found too. `--full-history` looks inside merged branches as well: an update merged with a merge commit may have added the script and taken it away again on its own branch, and without the flag git passes over that branch, because the merge looks no different from the commit before it:
   ```bash
   git log -1 --full-history --format=%H --diff-filter=AMR -- ':(glob).claude/**/migrate-sessions.mjs'
   ```
3. **If that printed a commit**, check it out detached under the scratchpad (gitignored) and find the script in it:
   ```bash
   git worktree add --detach 'workspace-scratchpad/drain-tooling' '{commit}'
   git -C 'workspace-scratchpad/drain-tooling' ls-files -- ':(glob).claude/**/scripts/migrate-sessions.mjs'
   ```
   `{drain}` below is `workspace-scratchpad/drain-tooling/` followed by the path that printed.
4. **Check that it is recent enough.** The steps below rely on gates the script gained by v0.23.3: the refusal to archive unbacked commits, `--allow-unbacked`, `--remove-shell`, and the refusal to push backups where the push URL differs from the fetch URL. A workspace that went from an early version straight to a late one holds an older script in its history. Both flags must appear in it, so each of these must print a count above 0:
   ```bash
   grep -c -e '--remove-shell' '{drain}'
   grep -c -e '--allow-unbacked' '{drain}'
   ```
   When either prints 0, the script predates those gates: remove the checkout (`git worktree remove 'workspace-scratchpad/drain-tooling'`) and take the next step instead.
5. **If the history has none, or only an old one**, ask the operator before downloading anything, then fetch the last package that carries it:
   ```bash
   npm pack '@ulysses-ai/create-workspace@0.31.0-beta.0' --pack-destination 'workspace-scratchpad'
   tar -xzf 'workspace-scratchpad/ulysses-ai-create-workspace-0.31.0-beta.0.tgz' -C 'workspace-scratchpad'
   ```
   `{drain}` is then `workspace-scratchpad/package/template/_claude/skills/ulysses/scripts/migrate-sessions.mjs`.
6. **When neither is possible**, drain by hand: read the script at its last release, `template/_claude/skills/ulysses/scripts/migrate-sessions.mjs` at tag `v0.31.0-beta.0` of `ukt-solutions/create-ulysses-workspace`, to learn what each mode checks, and carry those checks out with git. Every rule above still holds, and every command that changes anything is shown to the operator before it runs.

Read the comment block at the top of `{drain}` before the first run: it documents the modes and flags of the version you restored, and it is the reference for the steps below. Run every mode from the launcher with `--root .` — the script acts on the root it is given, never on the checkout it sits in.

## 2. Inventory

```bash
node '{drain}' --inventory --root .
```

Read-only. Present its table and each session's proposal with its reasons and warnings, as proposals. Weigh in particular:

- **Per-remote state** on each worktree (`same`, `ahead +N`, `behind -N`, `diverged +N/-M`, `not-fetched`) and every `unbacked` warning — they change what Finish and Archive mean. Read the remote URLs it lists before any backup decision: `origin:none` means that remote holds no copy of the branch, not that there is no remote.
- **Fetch age.** A `stale-fetch` warning means the counts ride on refs from an old fetch. Re-run with `--inventory --fetch`, which only updates remote-tracking refs.
- **Open chats.** `chat open?` means a chat may still be working in the session: confirm with the operator before proposing Archive. An idle record with no recent activity is stale, not live.
- **`foreign` entries** (symlinked) and **external worktrees** (outside the workspace root) belong to no session. Never act on them — `git worktree prune` included, which has no path filter.

## 3. Decide each session

Each session leaves one of three ways. A session still being worked (ACTIVE, or UNKNOWN) is neither finished nor archived on a guess: ask whether its work is at a stopping point; if not, it stays for a later run.

### Finish — land the work through the task lifecycle

Typical for MERGEABLE, and the default offer for READY_TO_COMPLETE. The session's worktrees stay where they are; every git command runs in them. `{branch}` is the session branch (one name in every repo), `{worktree}` the workspace worktree `work-sessions/{session}/workspace` or a nested one under it. First say what the inventory implies: a **diverged** remote means the push after the rebase is rejected, and `--force-with-lease` runs only on an explicit yes naming the branch; a **dirty** worktree is committed or discarded first; a worktree on **another branch** stops Finish until the operator reconciles it.

1. **Goal sub-branches.** When a `goal-*.md` sits at the top of the workspace worktree, every `{branch}-*` sub-branch must already be merged into `{branch}` (`git -C '{worktree}' merge-base --is-ancestor '{sub}' '{branch}'`). An unmerged one stops Finish until the operator merges or closes it.
2. **Session artifacts.** `session.md` and every `design-*.md`, `plan-*.md`, `goal-*.md`, `research-*.md` and `crossref-*.md` at the top of the workspace worktree must not reach the default branch. Offer to graduate some — copy each into `workspace-context/shared/` or `workspace-context/team-member/{user}/` with a `description:` frontmatter, rebuild the catalogs (`node "${CLAUDE_PLUGIN_ROOT}/scripts/build-workspace-context.mjs" --write --root 'work-sessions/{session}/workspace'`), stage both places they are written to (`git -C 'work-sessions/{session}/workspace' add workspace-context/ .claude/rules/canonical.md`) and commit — or to discard them, on a confirmation naming each file. Then remove them all with `git rm` and commit.
3. **Rebase** each worktree onto its base: `git -C '{worktree}' fetch origin`, then `git -C '{worktree}' rebase 'origin/{defaultBranch}'`; a local-mode repo rebases onto its local default branch. On conflicts, stop and show them — never auto-resolve.
4. **Open the PRs with `task-pr.mjs`**, never `gh pr` directly. Write one body per forge repo to `workspace-scratchpad/migrate-pr-{session}-{repo}.md` (`{repo}` is `workspace` for `.`): what changed and why, then a `## Verification` section. Then:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/task-pr.mjs" --create --root . --branch '{branch}' \
     --repo '.' --repo '{repo}' \
     --worktree '.=work-sessions/{session}/workspace' \
     --worktree '{repo}=work-sessions/{session}/workspace/repos/{repo}' \
     --work-item '{workItem}' \
     --body-file '.=workspace-scratchpad/migrate-pr-{session}-workspace.md' \
     --body-file '{repo}=workspace-scratchpad/migrate-pr-{session}-{repo}.md' \
     --out 'workspace-scratchpad/migrate-prs-{session}.json'
   ```
   One `--repo`, `--worktree` and `--body-file` per project repo; omit `--work-item` when the session has none. A rejected non-fast-forward push asks before `--force-with-lease`.
5. **Merge under the approval policy:** `task-pr.mjs --checks`, then `--merge` with the same `--prs` file (and `--work-item`, which closes the issue). Under `mergeApproval: "ask"` ask once; under `"operator"` report the links and stop; when every entry says `"auto"`, merge without asking. When every repo came back `empty` there is nothing to merge: say so, leave the issue for the operator to decide, and go to step 6. A declined or failed merge leaves the session exactly as it is.
6. **Archive** once every PR has merged, or every repo came back `empty`: `node '{drain}' --archive --session '{session}' --root .`. A squash merge leaves the branch's own commits on no remote, so the archive reports them unbacked; their content is on the default branch, and `--allow-unbacked` is then an accurate record — passed only on the operator's yes naming the session.

### Archive — take it out of the way, destroying nothing

Typical for ABANDONED, an orphan shell that still holds files, or a session the operator gives up on.

1. **Clear uncommitted work.** The archive refuses while a worktree has uncommitted or untracked changes. Commit them to the session branch, discard them explicitly, or — on an explicit yes — pass `--allow-uncommitted`. Commit before the backup: it covers committed tips only, so anything archived with `--allow-uncommitted` is in no backup — say so before the operator chooses it.
2. **Offer a backup.** `node '{drain}' --backup --session '{session}' --root .` tags the tips locally and pushes nothing; for a repo whose only remote is not the operator's, that local tag is the backup. `--remote` lists, per repo, the tag and the exact push URL it would use, and pushes only with `--remote-allow '{repo}={remote}'` per repo the operator confirms they own — approve against the push URL, not the fetch URL. `--remote-allow-all` only when every listed URL is theirs. Declining is fine, but explicit.
3. **Archive on an explicit yes naming the session:** `node '{drain}' --archive --session '{session}' --root .`, adding `--allow-unbacked` only as the recorded decline of step 2, after showing the operator the unbacked counts its refusal prints. A refusal for a submodule checkout or a worktree of a repository outside this workspace has two ways out: Finish, which moves nothing, or a reconciliation by hand. The folder moves to `{sessions}/.archived/{session}--{timestamp}/` with every commit, file and worktree link intact. Relay every refusal and warning it prints, and say plainly when commits now exist only on this machine. The archived worktrees keep the session's branches checked out, so those names stay taken until the archive is deleted.

### Remove — an empty orphan shell

Only for an ORPHAN_SHELL the inventory marked empty: `node '{drain}' --remove-shell --session '{session}' --root .`. It re-verifies emptiness and refuses, touching nothing, if anything has appeared since; a refusal means Archive instead.

## 4. Verify and clean up

Re-run the inventory and report what remains and why: sessions deferred, foreign entries, or nothing. Then remove the restored tooling — `git worktree remove 'workspace-scratchpad/drain-tooling'`, or delete the extracted package — and the PR body and `migrate-prs-*.json` files from the scratchpad.

An older `workspace.json` may still say `"sessionModel": "session"`. Nothing reads the key; leave it, or change it to `"task"` through a workspace task and PR like any other tracked edit.

## Deleting an archive — the operator's call, never this skill's

Archives are kept until the operator has looked at them. When asked to delete one, first show everything the deletion would destroy, per worktree under the archive (`git -C '{repo}' worktree list --porcelain` in the workspace repo and each `repos/{name}`): commits no remote holds (`git -C '{worktree}' log --oneline --branches --not --remotes`, and whether a `drain/*` tag covers the tip); uncommitted, untracked and ignored files (`git -C '{worktree}' status --porcelain --ignored`); edits hidden by assume-unchanged or skip-worktree (`git -C '{worktree}' ls-files -v`); refs under `refs/worktree` and `refs/bisect`; an operation in progress; embedded repositories; and files outside the worktrees. A finished session's archive holds only the commits a squash merge replaced and the session files — safe to delete once the merges are confirmed, but show the list anyway.

Only on an explicit yes naming the archive: remove its worktrees deepest-first (`git -C '{repo}' worktree remove --force '{path}'`), delete each branch the operator confirms (`git -C '{repo}' branch -D '{branch}'`), then delete the folder.
