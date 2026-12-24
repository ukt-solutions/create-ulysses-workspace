---
name: workspace-update
description: Apply a staged template update to an initialized workspace. The CLI stages a payload in .workspace-update/; this skill processes it and verifies the result with a scripted audit.
---

# Workspace Update

Apply a staged template update to an initialized workspace. The CLI (`npx @ulysses-ai/create-workspace@beta --upgrade`) stages the payload in `.workspace-update/`. This skill reads and applies it, then verifies the result with the scripted maintenance audit — one audit, at the end, when there is something to verify (gh:180).

## Prerequisites

> **Quoting.** Command values go in single quotes, and a `'` inside a value is written `'\''`: chat text in double quotes would let `$(…)` or backticks run before the command starts.

- Read `workspace.json` (the file at the workspace root — the SessionStart hook's `Workspace config (workspace.json):` line is only a summary) and check `workspace.initialized` is `true`
- If not initialized, check whether initialization was committed but never merged — the workspace-init flow ends with its commits merged to the default branch, so an unmerged init branch explains a missing flag:
  ```bash
  git log --all --format=%H -S'"initialized": true' -- workspace.json
  ```
  If there are hits, name the branch holding the newest commit (`git branch --all --contains {sha}`) and report: "This workspace was initialized on branch `{branch}`, but that branch was never merged. Merge it first (`git merge '{branch}'`), then re-run /workspace-update." Only if there are no hits, report: "Workspace not initialized. Run /workspace-init first."
- `.workspace-update/` payload directory must exist (staged by `npx @ulysses-ai/create-workspace@beta --upgrade`)
- If no `.workspace-update/` payload exists, report: "No update payload found. Run `npx @ulysses-ai/create-workspace@beta --upgrade` to stage the template."
- Read `.workspace-update/.manifest.json` for `fromVersion`, `templateVersion` (the target version), and `action`
- If `action` is `"init"`, report: "This payload is for initial setup. Run /workspace-init instead."

## Flow

### Step 1: Decide where the update lands

Check whether the workspace repo has an `origin`:

```bash
git remote get-url origin
```

The decision turns on `origin` alone. An `origin` — even one you cannot push to — routes the update through a worktree: a commit made directly on the launcher's local default branch diverges from `origin/<default>` (the push is refused on a protected default branch, and later task worktrees based on `origin/<default>` cannot fast-forward past it). Never commit or push the launcher's default branch directly.

The workspace repo also carries a `repo-{name}` remote for each project clone. `repo-remotes.mjs` keeps them so Claude Code Desktop can match a pull request to a chat, so a list of the repo's remotes is never empty — and those remotes are never pushed to. They are not the `origin` this step asks about.

- **`origin` exists (the normal case)** — create a task worktree up front and treat it as the workspace root for Steps 2–6:
  ```bash
  node {scripts}/task-worktree.mjs --root . --create --repo . --branch 'chore/template-update-{version}'
  ```
  `{scripts}` is `.claude/skills/ulysses/scripts` when the workspace has the script, `{payload}/.claude/skills/ulysses/scripts` when it doesn't — pre-0.18 workspaces predate the task scripts entirely, and the payload always carries them (the same rule Step 2 already uses for the classifier). The payload is untracked, so it does not appear inside the worktree — keep referencing it at the launcher's absolute path (`{launcher}/.workspace-update`). Everything the update needs travels with the payload, including any `.template-baseline.reconstructed.json` the CLI staged for a pre-baseline workspace. Step 7 commits, pushes, and opens the PR/MR from the worktree. In Claude Desktop, when the `mcp__ccd_directory__request_directory` tool is available, call it with the worktree's `path`. With the worktree among this chat's folders, the update PR binds to the chat and counts as its own work. Without the tool, or if the person declines, go on.
- **No `origin`** — apply in place. The Step 7 commit lands on the launcher's default branch: the one sanctioned launcher commit, because a repo with no remote of its own has nowhere else for a template update to go. The payload path is `.workspace-update/`.

In the commands below, `{payload}` is `.workspace-update` in the no-origin flow and `{launcher}/.workspace-update` in the worktree flow.

### Step 2: Classify the payload

Run the classifier — it compares every verbatim-installed payload file (`.claude/**`, `.mcp.json`, `.claudeignore`, minus the two JSON configs that get their own list below) against the workspace and the template baseline (`.claude/.template-baseline.json`, the hashes of what the template last shipped here), and detects files the template no longer ships:

```bash
node {payload}/.claude/skills/ulysses/scripts/classify-update.mjs --root . --payload {payload} --baseline {baseline}
```

It runs from the payload precisely so workspaces that don't have it installed yet can use it; once installed, `node .claude/skills/ulysses/scripts/classify-update.mjs --root .` is equivalent. `{baseline}` is whichever baseline the classification root has — `.claude/.template-baseline.json` when it exists there, else `{payload}/.template-baseline.reconstructed.json`, the file `--upgrade` stages for a pre-baseline workspace. Pass the flag explicitly in the worktree flow: the worktree cannot see launcher-only files, and without a baseline it classifies two-way and asks about every changed file. An explicit path is authoritative, so never point it at a file that may not exist. In the no-origin flow the flag can be omitted — the default resolves the same order itself (root baseline first, then the payload's reconstructed one, a corrupt root file counting as absent). Output is JSON:

- `new` — no installed counterpart and no baseline entry; safe to batch-apply (Step 3) behind one confirmation
- `identical` — installed file already equals the payload; skip silently
- `updated` — installed file still holds the baseline content while the payload ships something new: a pure template change the user never touched. Batched with `new` behind one confirmation
- `differs` — installed file matches neither the payload nor the baseline, and the template changed it since the baseline too: a local edit that meets a template change. Needs a per-file decision — Step 3 merges these three-way when a merge base is staged. A path registered in `.claude/template-modifications.json` (see the registry note below) enters as `{ file, reason }`, its reason saying why the file diverges — show it at every decision about the file
- `config` — `.mcp.json` and `.claude/settings.json`: JSON the workspace owns jointly with the template — never compared by content, never batch-copied. Each entry carries a key-level diff (`added` keys the template ships, `workspaceOnly` keys only the workspace has, `changed` keys with different values; nested paths like `mcpServers/{server}`), element diffs for array-valued keys (`arrays`: `{ path, added, workspaceOnly }` element lists for `hooks/{event}`, `permissions/allow`/`deny`), or a `notInstalled` / `unparseable` flag. Merged key by key in Step 3.
- `localOnly` — installed file differs from the payload, but the payload equals the baseline: these are local edits to files the template didn't touch. Informational only — never asked about, never applied; registered entries carry their reason, shown in the summary
- `deletedLocally` — the baseline records the file and the payload still ships it, but it is missing from the workspace (deleted locally, or declined at install time). Step 3 asks once whether to restore the list; registered entries carry their reason, shown with that ask. A file the update is moving into the plugin and that is missing here is a `moved` entry of kind `deletedLocally` and joins the same ask.
- `moved` — the machinery moving into the Ulysses plugin at `.claude/skills/ulysses/`: a file the payload keeps there that the workspace already holds at the path it had before the plugin. A move is not a deletion beside an addition — the file is classified against the old copy exactly as it would be in place. Each entry is `{ file, from, kind, reason? }`: `file` the path in the plugin, `from` the old one, `kind` what the old copy is against the payload, with the meanings above. An entry exists only when the baseline records the old path, so a skill or script of the workspace's own is never moved: it stays put and is reported as the workspace's own (see `removed`). A path the move takes is in no other list, `removed` included. Step 3's "Moving to the plugin" block applies them.
- `hookMigration` — what becomes of the hooks `.claude/settings.json` registers, now that the plugin registers the template's hooks itself: `{ retire, disable, changed, keep, askAllOff }`. `retire` and `changed` are the template's registrations, as shipped and as the workspace changed them; `disable` names shipped hooks with no registration left; `keep` is the workspace's own; `askAllOff` is true when none of the shipped hooks is registered, their old scripts are still in place, and the hook migration has not run — `workspace.disabledHooks` is not yet a list. Step 3's hook block handles the lists, ahead of the config merge.
- `activated` — the payload ships `rules/{name}.md.skip` while the workspace keeps `{name}.md` active: the rule was deliberately activated, by renaming the `.skip` — or by copying it, which leaves the `.skip` installed beside the rule. That is an activated rule too: the `.md` is the one that loads (gh:309). The activation stays and no update installs or rewrites a `.skip` — but the rule is still the template's, so it is classified exactly as it would be in place: by the active file, the baseline's entry for the rule, and the payload's `.skip`. Each entry is `{ skip, active, kind, reason? }`: `skip` the payload's path, `active` the installed one, `kind` what the active file is against the payload's `.skip` — `identical`, `updated`, `localOnly` or `differs`, with the meanings the lists above give them — and `reason` the modification registered for the active path, or, failing that, for the `.skip` path — a fallback that holds only while no `.skip` sits beside the rule, since there a reason registered under that name describes the `.skip`: it is reported as `skipReason`, and `reason` stays the active path's alone. The entry is in no other list, and a `.skip` installed beside the rule is in none. For such a pair the entry also carries `skipAlsoInstalled: true` and `skipEdited` — `true` when the `.skip`'s content is neither the template's current version nor the one the baseline records, so deleting it would lose content that exists nowhere else: an edit, or an old copy the baseline has moved past. Its equaling the active rule is no proof it is kept — the rule may take the template's version in this update — which is why Step 4 shows the diff before asking about one. The baseline's entry for the `.skip` counts only in a baseline that tracks activated rules, one carrying `activatedRules: "tracked"` — never a reconstructed one, which a workspace without a baseline gets, because its activated rules were never updated before; a rule the template has demoted from mandatory to optional is read from the entry its `.md` left behind, which counts in any baseline. For a pair even a tracking baseline's `.skip` entry counts only while the active file is exactly what it records, because earlier updates kept it against the `.skip` beside the rule, not the rule. A pair with no other entry, whose active file was edited or is behind what that one records, is `differs` — never `localOnly`, which would file away an update the rule missed — with nothing to merge against, since the entry may describe a file the active rule never became. Expect the first update after this to ask about every activated rule that differs from the template — each is `differs`, with nothing to merge against — because older baselines did not record them reliably; the baseline that update writes can be trusted from then on.
- `removed` — installed file with no counterpart in the payload. The config files above never appear here (the template dropping one hands it to the workspace). Gitignored paths, `.claude/worktrees/`, and files claimed in `.claude/template-modifications.json` → `localFiles` (an array of `.claude/`-relative paths or globs the workspace owns; the legacy `workspace.json` → `workspace.localFiles` array still counts) are excluded automatically. An entry is a plain path, `{ file, referencedBy }` — a hook a workspace-only `settings.json` entry still registers (the paths say where) — `{ file, userOwned: true }` — no baseline record, so the template never shipped it and it is the workspace's own — or `{ file, movedTo, edited }` — an old copy still beside the plugin copy that superseded it, `edited` saying whether its bytes exist anywhere else; any of these may carry `reason` when the file is registered in the registry's `modifications` map.
- `staleTests` — `*.test.mjs` files under `.claude/` the payload doesn't carry and the workspace hasn't claimed in `localFiles`. The package never ships tests, so these came from a dev checkout and no update refreshes them (Step 3 offers removal). A test of the workspace's own scripts, claimed in `localFiles`, is never listed.
- `implicitDefaults` — `workspace.json` keys whose absence carried a default in the version being upgraded from. Today: `canonicalBudgetBytes`, an implicit 40960-byte budget between v0.15.0-beta.1 and v0.19.0-beta.0 (before v0.15 there was no budget at all; since v0.19 absent means off). An upgrade from inside that window into a workspace.json that never set the key reports `{ key, value, reason }` — Step 3's workspace.json step writes the value explicitly so trimming doesn't silently stop.
- `staleModifications` — `{ file, reason }` entries from the registry whose installed file already equals the payload: the template's version was taken at some point, so the recorded reason describes nothing. `file` is the `.claude/`-prefixed path; the registry key is that path with the prefix stripped. Step 3 offers to drop them.
- `legacyKeys` — template-modification data still sitting in `workspace.json` (`workspace.localFiles`, `workspace.templateModifications`) instead of the registry file. Step 3 offers the migration.
- `ignoredKeys` — registry keys that escape `.claude/` (`../CLAUDE.md`, absolute paths): the registry covers `.claude/` paths only — root files (`CLAUDE.md`, `.mcp.json`, `.claudeignore`) are handled by their own merge paths — so these are reported for the operator to fix rather than sitting silently inert.

The classification also consults `.claude/template-modifications.json`, the workspace's registry of deliberate divergences from the template — `{ "localFiles": [...], "modifications": { "<path>": "<reason>" } }` with paths relative to `.claude/` (backslashes and leading `./` or `.claude/` are normalized on read). The template never ships or overwrites this file. `localFiles` are paths or globs the workspace owns outright (never offered by an update); `modifications` records why edited template files are kept as they are — those files still update (three-way merge when both sides changed), the reason just travels with every decision about them. If the output carries `modificationsError`, the registry doesn't parse — STOP: report the error and ask the operator to fix the JSON before any per-file decision. Classification has already failed closed (every `removed` entry is marked `unverifiable: true`, because the file's ownership claims cannot be read), so nothing is offered as a plain removal while it is broken; never invent reasons or exclusions, and after the fix re-run the classifier.

Content is compared with line endings normalized (CRLF ≡ LF; binary files byte-exact), so a Windows autocrlf checkout does not read as locally modified.

If `hasBaseline` is false (no workspace baseline and the payload carries no reconstructed one — current `--upgrade` stages `.template-baseline.reconstructed.json` inside the payload whenever reconstruction succeeds), tell the user: "No template baseline — this first update asks about every changed file individually; once it finishes and writes the baseline (Step 4), later updates won't." Template changes then land in `differs`. `baselineSource` names which file was used and `baselineReconstructed` flags a reconstructed one.

Templates (`*.tmpl`, which install with `{{project-name}}` substitution), `_gitignore` (merged line-by-line), and `.manifest.json` (payload metadata) are not classified — each is handled by its own sub-step in Step 3.

Report with version info from the manifest:
```
"Template update: v{fromVersion} → v{templateVersion}. {N} new files, {U} template-updated, {M} locally modified, {C} config files to merge, {L} local-only edits, {D} deleted locally, {A} activated rules, {R} removed files, {K} unchanged."
```

`{A}` counts every `activated` entry, whatever its kind. `{U}`, `{M}` and `{L}` count the `updated`, `differs` and `localOnly` lists alone, which never hold an activated rule, so each rule is counted once.

When `moved` is non-empty, add one sentence: "This update moves Ulysses into a plugin at `.claude/skills/ulysses/`: {X} machinery files move, and {H} hook registrations in settings.json are retired." — `{X}` the `moved` entries, `{H}` the `retire` ones. It is the update from 0.29 to 0.30, and it runs once per workspace.

If `new`, `updated`, `differs`, `config` (an entry with empty `added`/`workspaceOnly`/`changed` lists and no array elements to merge counts as empty), `deletedLocally`, `moved`, `removed`, and `implicitDefaults` are all empty, `hookMigration.retire` is too, and `activated` holds only `identical` and `localOnly` entries — none carrying `skipAlsoInstalled`, which Step 4 has an offer for — report: "Workspace is up to date (template v{templateVersion}). No changes needed." (`localOnly` files are informational and `staleTests` may still be worth offering.)

### Step 2b: Historical .gitignore safety check

Workspaces created before v0.5.1 are vulnerable to a destructive symlink bug in the old layout. The v0.8.0 layout removes the symlink entirely, so new workspaces are not vulnerable — but a workspace being upgraded from a pre-v0.8.0 version may still have the bad `.gitignore` pattern left over.

Check the workspace `.gitignore` for the `repos/` trailing-slash pattern:
```bash
grep -E '^repos/$' .gitignore
```

If found, rewrite it in place to `repos` (no trailing slash). Also check for any tracked `repos` symlink that was already committed:
```bash
git ls-files | grep -E '^repos$'
```
If found, untrack it: `git rm --cached repos`.

Commit the fix **before** applying other template updates — on the task branch in the worktree flow (Step 1), in place in the no-origin flow. This runs ahead of Step 3 because applying other updates while the bug is still present could itself trigger the destruction on workspaces that still have the old layout.

### Step 2c: Check the Claude Code version

When `moved` is non-empty, this update moves the workspace's machinery into the Ulysses plugin, and Claude Code loads the plugin only from 2.1.331 on. Ask which version hosts this session:

```bash
node {payload}/.claude/skills/ulysses/scripts/workspace-diagnostics.mjs --claude-version --root '{launcher}'
```

`{launcher}` is the workspace root — `.` when the update is applied in place, the launcher's absolute path when it runs from the worktree, since a session's transcripts are filed under the project it was started in. The command prints `{"version": "<v>"}`, the version on the newest transcript record of this project — the binary that wrote it, the one running this session, where `claude --version` on PATH may be another in Claude Desktop or a different host — or `{"version": null}` when no transcript carries one. If the version is below 2.1.331, or is `null`, warn once and continue: "This update moves Ulysses into a plugin, which Claude Code loads from 2.1.331 on; this session reports {version}. The update is safe to apply, but on anything older the plugin will not load, and with it neither Ulysses's commands nor its hooks." A warning, never a stop: the version source can be missing, and nothing in the move depends on the host.

### Step 3: Selective update

Batch the safe cases, ask on the rest:

- **New and template-updated files (`new` + `updated`):** the batch is those two lists plus the activated rules of kind `updated` (see "Activated rules" below) — never edited here, so like any `updated` file they take the template's new version without a per-file question, written to their active path. `{N}` counts `new`, `{U}` the `updated` list, and `{AU}` the activated rules of kind `updated`: each counted once. When nothing is moving in this pass — `moved` is empty, or holds only `differs` or `deletedLocally` entries, the decisions an interrupted move left behind — present the batch once — "Apply these {N} new and {U} template-updated files, and {AU} activated rules? [Y/n]" — and install all of it on confirmation. No per-file prompting: `updated` means the file still holds exactly what the template last shipped here, so applying the new version loses nothing. When unedited or locally edited machinery is moving, the batch belongs to the move's one question, in the next block: the plugin's own files — `.claude-plugin/plugin.json`, `hooks/hooks.json` and whatever else the list holds under `.claude/skills/ulysses/` — are among them, and the plugin is no use without the move.
- **Moving to the plugin (`moved`):** present when `moved` holds files of the batch kinds — `identical`, `updated` or `localOnly` — machinery this workspace holds at the top of `.claude/` that the payload moves into the Ulysses plugin at `.claude/skills/ulysses/`: the update from 0.29 to 0.30, once per workspace. Show the counts per kind and the batch lists, then ask once for the batch and the move together:

  "Apply these {N} new and {U} template-updated files and {AU} activated rules, and move {M} unedited and {L} locally edited machinery files into the plugin at `.claude/skills/ulysses/`? [Y/n]"

  — `{M}` the `identical` and `updated` entries among the moved files, `{L}` the `localOnly` ones, each with its registered reason where it has one.

  A no stops the update, with nothing installed and nothing moved. The workspace is as it was. Remove the update worktree and its branch, if Step 1 made one:

  ```bash
  node {payload}/.claude/skills/ulysses/scripts/task-worktree.mjs --root '{launcher}' --remove --repo . --branch 'chore/template-update-{version}' --delete-branch
  ```

  Then say that from this version Ulysses runs from the plugin, that the update is what takes it there, and that the payload stays in place — `/workspace-update` applies it whenever they are ready.

  A yes installs the batch first, so the plugin's files are in place before anything moves. Before the move runs, settle one thing per moved skill that differs on both sides (`kind: differs`, `from` under `.claude/skills/`), because the move is what carries the decision out: "Your {name} skill has edits of yours, and the template changed it too. Merge the two, or keep yours as a project skill at its old path? [merge/keep]". "merge" leaves the file to the `differs` flow below. "keep" makes it a shadow: it stays at `.claude/skills/{name}/`, where it owns the bare `/{name}` command, while the plugin's copy sits behind it — from then on the skill is the workspace's own and no longer follows the template. Collect the names answered "keep". Next settle the hook registrations — the **Hook registrations** block below, its questions and its command — and apply them, because that block reads the old hook scripts where they are now and the move takes them away. Only then run the move — the first form when none is kept, the second with the names when some are:

  ```bash
  node {payload}/.claude/skills/ulysses/scripts/classify-update.mjs --root . --payload {payload} --baseline {baseline} --apply-moves
  node {payload}/.claude/skills/ulysses/scripts/classify-update.mjs --root . --payload {payload} --baseline {baseline} --apply-moves --shadow '{shadows}'
  ```

  The second form is the first with `--shadow '{shadows}'`, a comma-separated list of the kept skills. Either writes each unedited file from the payload and each locally edited one in the workspace's own bytes, in the line endings of the copy it replaces; prunes the folders the old copies leave empty; and rewrites the keys of `.claude/template-modifications.json` that name a moved file to the files' new paths. For a shadow it writes the plugin's copy of every file of that skill, deletes nothing from the skill's old folder, rewrites the old locations in that folder's markdown to where the machinery is now — only where they name a file the plugin holds, so a reference to a script or an agent of the workspace's own, which did not move, stays as it is — and claims the folder in the registry's `localFiles` (`skills/{name}/**`) so that no later update offers it as a removal. It prints `{ moved, skipped, shadows, registry }`: `moved` the entries it carried out, `skipped` the ones left to the operator (`differs`, `deletedLocally`), `shadows` the kept skills with their files, and under `registry` the keys it rewrote (`rewritten`) and the `localFiles` entries that matched a moved path (`localFilesHits`). Those entries exclude nothing from now on: tell the operator, and offer the plugin path as what to write instead. A folder that still holds files of the workspace's own is kept, so its own skill or script stays where it works. A name in `--shadow` is accepted only for a skill with files in `moved`, or one an earlier run already kept — so repeating the command after an interruption has nothing left to do for that skill. Anything else exits 1 with nothing written, `ulysses` itself and a skill of the workspace's own included. A registry that does not parse is refused before anything is moved — Step 2's stop; fix the JSON and run the command again. So is one whose `localFiles` is not an array of strings, whenever the run would rewrite the file: the value is never replaced.

  When `moved` holds only `differs` or `deletedLocally` entries — what an interrupted move leaves — the move's one question has nothing left to ask: skip it and go straight to those files, the merge-or-keep question for a skill among them included; the command runs then only for a skill answered "keep". The batch is not skipped with it. Ask the batch question, as the first bullet does, whenever the batch holds a file — `new`, `updated`, or an activated rule of kind `updated` — an interrupted update may have moved every file and installed none of the batch — and skip it only when the batch is empty.
  - **Moved files that differ on both sides** (`kind: differs`) take the `differs` flow below, with the sides the move implies: the merge helper reads the workspace's copy at `from` as "local", the base's copy at `from` as the ancestor and the payload's copy at `file` as "template", and reports and writes each under `file`. Whatever is applied — a clean merge, a resolved conflict, a kept local version — goes to `file`; then `from` is deleted and pruned, and the file lives in the plugin. A copy left at the old path would be dead code: nothing registers or imports from there any more.
  - **A moved file deleted locally** (`kind: deletedLocally`) joins the `deletedLocally` restore ask below: restoring writes the payload's copy at `file`, and there is no old copy to delete.
- **Locally modified (`differs`):** three-way merge with per-file operator approval — never a silent resolution. Two more kinds of file take the same flow, each reading its sides where they sit. A moved file of kind `differs`, at the paths the move implies: the workspace's copy at `from`, the base's copy at `from`, the payload's copy at `file`. An activated rule of kind `differs` — edited here while the template changed it too, or, with a `.skip` beside it, edited or behind the template at all (Step 2's note) — at the two names the rule has: the workspace's copy at `active`, the payload's copy at `skip`, and the base's copy at `skip` as well, or at `active` for a rule the template has demoted from mandatory to optional, whose earlier version the baseline records there. When the payload carries a merge base (`.template-base/`, staged by `--upgrade` from the installed version's npm tarball whenever it could be fetched), run the merge helper first:
  ```bash
  node {payload}/.claude/skills/ulysses/scripts/template-merge.mjs --root . --payload {payload} --baseline {baseline}
  ```
  (`{baseline}` resolves as in Step 2; `--files a,b` re-runs a subset — an activated rule is named there by its active path — and `--out <dir>` redirects the output.) It merges each of these files with `git merge-file` — the workspace copy as "local", the staged base as the common ancestor, the payload's copy as "template" — and prints `{ merged: [{path, conflicts: 0, out}], conflicted: [{path, conflicts: N, out}], noBase: [path], errors: [...] }`, writing the merged text under `{payload}/.merged/` mirroring the path each file is reported under: `file` for a moved one, `active` for an activated rule. Entries in `merged`/`conflicted` carry `reason` when the file is registered in `.claude/template-modifications.json`, and a registered `noBase` path prints as `{ path, reason }` — show that reason at the decision it belongs to. It never writes a workspace file; applying is this skill's job, on approval:
  - **Clean merges (`merged`):** show the diff workspace→merged for each file (`git diff --no-index` the workspace file against its `out`), with its registered reason when it has one, then ONE batched confirmation — "Apply these {N} clean merges? [Y/n]" — listing the files. On yes, copy each `out` file to the same path in the workspace (the update worktree in the remote flow). For a moved file that path is its plugin path, and its old copy is deleted and pruned right after; for an activated rule it is the active path, and nothing is written under the `.skip` name.
  - **Conflicts (`conflicted`):** one file at a time. Show the conflict hunks (`<<<<<<< local` … `>>>>>>> template`) with the file's registered reason when it has one, propose a resolution, and write the resolved file only after the operator's yes for THAT file. Never resolve a conflict silently, and never delegate resolution to a subagent or any unattended step without the operator approving each file. A resolved moved file is written at its plugin path, and its old copy is deleted and pruned; a resolved activated rule at its active path.
  - **`noBase`** (no staged base for the path, or its hash does not match the baseline — the base is not this workspace's ancestor; an activated rule reports here as well whenever its baseline does not track activated rules, or it has a `.skip` beside it while the baseline's `.skip` entry records something the active file does not hold, whatever is staged — Step 2's note): fall back to the two-way ask — "Your version of {file} differs from the template's{ — registered reason}. Show diff? [y/N]" — then apply, keep, or merge by hand per the user's decision. Expect a previously declined update here: its baseline entry keeps the older version's hash (Step 4's rule), so the newly staged base no longer validates and the file takes this per-file decision. For a moved file, keep writes the local content at the plugin path before the old copy goes; for an activated rule, apply writes the payload's `.skip` to the active path and keep leaves it as it is.
  Whenever the operator's decision KEEPS their local version — a `noBase` "keep", a conflict resolution that keeps the local wording — and the path is not yet registered, offer: "Record why you keep {file} in .claude/template-modifications.json? [y/N]" — on yes, add `"<path>": "<their reason>"` to its `modifications` map (path relative to `.claude/`, creating the file if absent), so the next update shows the reason instead of re-asking blind.
  When the payload carries no `.template-base/` at all (the CLI could not fetch the installed version — offline or unpublished; the helper reports `templateBase: null`), every file of this flow takes the `noBase` path — say so once in the report.
- **Hook registrations (`hookMigration`):** present when `.claude/settings.json` still registers hooks the template shipped, or when it registers none of them while their old scripts are still in place (`askAllOff`). The plugin registers those hooks itself now, from its own `hooks/hooks.json`; an old registration left in place would fire its hook twice, or fail on a script the move has deleted. Four lists:

  - `retire` — `[{ event, index, hook }]`: registrations exactly as the template shipped them, named by event and by position among that event's entries. Retired without a question; the plugin's registration takes over.
  - `disable` — `[name]`: shipped hooks with no registration left anywhere. The workspace switched them off on purpose, and the plugin would run them again, so each name is added to `workspace.json` → `workspace.disabledHooks`, the list the plugin's hooks read. Report them; there is nothing to ask.
  - `changed` — `[{ event, hook, workspace, base, matcher? }]`: registrations the workspace changed from what shipped — another timeout or arguments, or a `matcher` on the group they sit in, which the `matcher` field names on each side. Each is one question, both sides shown:

    "Your {event} registration of {hook} differs from what the template shipped. Take the plugin's registration, or disable the plugin's and keep yours? [plugin/keep]"

    - **plugin** — the registration goes, with the retired ones.
    - **keep** — it stays as the workspace's own. The migration follows the script's path in the registration to the plugin's copy of the script and leaves everything else as it was — the command around the path, its arguments, the timeout, the status message and the group's matcher — and adds the hook to `workspace.disabledHooks`, so the plugin's copy does not fire beside it.

    Keeping both is never offered — the hook would fire twice. Disabling works by hook name, so "keep" covers every event that hook is registered on, and where two changed entries of one hook get different answers, keep wins for both. An entry with `workspace: null` is a registration the template shipped on an event the workspace dropped it from, while keeping the hook on another event: ask the same question about that event. "plugin" lets the plugin run the hook there, as shipped; "keep" leaves it off that event, as above.

  When machinery is moving, this block runs inside the move's yes, after the shadow questions and before `--apply-moves`; otherwise it runs here. Ask every `changed` question first and note the answers. Then apply them all in one run, ahead of the config merge below, so that only the workspace's own hooks are left for it. A kept registration then points at the plugin's copy of its script, which the move that follows writes. An update interrupted between that command and `--apply-moves` leaves the kept registration pointing at a script that is not there yet: the hook fails to start until `/workspace-update` is rerun and completes the move. `--plugin-hooks` takes the plugin answers as `event/hook` pairs and `--keep-hooks` the keep answers as hook names, each a comma-separated list in single quotes; leave out whichever has no names:

  ```bash
  node {payload}/.claude/skills/ulysses/scripts/classify-update.mjs --root . --payload {payload} --baseline {baseline} --apply-hook-migration --plugin-hooks '{plugin answers}' --keep-hooks '{keep answers}'
  ```

  It takes the retired registrations out of `.claude/settings.json` — an event left with none goes, and so does the `hooks` key once nothing is left — follows the kept ones' script paths, and adds the `disable` names and the kept hooks to `workspace.disabledHooks`, after the entries already there and none twice. The command writes that list on every run, empty when nothing is to be disabled: the list is what says the hook step has been applied, so a rerun of `/workspace-update` does not ask the all-off question again. It prints `{ retired, kept, disabled }`. Every `changed` entry needs an answer before the command runs: one that neither option names and the command refuses — exit 1, the unanswered entries named on stderr, and neither file written — because retiring the other registrations ahead of that decision would let a later run take them for hooks the workspace switched off, and disable them. A name that is no shipped hook, or an `event/hook` pair that is no changed entry of this pass, is refused the same way. A repeat of the command is harmless once its answers have been applied: it writes nothing, and one that named a registration for the plugin is refused with exit 1, there being none left to answer. To resume an interrupted update, rerun `/workspace-update` — it classifies again and asks only what is still open.

  When `askAllOff` is true, ask one question instead: the workspace registers none of Ulysses's hooks, their old scripts are still in place, and the plugin is about to run them all. "Your settings.json registers none of Ulysses's hooks. Keep them all off, or let the plugin run them? [off/run]". On "off", every hook the plugin registers goes into `workspace.disabledHooks`, each once:

  ```bash
  node {payload}/.claude/skills/ulysses/scripts/classify-update.mjs --root . --payload {payload} --baseline {baseline} --apply-hook-migration --all-hooks-off
  ```

  Like the command above, it runs before `--apply-moves`: `askAllOff` relies on the legacy hook files still being installed, and the move takes them. On "run", there is nothing to do, and a rerun asks again until it is answered.
- **Config files (`config`):** `.mcp.json` and `.claude/settings.json` are never copied wholesale — a batch copy wipes the workspace's own MCP servers and settings. Merge each entry key by key (values from `{payload}/{path}` and the workspace's copy): add every `added` key, keep every `workspaceOnly` key untouched, and for each `changed` key ask — "Template changed `{key}` in `{path}`. Take the template's, keep yours, or inspect?" Array-valued keys merge as a union, no ask: keep the workspace's elements in place and append each `arrays` entry's `added` elements (`workspaceOnly` elements are already in place, listed for visibility). `notInstalled` — ask once: "Install {path} from the template? [Y/n]" (never install a config silently); `unparseable` means broken JSON on one side — show the file and ask, never merge blind. Re-read `.claude/settings.json` before merging it: the `config` diff comes from Step 2, before the hook block, so what it says about `hooks` is stale. By now `hooks` holds only the workspace's own registrations, which stay, as `workspaceOnly`.
- **Local-only edits (`localOnly`):** nothing to decide — these are your local edits to files the template hasn't changed since the last update. List them in the summary (so the edits are visible) and move on; do not ask about them.
- **Deleted locally (`deletedLocally`):** "These {N} files exist in the template and its baseline but not in your workspace — deleted locally (or never installed). Restore from the template? [Y/n]" — one confirmation for the whole list, showing each registered reason (a registered deletion is usually deliberate). Restoring installs the payload's version of each — for a `moved` entry of this kind, at its plugin path.
- **Removed in template (`removed`):** a plain path — "Template removed {file}. Delete locally? [y/N]" (conservative default). An entry `{ file, referencedBy }` is a hook still registered in `.claude/settings.json`: ask once — "Template removed {file}, which your settings.json still references via {refs}. Remove the file and those settings entries together? [Y/n]" — never delete the file and leave a settings entry pointing at nothing.
  An entry `{ file, userOwned: true }` was never shipped by the template (no baseline record): do not offer deletion — suggest claiming it in `.claude/template-modifications.json` → `localFiles` instead, showing the exact entry (`"localFiles": ["skills/my-skill/**"]`, or `["rules/my-rule.md"]` for a single file) so future updates skip it. An entry carrying `reason` shows it with its ask — the registry already says why this file is what it is. An entry carrying `unverifiable: true` means the registry didn't parse and its ownership claims were unreadable — that is Step 2's stop; never offer deletion for one until the JSON is fixed and the classification re-run.
  An entry `{ file, movedTo, edited }` is an old copy still beside the plugin copy that superseded it — what an interrupted move leaves between writing one path and deleting the other — and it is never part of a batch deletion. With `edited: false` its bytes are already kept, in the baseline or in the plugin copy: offer once for all such entries — "These {N} old copies were superseded when their files moved into the plugin. Delete them? [Y/n]" — and on yes delete each and prune its folder. With `edited: true` its bytes exist nowhere else, a local edit the move did not carry: one file at a time, show the diff from `file` to `movedTo` (`git diff --no-index '{file}' '{movedTo}'`), with its registered reason when it has one, and ask — "This old copy of {movedTo} holds local edits. Carry them into the plugin copy, or discard them? [carry/discard]". Carry: merge the edits into `movedTo` by hand and show the result before moving on; discard: delete the old copy. Either way the old copy goes once the operator has answered, and its folder is pruned.

  **The workspace's own files that still point at the old locations.** A script or hook of the workspace's own — never shipped, so it stays at `.claude/scripts/`, `.claude/hooks/` or `.claude/lib/` — may import a template module by a relative path, and the module it points at has just moved. When this update moved machinery, list the relative imports of what is left in those folders:

  ```bash
  grep -rnE --include='*.mjs' "['\"]\.\.?/" .claude/scripts .claude/hooks .claude/lib
  ```

  For each import whose target is gone, name the file and the import, and say where the module is now: under `.claude/skills/ulysses/`, at the path it had relative to `.claude/` — a script's `../lib/freshness.mjs` becomes `../skills/ulysses/lib/freshness.mjs`, and a hook's `./_utils.mjs` becomes `../skills/ulysses/hooks/_utils.mjs`. A folder the move has already taken makes grep complain; that only means nothing of the workspace's own is left there.

  The old locations also linger in text that is no import — in the rules, in the workspace's own skills, and in the permission lists of `settings.json`. List those too:

  ```bash
  grep -rnE '\.claude/(scripts|hooks|lib|agents)/' .claude/rules .claude/settings.json
  grep -rnE --exclude-dir=ulysses '\.claude/(scripts|hooks|lib|agents)/' .claude/skills
  ```

  Report every hit the same way: the file, the line, and where what it names is now. Report only; never edit those files, they are the workspace's own.

  **A confirmed deletion takes its emptied folders with it.** Deleting the file is not the whole of a removal: a removed file is often a component's only file — a skill is `skills/{name}/SKILL.md` — and the folder it leaves behind is not nothing. Step 5's audit counts every folder under `skills/` as an installed skill, so an emptied `skills/{name}/` comes back as an issue, "installed but not listed in CLAUDE.md", in every workspace that takes the removal. So after each deletion, run the classifier's prune mode on the path you deleted:

  ```bash
  node {payload}/.claude/skills/ulysses/scripts/classify-update.mjs --root . --prune-empty '{file}'
  ```

  It starts at the deleted file's folder and removes that folder if the deletion has just left it empty, then the folder above it the same way, and stops at the first folder that is not empty — so the component folders that still hold files (`.claude/skills/`, `.claude/rules/`) are untouched. It never removes `.claude/` itself, nor any folder that still holds so much as a `.DS_Store`. It prints `{ "removed": [ … ] }`, naming the folders it took; `{ "removed": [] }` means there was nothing to take. Run it from the payload for the same reason as Step 2's classifier: the workspace's own copy of the script may predate this update. Give it `{file}` as the classification does — relative to the workspace or worktree you are applying in, and under `.claude/`, which is what a `removed` entry nearly always is. Any other path it refuses outright and removes nothing, so leave out a root file such as `.claudeignore`, should the template ever drop one: it has no folder of its own to take. A `staleTests` file you remove in the bullet below gets the same cleanup.
- **Activated rules (`activated`):** the rule stays active under its `.md` name and no update installs or rewrites a `.skip` for it, not even one an earlier update left beside it; what happens to its content follows `kind`, as it would for a file in place. `identical` — nothing to do. `updated` — it is in the `new` + `updated` batch above, counted apart as `{AU}`, and on a yes written from the payload's `.skip` to `active`. `localOnly` — an edit of yours to a rule the template hasn't touched: listed with the other local-only edits, informational only, never asked about. `differs` — the `differs` flow above, with the rule's own sides, and whatever it applies — a clean merge, a resolved conflict, a kept local version — goes to `active`. For every activated rule report: "Rule {name} is active here and optional in the template; your activation is preserved." For one carrying `skipAlsoInstalled`, add that an unused `.skip` copy sits beside the active rule: the update leaves it exactly as it is, and offers to delete it in Step 4, once the baseline is written.
- **Stale tests (`staleTests`):** "These {N} test files under .claude/ came from a dev checkout — the package never ships them, so updates can't refresh them (tests live in the template repo). Remove them? [Y/n]" — one confirmation for the whole list.
- **Template-modification registry (`legacyKeys` + `staleModifications`):** when `legacyKeys` is non-empty, offer once — "Move your localFiles/templateModifications out of workspace.json into `.claude/template-modifications.json`? [Y/n]". On yes, write the registry in the workspace being updated (the update worktree in the remote flow): merge the legacy values into its `localFiles` array and `modifications` map (paths `.claude/`-relative; create the file if absent) and remove the legacy keys from `workspace.json` there — both edits ride the update's commit, so the rest of the team gets the migration with the update. When `staleModifications` is non-empty, offer once — "These {N} modification entries match the template again ({files}, each with its reason shown) — drop them? [Y/n]"; on yes remove those paths from the registry's `modifications` map. `ignoredKeys` entries cover nothing — mention them in the report so the operator can drop or fix them. Never edit the registry without the operator's yes.
- **Hook migration (.sh to .mjs):** Detect old `.sh` hooks in `.claude/hooks/` that have `.mjs` replacements at `.claude/skills/ulysses/hooks/` in the payload. Offer: "Hook {name}.sh has a .mjs replacement in the update. Replace and update settings.json commands? [Y/n]" — this is a one-time migration for workspaces upgrading from pre-0.2.0

Also handle these non-component files from the payload:

- **workspace.json keys:** First apply any `implicitDefaults` from Step 2 — write the reported key and value into the workspace.json being updated and tell the operator: "kept your previous canonical trimming (40 KB) explicitly; remove the key to turn it off." Then compare the `workspace` object of the payload's `workspace.json.tmpl` with the installed `workspace.json`, key by key. For each key the template ships that the workspace lacks, show its template default and ask before adding. Never remove an existing key just because the template no longer ships it — the one exception is the legacy `localFiles`/`templateModifications` keys, which the registry migration above removes with the operator's yes. `canonicalBudgetBytes` is opt-in since v0.19 — leave an existing value alone and mention it can be removed to turn the budget off.
- **CLAUDE.md:** If `{payload}/CLAUDE.md.tmpl` exists, merge — never regenerate from scratch:
  ```bash
  node {payload}/.claude/skills/ulysses/scripts/classify-update.mjs --root . --payload {payload} --merge-claude-md
  ```
  The command prints JSON `{ claudeMd, droppedIncludes, droppedLines, missingIncludes }`. `claudeMd` is the merged CLAUDE.md: template-owned lines take the template's new versions (skill-list entries match by their `/name`), while lines the template doesn't have — the workspace's own skill entries, custom bullets, whole sections — are kept in place. That includes a template bullet the payload no longer ships but that is still true: it becomes the workspace's line to keep. Two lists name what the template has retired — retired meaning no longer true, not merely no longer shipped — and the workspace still carries: `droppedIncludes` for `@{file}` includes, today `@workspace.json`, whose config summary the SessionStart hook now injects instead (gh:196), and `droppedLines` for prose. Prose is retired word for word — today the Quick Reference bullet that placed all work in session worktrees — or by the shape that makes the line the template's: today the session lifecycle's own lines — the two skill-list entries it shipped, the bullet describing a session's folder, and the compaction line that named its tracker — wherever the workspace still carries them. The classifier holds the lists, and its output names every line it dropped. A reworded description does not rescue those, and a line of the workspace's own is never taken. Both kinds are already dropped from the merged result, so name each drop when you show the diff and let the operator's yes (or refusal) on the merged file decide it. `missingIncludes` lists the `@{file}` include lines the merged file carries whose targets don't exist here (machine-local `local-only-*` targets are exempt — expected absent, never reported). Two more things to expect in the diff: an edit made directly to a template-owned skill line is replaced by the template's new wording, and a copy of a word-for-word retirement that the workspace reworded survives alongside the new template line (it may appear twice) — a reworded line is no longer the template's to retire that way. The merge keeps the current file's line endings. Show the user the diff against the current CLAUDE.md before writing the merged result, and act on each `missingIncludes` entry — ask "The merged CLAUDE.md includes `{file}`, which doesn't exist here. Create it, or leave the include out?" — never write a dangling include silently. `@CODEBASE.md` never reaches that list. The template doesn't ship it, so a workspace's line survives the merge as its own while the map exists, and is dropped and named in `droppedIncludes` once it doesn't. (The two JSON configs are the `config` list's, not this block's.)
- **Code map:** once the merged CLAUDE.md is written, check the map. `{launcher}` is the workspace root, `.` when the update is applied in place; the worktree has no `repos/` of its own:
  ```bash
  node {payload}/.claude/skills/ulysses/scripts/codebase-map.mjs --root . --repos '{launcher}/repos' --check
  ```
  Act on the first case that fits, and run every follow-up command with the same `--root` and `--repos`:
  - **A `CODEBASE.md` that is not `generated`, and `declined` false.** This is the empty stub earlier templates shipped, or a map written by hand. It loads into every session, and this script never touches it on its own. When a repo has `qualifies: true`, ask "`CODEBASE.md` wasn't generated by Ulysses. It's an old stub or a hand-written map. Replace it with a generated map of {qualifying repos} (about {bytes} bytes), keep it, or remove it and its include?" When none qualifies, offer only keep or remove.
    - **Replace** runs `--write`.
    - **Remove** runs `--remove`, which deletes the file and drops `@CODEBASE.md` from CLAUDE.md together.
    - **Keep** runs `--decline`, so the question isn't asked again.
  - **A generated map that is `stale`, or has `uncovered` repos.** Ask "The code map no longer matches the repos{, and leaves out {uncovered}}. Regenerate it{ and add them}? It overwrites any hand edits. [Y/n]". On yes, run `--write`, passing `--repo` for each repo with `inMap: true` and each `uncovered` repo the operator accepted, so the map keeps its coverage. A repo in `uncloned` isn't cloned on this machine. Its section is kept word for word, so say so rather than treating it as a failure.
  - **No map, at least one repo with `qualifies: true`, and `declined` false.** Ask "{repos} has {N} or more tracked files. Generate a code map? It adds about {bytes} bytes to every session. [Y/n]". On yes, run `--write`. On no, run `--decline`, which writes `workspace.codebaseMap: false` so later updates stop asking.
  - **Otherwise** say nothing. That covers no qualifying repo, a declined map, and a map that is current.
- **.gitignore:** Merge new entries from the payload's `_gitignore` into the existing `.gitignore` — do not remove user-added lines. An ignore pattern does not untrack already-committed files: if the workspace still tracks the per-machine catalogs the template now ignores (`git ls-files -- 'workspace-context/team-member/*/index.md'`), untrack them (`git rm -r --cached 'workspace-context/team-member/*/index.md'`), or every machine's regenerations keep dirtying pulls.

### Step 4: Update version and write the baseline

Read `templateVersion` from `.workspace-update/.manifest.json` and update `templateVersion` in `workspace.json` to match.

Then write the template baseline so the NEXT update classifies three ways instead of asking per file:

```bash
node {payload}/.claude/skills/ulysses/scripts/classify-update.mjs --root . --payload {payload} --write-baseline
```

Run it after every Step 3 decision has been made (it runs from the payload because the workspace's own copy may predate this update). In the worktree flow this writes the baseline inside the worktree (`--root .`), so it is committed through the PR and reaches every clone — and it reads the same baseline the classification used (the worktree has none of its own yet, so the payload's reconstructed file supplies the old entries a declined update keeps). It records the hash of every verbatim payload file — what the template now ships — with one deliberate exception: a file whose update was declined (the workspace still holds the old baseline content while the payload ships something new) keeps the OLD entry, so the change is offered again as `updated` next time instead of being filed away. The exception reaches back across a move: a moved file whose update was declined keeps the entry recorded under its old path. It covers an activated rule the same way, once the baseline tracks them (Step 2's note): one whose update was declined keeps the OLD entry for its `.skip` path — the entry its content is classified against — because the active file still holds the old content, and a rule the template has demoted from mandatory keeps the entry its `.md` left behind. From a baseline that does not track them nothing is kept for a rule, nor for a rule with a `.skip` beside it from an entry the active file does not match: those entries were never checked against the active file, and the one written here replaces them. Otherwise the baseline names the new layout alone — each moved file is recorded at its plugin path, and nothing at the old one. Everything else records the payload hash: a file the user kept in their own version reads as `localOnly` (informational) until the template changes it again, and a file nobody touched never reads as a local edit. The command refuses to write an empty baseline — if it errors, the payload path is wrong; do not force it.

Then the `.skip` copies Step 2 found beside active rules — the `activated` entries carrying `skipAlsoInstalled`. Take those entries, and their `skipEdited` and `skipReason`, from Step 2's classification, and do not re-run the classifier after `--write-baseline` to read them again: once the baseline moves on, an untouched old `.skip` reads `skipEdited: true` as well. Ask once about those with neither `skipEdited` true nor a `skipReason` — their content is the template's current version or the one the baseline records, and nothing is registered against them, so deleting them loses nothing: "These rules are active here, and an unused `.skip` copy sits beside each: {files}. The active rule is the one that loads. Delete the `.skip` copies? [Y/n]" — `{files}` their `skip` paths. On yes, delete each. Any other is asked about on its own and never deleted without a yes. One with `skipEdited: true` holds content that is neither the template's current version nor the one the baseline records and exists nowhere else — it may still equal the active rule, which the diff shows: offer it first — "Show how `{skip}` differs from `{active}`? [y/N]", then `git diff --no-index '{skip}' '{active}'`. One with a `skipReason` — a reason registered for the `.skip` path in `.claude/template-modifications.json` — has it shown in its question, which says that deleting the `.skip` removes that registry entry with it: the registry is never edited without the operator's yes, and a key left behind would become the active rule's reason at the next update, by the fallback that applies once no `.skip` sits beside the rule. Ask: "The `.skip` copy beside {active}{ holds content that is neither the template's current version nor the one the baseline records, so deleting it loses it}{ — recorded in the registry: {skipReason}, and deleting it removes that entry too}. Delete it? [y/N]" — each braced clause only when it applies. On no, leave it, and say what that costs: the next update asks again, and while the stray stays, an active rule the operator has edited is asked about on every update — two-way, even when the template has not changed. To deactivate the rule later, rename the `.md` to `.md.skip`, replacing the stray, rather than deleting the `.md`: the baseline describes the active rule, so an older stray left alone would read as a local edit and miss the template's fixes. This follows the baseline on purpose. Until the baseline is rewritten, a tracking baseline's `.skip` entry may describe the copy beside the rule rather than the rule — earlier updates kept it against the `.skip` — and the pair is what tells an update not to believe that entry. An update interrupted between the deletion and the baseline write would leave a baseline that was never checked against the active rule, with nothing left to show it.

### Step 4a: Run idempotent migrators

Two migrators run on **every** update — both idempotent, safe on already-migrated workspaces. Run each and surface its action in the upgrade summary.

```bash
node {payload}/.claude/skills/ulysses/scripts/migrate-claude-md-freshness-include.mjs --root .
```

Output is JSON: `{"action":"appended"|"unchanged"|"skipped"}`.

- `appended` — the workspace's `CLAUDE.md` got the `@local-only-template-freshness.md` include line added at the end.
- `unchanged` — the line was already present.
- `skipped` — no `CLAUDE.md` exists at the workspace root (rare; surface to the user).

```bash
node {payload}/.claude/skills/ulysses/scripts/migrate-canonical-priority.mjs --root .
```

Output is JSON: `{"status":"applied"|"noop","files":[...]}`. Back-fills `priority: critical` on every `workspace-context/shared/locked/*.md` that lacks the field, preserving today's full-load behavior until the user explicitly demotes a file. Skips `local-only-*` files — they are machine-local, never canonical.

Those two are the only migrators the payload carries. The one-shot migrations for older layouts — v0.10's in-worktree sessions, v0.15's rename of `shared-context/` to `workspace-context/` — left the package after v0.31.0-beta.0, and `--upgrade` refuses a workspace older than v0.15.0-beta.0, naming the two-hop route through v0.31.0-beta.0. Draining sessions from the old lifecycle is `/migrate-sessions`'s job, never this skill's.

Always run migrators with `--root .`. They resolve the workspace root from `--root` (default: the cwd) and never from their own location — a migrator invoked from the payload without `--root` would look for the workspace inside `.workspace-update/`.

### Step 5: Post-update verification

First regenerate the context catalogs — an update that adds or renames files under `.claude/` or `workspace-context/` leaves `index.md`/`canonical.md` stale until they are rebuilt:

```bash
node .claude/skills/ulysses/scripts/build-workspace-context.mjs --write --root .
node .claude/skills/ulysses/scripts/build-workspace-context.mjs --check --root .
```

`--check` must exit clean. If it reports drift, re-run `--write` and check again before continuing.

Then run the scripted audit — once, covering everything (gh:180). Build the changed list — every file this update added or changed: the applied `new`, `updated`, and `differs` files, the ones the move carried into the plugin and any skill shadow left at an old path, the activated rules it updated or merged (each at its active path), any restored `deletedLocally` files, plus the merged ones (`CLAUDE.md`, `workspace.json`, `.gitignore`, `.claude/settings.json`, `.mcp.json` as touched) — one path per line into a temp file such as `workspace-scratchpad/update-changed.txt`, then:

```bash
node {payload}/.claude/skills/ulysses/scripts/maintenance-audit.mjs --root . --changed workspace-scratchpad/update-changed.txt
```

Run it from the payload for the same reason as the classifier in Step 2: the workspace's own copy may predate this update. It reuses the sections of `/maintenance` audit that a script can decide (cross-references, frontmatter, structure, git state, catalog integrity, budgets, freshness) and marks findings on changed files `(from this update)`.

Present its report as the verification result. Git-state warnings are expected here — the update's commit hasn't landed yet (Step 7) — and the launcher's replaced `workspace-update` skill copy is reported as info while it matches the payload's. Missing `@local-only-*` imports are info too (machine-local files never appear inside the worktree). Delete the temp changed list afterwards.

- Findings labeled `(from this update)` — caused by this update; fix before committing (usually a new skill missing from CLAUDE.md's list, or a stale catalog).
- Other findings — pre-existing; mention briefly.
- If the audit found issue-severity findings, offer to walk through them with the full `/maintenance` skill. Warnings and infos alone need no follow-up.

Report: "Post-update verification: {N} issues found" or "Post-update verification clean."

### Step 6: Cleanup

Delete the `.workspace-update/` directory at the launcher — in the worktree flow (Step 1) that is the last thing Step 7 does, once the PR/MR is merged and the launcher pulled. Until then it stays: Step 7 restores the launcher's skill copy before the merge, and from that point until the pull the payload's own copy of this skill is the one the `workspace-update-check` hook points at. The payload has been fully processed and is no longer needed. That one deletion also removes the `.template-base/` and `.merged/` staging this update created — both live inside `.workspace-update/`, nowhere else.

### Step 7: Commit

Where the commit lands was decided in Step 1 — the launcher's default branch is never pushed directly.

- **No `origin`:** commit in place on the launcher's default branch — the one sanctioned launcher commit:
  ```bash
  git add -A
  git commit -m 'chore: update workspace from template v{fromVersion} to v{templateVersion}'
  ```
- **`origin` exists:** one sequence, in this order — it opens in the task worktree created in Step 1, moves to the launcher ahead of the merge, and ends with the payload:
  1. From the worktree, commit the applied update, push the branch, and open the PR/MR through `node {scripts}/task-pr.mjs --create --root '{launcher}'` (`{scripts}` resolves as in Step 1 — the payload's copy whenever the workspace's own is missing; `--root` names the launcher even though the command runs from the worktree, because the script derives the worktree's path from it). The workspace repo is addressed as `.`, so pass its PR body as `--body-file '.={path}'` (a repo with commits to merge but no body file is an error). Have the run's JSON written with `--out` under `{launcher}/workspace-scratchpad/` — outside the worktree and gitignored, so it dirties neither — because step 3 hands that file back to `--merge` as `--prs`. If task-pr reports the forge unsupported, open the MR with the forge's own CLI (for GitLab, `glab mr create`) from the worktree and say so in the report.
  2. At the launcher, before the merge, restore the bootstrapped skill. `--upgrade` replaced this skill's copy in the launcher — a tracked modification — and a dirty launcher blocks the pull task-pr runs once the PR/MR is merged. Restoring it this early loses nothing: the merged PR delivers the same content or takes the old folder away, the running session has already loaded the skill, and the payload still holds its own copy, the one the `workspace-update-check` hook points at for as long as the payload exists. The copy sits where `--upgrade` put it: `.claude/skills/ulysses/skills/workspace-update/` in a workspace that already had the plugin, `.claude/skills/workspace-update/` in one that had not — and in that second case the update has just moved the skill into the plugin, so the merged PR removes the old folder. If `SKILL.md.local-backup` sits there (a customised skill the CLI backed up), move it somewhere safe first (e.g. `workspace-scratchpad/`), then, with `{skill}` that folder:
     ```bash
     git -C {launcher} checkout -- '{skill}'
     git -C {launcher} clean -f -- '{skill}'
     ```
  3. Merge the PR/MR with task-pr's `--merge`, again with `--root '{launcher}'` and with `--prs` naming that file — on the operator's say-so, under the entry's `mergeApproval` as `/complete-work` handles it. Under `ask` (the default), ask `Merge? [Y/n]` and merge on "y". Under `auto`, merge without asking. Under `operator`, report the PR/MR link and stop; merge with `--approved` only once the operator says merge, or carry on once they merge it in the forge UI. On "n" the PR/MR stays open, and so do the worktree and the payload. Once task-pr has merged, it pulls the launcher `--no-rebase --ff-only` itself, and the update is on the launcher, the new skill copy included. When task-pr did not open the PR/MR, or the operator merges it in the forge UI instead, it is merged without task-pr and nothing pulls the launcher.
  4. Pull by hand only when task-pr did not pull — it reported `pullFailed`, or a `pullSkipped` other than `workspace merged locally` (the launcher already holds the update), or the merge happened without task-pr:
     ```bash
     git -C {launcher} pull --no-rebase --ff-only
     ```
  5. Rebuild the catalogs — the pull can delete the gitignored per-user `workspace-context/team-member/{user}/index.md` (tracked before this update, untracked by it) that `CLAUDE.local.md` imports:
     ```bash
     node {launcher}/.claude/skills/ulysses/scripts/build-workspace-context.mjs --write --root {launcher}
     ```
  6. Remove the update worktree and its local branch:
     ```bash
     node {launcher}/.claude/skills/ulysses/scripts/task-worktree.mjs --root {launcher} --remove --repo . --branch 'chore/template-update-{version}' --delete-branch
     ```
  7. Delete the payload (Step 6).

  Newly added skills appear only after this merge — start a new chat or `/reload-plugins` to pick them up.

Once the update has landed — the commit in the no-`origin` flow, the pull in the `origin` one — refresh the launcher's freshness banner:

```bash
node {launcher}/.claude/skills/ulysses/scripts/refresh-template-banner.mjs --root {launcher}
```

The banner (`local-only-template-freshness.md`, which CLAUDE.md imports) names the version the workspace was on, and only a session start or `/maintenance` would otherwise rewrite it, so the next chat would be told to install the update just applied. The command prints its result as JSON; a check that cannot run prints `{ "error": … }` and still exits 0, because a stale banner must never fail an update — mention it in the report, and leave the banner to the next session start or `/maintenance`.

Report: "Workspace updated to v{templateVersion}." Then one of two closing lines. When this update moved machinery into the plugin or retired a hook registration — and only then — end with: "Restart Claude Code (or run /reload-plugins) so the plugin's hooks replace the old registrations." The running session keeps the registrations it started with, and the scripts they name are gone. Otherwise: "Restart Claude Code if rules or hooks changed."

### Step 8: Legacy-session nudge

Sessions left over from the old session model are work from before the task lifecycle. Step 5's audit already counts them, from the sessions directory alone (`workspace.workSessionsDir`, default `work-sessions/`; entries whose names start with a dot, such as `.archived/`, never count), and reports them as one info line naming each session. When that line is in the audit, end the report with it: "This workspace still has {N} work session(s) under the old session model — `/migrate-sessions` can inventory and drain them." Suggest only; the operator decides whether and when. Nothing needs switching for new work: it starts as a task whatever `workspace.json` holds.

## Notes

- The CLI (`npx @ulysses-ai/create-workspace@beta --upgrade`) stages the payload; installs the current copy of this skill before the operator runs it — into `.claude/skills/ulysses/skills/workspace-update/` in a workspace that has the plugin, and into `.claude/skills/workspace-update/` in one that does not yet, so `/workspace-update` runs the new procedure either way (a locally customised SKILL.md is backed up as `SKILL.md.local-backup` first); stages a reconstructed baseline inside the payload as `.template-baseline.reconstructed.json` when the workspace has none; and stages the installed version's template files as `.template-base/` (the merge base `differs` files are merged against) whenever that tarball could be fetched — the launcher itself gets no new untracked files, and Step 7 restores the launcher's skill copy before the merge, rebuilds the per-user catalogs the pull may delete, and removes the update worktree with its branch
- This skill never uses the plugin-root variable. On a workspace that has no plugin yet it runs from the bootstrap copy, where nothing is substituted, so every script call names the payload's copy while the payload exists
- From 0.30 the template's machinery is the Ulysses plugin at `.claude/skills/ulysses/`, and the update that takes a workspace there is a move, not a reinstall: each file is classified against the copy the workspace already holds, so unedited files move silently, locally edited ones keep their edits, and only a file edited on both sides is asked about. Skills and scripts of the workspace's own never move. Old hook registrations are retired because the plugin registers the same hooks, hooks the workspace had switched off are recorded in `workspace.disabledHooks`, and the registry's keys follow their files. The update is finished when the baseline is rewritten — only the offer to delete unused `.skip` copies beside active rules (Step 4) follows — and re-running it after an interruption picks up where it stopped, since neither apply mode repeats work it has already done
- Never overwrites without asking — `new` and `updated` files are batched behind one confirmation; `differs` files are three-way merged against the staged base when there is one (clean merges batch behind one confirmation, conflicts are resolved one file at a time with the operator's yes, files without a base fall back to the per-file ask); `config` files (`.mcp.json`, `.claude/settings.json`) are merged key by key (array-valued keys union-merged) and never copied wholesale; `localOnly` files are never asked about (local edits to files the template didn't touch)
- Preserves local modifications, custom content, the workspace's own MCP servers and settings, existing `workspace.json` keys (the legacy `localFiles`/`templateModifications` keys excepted — they migrate to the registry with the operator's yes), and deliberately activated rules — which stay active under their `.md` name and, being still the template's, receive its later changes to their `.skip` like any other file: batched when untouched here, merged three-way when edited on both sides
- `.claude/template-modifications.json` is the workspace's own registry of deliberate divergences — `localFiles` it owns outright (never offered), `modifications` it keeps with a reason (still updated, reason shown at each decision). The template never ships or overwrites the file; this skill reads it, offers to record a reason when the operator keeps an edit, migrates the legacy `workspace.json` keys into it, offers to drop entries that no longer describe the file, and stops on a registry that doesn't parse until the operator fixes the JSON
- The template baseline (`.claude/.template-baseline.json`) is what separates `updated`, `differs`, and `localOnly`: entries hold the payload hash of the last-shipped content (unapplied updates keep the older entry), so a deliberately kept local edit stays visible across updates while an untouched file never prompts
- The launcher's default branch takes a template-update commit only when the workspace repo has no `origin`; with an `origin`, the update lands through a task worktree, a branch, and a PR/MR — the default branch is never pushed directly
- Can be run multiple times safely (idempotent) — if `.workspace-update/` doesn't exist, it reports no payload and exits
- Initial setup is handled by `npx @ulysses-ai/create-workspace@beta --init` + `/workspace-init` — this skill is for subsequent updates only
- The `.sh` to `.mjs` hook migration is a one-time transition for workspaces created before hooks moved to JavaScript
- The post-update audit is read-only and non-blocking — it surfaces issues, labels the ones this update caused, and never prevents the update itself
