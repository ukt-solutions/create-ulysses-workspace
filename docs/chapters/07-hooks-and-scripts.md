# Hooks and Scripts

Hooks and scripts are the automation layer of the workspace. Hooks fire automatically in response to Claude Code events — a conversation starting, context being compacted, a subagent launching. Scripts consolidate mechanical git sequences that skills need to run. Together, they handle the work that should happen without you thinking about it.

This chapter explains what hooks and scripts do, when they fire, and how they work. Both ship inside the `ulysses` plugin, at `.claude/skills/ulysses/`: the hooks in its `hooks/` folder and the scripts in its `scripts/` folder.

---

## What Hooks Are

A hook is a Node.js script in the `ulysses` plugin's `hooks/` folder — `.claude/skills/ulysses/hooks/` in a workspace — that runs automatically when Claude Code emits an event. You do not invoke hooks — they fire on their own. Their job is to inject context, enforce constraints, or record state at key moments in the conversation lifecycle.

Hooks communicate with Claude through a simple mechanism: they can return an `additionalContext` string that gets injected into Claude's context, at session start, when a subagent starts, or alongside a tool call. This is how hooks influence behavior without requiring user action. The string goes where Claude Code's hooks documentation says it does: under `hookSpecificOutput`, with `hookEventName` naming the event that fired. The shared `respond()` helper in `hooks/_utils.mjs` builds that shape from the event each hook passes it. Before v0.32 it printed the string at the top level, which Claude Code does not read, so none of these hooks reached the model. A hook can say "this workspace still has sessions to drain" or "you are about to write to a repo outside a worktree" and Claude will see that information and act on it.

The workspace ships with ten hooks. The plugin registers seven of them as scripts in its own `hooks/hooks.json`, across five Claude Code events. Its hooks module runs the before-tool-call checks and the GitLab link previews in-process (see below), so neither a tool call nor a reply starts `node`:

| Event | Hooks |
|---|---|
| `SessionStart` | `workspace-update-check.mjs`, `session-start.mjs`, `version-freshness-check.mjs` |
| `SubagentStart` | `subagent-start.mjs` |
| `PreCompact` | `pre-compact.mjs` |
| `PostCompact` | `post-compact.mjs` |
| `PreToolUse` | the hooks module: `workspace-update-check`, `bash-output-advisory` and `repo-write-detection` |
| `SessionEnd` | `session-end.mjs` |
| A reply being drawn | the hooks module: `gitlab-link-previews` |

### Where hooks are registered

The folder is a plugin because it carries a manifest, `.claude/skills/ulysses/.claude-plugin/plugin.json`, and from a trusted workspace Claude Code reads the plugin's `hooks/hooks.json` for what to run. [Chapter 10](10-installation-and-upgrades.md#the-ulysses-plugin) covers the manifest and the trust step. For hooks, three things about the registration matter.

Each hook is registered in **exec form**: the program and its arguments are separate fields, and no shell reads them.

```json
{
  "hooks": {
    "PreCompact": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": ["${CLAUDE_PLUGIN_ROOT}/hooks/pre-compact.mjs"],
            "timeout": 5,
            "statusMessage": "Asking the summary to list uncaptured work..."
          }
        ]
      }
    ]
  }
}
```

- **`"command": "node"` with an `args` array.** Claude Code starts `node` and hands it the arguments as they are. There is no command line to quote, so nothing in the registration depends on the platform. The registrations the template used to write in `settings.json` were one shell command line per hook, with a fork in each for Git Bash on Windows; the exec form needs neither.
- **`${CLAUDE_PLUGIN_ROOT}`** is replaced with the plugin's own folder when a hook runs, so the one registration finds the script in every workspace, wherever it lives. Claude Code substitutes it in a plugin's hook registration and in a plugin skill's own `SKILL.md`. It is not substituted in text read as a file — a rule, CLAUDE.md, a recipe, a supporting file — which arrives as written, and it is not exported to the shell. That is why everything else names a script by its workspace path, `.claude/skills/ulysses/scripts/<name>.mjs`.
- **`timeout` is in seconds.** Each hook gets 5, except `session-start`, which gets 30, and `session-end`, which gets 15.

All the events sit under one `hooks` key. Beside it only `modules` and a `description` are allowed. An event written at the top level of the file is not read: `claude plugin validate` rejects a file shaped that way, and the plugin loads with no hooks.

`modules` names the plugin's **hooks module**, `hooks/register.tsx`. It holds function hooks, which Claude Code runs inside its own process from 2.1.331 on, so a function hook starts no `node` on the tool call it judges. The manifest declares that floor under `engines`. The module's hooks sit beside the command hooks: a hook moves into the module on its own, keeping its name, and `hooks/_function-hooks.mjs` lists the names that have moved so the audits still count and check them. Claude Code takes one tool-call hook per module, so the checks that have moved share it, each failing on its own without holding up the call. All three before-tool-call hooks have moved: `bash-output-advisory` and `repo-write-detection` whole, and the before-tool-call half of `workspace-update-check`, whose session-start half stays a command hook. `gitlab-link-previews` has only ever run there. The module also draws the task band above the prompt, described at the end of the inventory below. Its own tests, `hooks/register.test.tsx`, run with `claude plugin test`.

```json
{
  "modules": ["./register.tsx"],
  "hooks": { "...": "the command hooks, as above" }
}
```

The workspace's own `.claude/settings.json` registers none of these hooks. It did before 0.30, when each hook sat in `.claude/hooks/` and was registered there; the plugin's registration replaced those entries. A workspace should not add one back, because the hook would then fire twice.

### Disabling a hook

The plugin registers the hooks, and a workspace cannot unregister what a plugin provides. The switch is a list in the workspace's own `workspace.json`, under `workspace.disabledHooks`:

```json
{
  "workspace": {
    "disabledHooks": ["bash-output-advisory"]
  }
}
```

An entry is a hook's name, the one this chapter lists it by: for a command hook, its script's file name without `.mjs`. The ten are `bash-output-advisory`, `gitlab-link-previews`, `post-compact`, `pre-compact`, `repo-write-detection`, `session-end`, `session-start`, `subagent-start`, `version-freshness-check` and `workspace-update-check`. Because the switch works by name, one entry covers every place the hook runs: `workspace-update-check` is off at session start and before tool calls alike, in its command hook and in the hooks module.

Three edges of the list are worth knowing:

- **It silences the plugin's copy only.** The list takes effect when the plugin is what runs the hook. A registration the workspace wrote itself in `settings.json` is its own, and it keeps running.
- **Invalid input disables nothing.** No `workspace.json`, one that does not parse, or a `disabledHooks` that is not an array all mean every hook runs. A broken file must never silence the guards.
- **A name that is not one of the ten matches nothing.** `/maintenance` reports each such entry as an info finding, because it reads as though a guard were off while nothing is.

## Hook Inventory

The hooks below follow that table, so each entry can be checked against `hooks.json`. `workspace-update-check` has one entry although it runs in two places.

### workspace-update-check

**Fires:** When a Claude Code conversation begins (`SessionStart`, as a command hook), and then before every tool call (in the hooks module).

**Does:** Checks whether a `.workspace-update/` directory exists. That directory means the CLI has staged a template payload — a first-time init or an upgrade — that has not been applied yet. If there is none, the hook says nothing. If there is, it reads the payload's manifest and injects a message marked `MANDATORY`: read the staged skill's `SKILL.md` (`workspace-init` for an init payload, `workspace-update` for an upgrade) and follow it before doing anything else. An upgrade message names both versions. A payload staged before the current chat began is called out as one that survived a previous session; the chat's start is the first record of its transcript. One that this chat staged and is applying is not, however long the update takes. Both halves build the message with `hooks/_update-notice.mjs`, so it reads the same at session start and before a tool call. Before a tool call you see it too: the plugin's status line reads "Workspace update pending — run /workspace-update" until the payload is gone. [Chapter 10](10-installation-and-upgrades.md) covers the upgrade flow.

### session-start

**Fires:** When a new Claude Code conversation begins.

**Does:** Begins with the workspace name and a one-line summary of `workspace.json` (`Workspace config (workspace.json):` — tracker, forge, repo names), which is why CLAUDE.md no longer imports workspace.json itself. The summary leaves out `sessionModel` on purpose: nothing routes on it, and a workspace made before the task lifecycle still holds `"session"` in its file — echoed into every chat, that would read as the lifecycle in use. It then names this chat's record (`Chat record:`) and the workspace root (`Workspace root:`), so skills never have to derive either. Between the two, a chat whose record says it leads a plan gets a `Plan:` line with the plan's path. It tells the chat to read the plan before acting, because the plan may have changed since the chat last read it. After a compaction the line says the plan may have changed since the summary was written instead. A plan file that is gone is said to be. It points at `/workspace-init` when this machine is missing something that skill provides — repos that are not cloned yet, a user identity, or `CLAUDE.local.md`. When `workspace.json` has a team roster, it adds a `Team identity:` line for each way this machine disagrees with it. That covers a `workspace.user` that is an alias or missing from the roster, and git committing as another member. Each finding names its fix, and none needs the network.

When `workspace.forge.account` or `workspace.tracker.account` is set, it asks `gh` which account is active: `gh config get -h github.com user`, answered from gh's own config file, so again no network. An account makes Ulysses take that account's stored token for its own calls and pushes, but it is no global switch — a bare `gh` command in the chat still acts as whichever account gh has active. So when the active account is none of the workspace's, one line says so: `gh's active account is octo-personal; this workspace runs as octo-work. Ulysses uses octo-work's token for its own calls and pushes, but a bare gh command here acts as octo-personal.` A workspace with no `account` asks nothing, and a `gh` that is missing, fails or does not answer within three seconds adds nothing. It fetches each cloned project repo (best effort) and reports `Repos synced:`.

It then brings the workspace repo's `repo-{name}` remotes in step with the clones, through [repo-remotes.mjs](#repo-remotesmjs), so that a pull request opened in a project repo is matched to a chat at the workspace root. A `Repo remotes:` line follows only when a remote was added, updated, removed or adopted, or when a clone could not get one: every session pays for each line, and on an ordinary launch there is nothing to say.

Whether the workspace still holds sessions from the lifecycle earlier versions had is a fact about the sessions directory, not about that key, and the hook reports it as such. When the sessions directory (`workspace.workSessionsDir`, default `work-sessions/`) holds an entry whose name does not start with a dot, one line says how many work sessions still sit under the old session model, and that `/migrate-sessions` can inventory and drain them. Whatever is in that directory is work from before the task lifecycle, and an archive under `.archived/` does not count. The maintenance audit reports the same count, and `/workspace-update` takes it from there.

When finished work has left enough behind, one line says how much and names the command that clears it: `Tidy: 8 worktrees, 3 branches and 2 old notes look finished. /maintenance tidy checks them and asks before removing anything.` It takes 10 items by default, and it is said once a day, to the first chat that starts at the workspace root. The count comes from [tidy.mjs](#tidymjs) and from local files and refs alone, so it is a hint: the forge is asked only when you run the tidy.

It then lists the team-visible files under `workspace-context/shared/` by topic, lifecycle and last update under a `Workspace context:` heading, so the conversation starts aware of them.

If there is no `workspace.json`, it says so and points at `/workspace-init` instead.

Claude Code runs the hook again after every compaction, with `compact` as the source, and that run adds one more line. It says the chat was just compacted and that what the summary lists under "Not yet captured" now exists only in that summary, to be saved with `/braindump` or `/handoff`. It also says each summary is kept in the chat drawer as `compaction-*.md`. Each claim is made only while the hook behind it is on: with `pre-compact` in `workspace.disabledHooks` the line asks for capture without naming the list, and with `post-compact` there it leaves out the drawer. Of the three hooks around a compaction, this is the only one whose output Claude reads afterwards: [pre-compact](#pre-compact) writes the list into the summary and [post-compact](#post-compact) keeps the copy.

This is how `/start-work` and `/complete-work` find the chat's record and the launcher's path — the hook has named both before you type anything.

### version-freshness-check

**Fires:** When a new Claude Code conversation begins.

**Does:** Refreshes the template-freshness banner that CLAUDE.md imports under Workspace Config (`local-only-template-freshness.md`). It compares the workspace's `templateVersion` with the newest template on its release channel, asking the npm registry when its cached answer is older than 24 hours or the installed version has moved past what it knows, and showing the last known state in between. The hook injects nothing itself and never stops a session from starting, even when the registry cannot be reached. Set `workspace.versionCheck.ambient` to `false` to turn the check off.

### subagent-start

**Fires:** When Claude Code launches a subagent (a separate Claude instance for a subtask).

**Does:** Injects the workspace's canonical truths — the files in `workspace-context/shared/locked/` — into the subagent's context. Subagents start without the conversation's history. Most of them load CLAUDE.md and the rules, and the canonical truths with them, but the built-in Explore and Plan subagents skip both. The hook covers those: every subagent receives the team's canonical truths without anyone remembering to pass them on.

Not every file is pasted in whole. A locked file is inlined, with its frontmatter stripped, when it is at most `workspace.subagentInlineMaxBytes` (8 KB from the template). A longer one becomes a one-line pointer giving the file's name, description and size, for the subagent to read if its task touches it. Gitignored files and `local-only-*` files are never included. If the inlined files together exceed `workspace.subagentContextMaxBytes` (32 KB), the largest are turned into pointers first, until the total fits.

This is one of the most important hooks in the workspace. Without it, subagents would need explicit context pasted into every dispatch. With it, team truths arrive automatically.

### pre-compact

**Fires:** Before Claude Code compresses the conversation context, whether you run `/compact` or the context window fills up.

**Does:** Shapes the compaction summary. A PreCompact hook can't add context for Claude. What Claude Code does with its plain-text output is hand it to the summarizer as instructions, alongside anything you typed after `/compact`. This hook asks the summary to end with a section headed "Not yet captured". That section lists each decision, finding, open question and next step that exists only in the conversation, meaning it isn't in a commit, in `workspace-context/`, in the chat drawer or on a tracker issue, and it closes by recommending `/braindump` and `/handoff`.

The full conversation is still in front of the summarizer when this hook fires, so the list comes from everything that was said, not from what survived. After compaction the list is the first thing Claude reads. The session-start hook adds a matching reminder to capture it.

### post-compact

**Fires:** After context compaction completes.

**Does:** Keeps the summary. Claude Code gives a PostCompact hook no way to reach Claude, and shows its output only to you, but it hands the hook the summary the compaction produced. The hook writes that summary to the chat drawer as `workspace-scratchpad/chats/{chat}/compaction-{time}.md` and prints nothing. Each compaction adds a file, so the drawer holds the record of what every summary kept, including what it listed as not yet captured, even after a later compaction replaces the summary in the conversation. Before writing, it names the chat and reconciles its record the way session-start does, so a chat renamed since its last session start moves its drawer to the new name rather than leaving it behind. A drawer that can't be written is skipped silently: losing the copy is no reason to fail a compaction.

### repo-write-detection

**Fires:** Before every Bash, Edit and Write call, in the hooks module. It judges the call in-process and tells you with a toast as well as telling Claude.

**Does:** Enforces write restrictions when running from the workspace root (the launcher, on its default branch). Only `workspace-scratchpad/`, `local-only-*` files and the task model's worktrees (`repos/{repo}/.claude/worktrees/{slug}/` and `.claude/worktrees/{slug}/`) are writable from the root. Attempts to write to the source clones in `repos/`, to `workspace-context/`, or to the template files under `.claude/` trigger a warning telling Claude that work belongs in a worktree: that of the chat's open task, which the repo can join, or of a new one. So do attempts to write under `work-sessions/`, where a workspace may still hold folders from the session lifecycle of earlier versions. A Bash command is judged by what it writes, never by the paths it only mentions. The hook reads the command in pieces:
- It follows `cd`, `NAME=value` assignments, `~`, `if`/`then`/`do`/`{ }`/`( )`, backslash-newline continuations, and the directory Claude Code says the command runs in.
- It skips heredoc bodies, which are data.
- The writes it judges are the targets of `rm`, `mv`, `cp`, `mkdir`, `touch`, `tee`, `chmod`, `sed -i`, `find -delete` and output redirects, the `package.json` that `npm version` and `npm install` change, and the repositories a git `commit`, `add`, `merge`, `rebase`, `reset` or branch switch changes.
- A git write warns when it changes a source clone. It also warns when it changes the launcher while the launcher is on its default branch with an `origin`. The sanctioned launcher commits — `/workspace-init`'s, on its own branch, and `/workspace-update`'s in a workspace with no `origin` — pass.

Reads also pass, as do `git pull`, `fetch`, `push`, `tag` and `stash`, discarding changes (`git checkout` of paths, `git restore`, `git clean`), a plugin script run with `node`, and a command that only names `.claude/` in an argument. A chat rooted in a task worktree gets no warning: its writes are the task's.

The reading is not a shell. It does not judge what it cannot resolve: a command substitution or an unknown variable, and everything after a `cd` to one of those. Nor does it judge a program it does not know, such as a script that writes files itself, `xargs`, or `bash -c`. The Edit and Write tools are judged by the file they write.

The hook takes the workspace from the session's project directory — the one Claude Code names for the session — and never from its own location, so it needs no copy of `.claude/` beside it, and it judges a relative path from the session's working directory. It asks git about the launcher's branch only when a command's git write targets the launcher itself. A chat opened inside a worktree that the old session lifecycle left behind therefore has that worktree as its workspace, and gets the same warning with one line more: this checkout is a leftover session worktree, and `/migrate-sessions`, run from the workspace root, is what to do with it. That root is found from the folder layout alone, and only when a warning is due, so the common path pays nothing for it.

### bash-output-advisory

**Fires:** Before every Bash call, in the hooks module.

**Does:** Gives the model a one-line advisory when a command is likely to flood the context with output. It recognizes four shapes: a test runner with nothing scoping it (`npm test`, `cargo test`), a recursive `grep` without `--include` or `--exclude`, `find` on `/` or the home directory without `-name` or `-path`, and `cat` on a `.log`, `.jsonl` or `.ndjson` file. The advisory suggests scoping the command — a path, a filter, or a pipe to `head`, `tail` or `grep`. A command already piped to a bounding command, or redirected to a file, gets none. The hook never modifies or blocks the command: the model decides what to do with the hint. Its patterns are deliberately narrow, because a false positive teaches the model to ignore the hook.

### session-end

**Fires:** When a Claude Code conversation ends.

**Does:** Appends one entry to the disposable session log at `workspace-scratchpad/session-log.jsonl`, and does nothing else. The line records when the chat ended and why; `/maintenance` and `workspace-diagnostics.mjs` read the log, aggregated by event and reason. A hook that threw would break the chat's end, so the line is written whatever the hook is given.

### gitlab-link-previews

**Fires:** Each time one of Claude's replies is drawn, in the hooks module, in a workspace that uses GitLab. That is one whose `workspace.json` names a GitLab host: that of a `gitlab-issues` tracker, that of a `gitlab` forge, or, unless the forge's `type` is `github`, that of a repo whose `remote` is on gitlab.com or the forge's `host`. A tracker or forge with no `host` means gitlab.com. Claude Desktop previews GitHub links by itself, and this leaves them alone.

**Does:** Previews the GitLab merge requests and tickets a reply links to on those hosts:
- **In the reply,** each link gets a mark for its state: 🟢 open, ⚪ draft, 🔵 merged, 🔴 closed. A bare address, or a link whose words only name the item (`!12`), also gets the title. A link with words of its own keeps them.
- **Under the reply,** a row has an entry for each, such as `!12 open`. Hovering one shows a card: title, author, age and state, then a merge request's changed lines, pipeline, approvals and unresolved threads, or a ticket's assignees and labels. In the terminal the card needs the fullscreen layout.

Only the drawing changes. The stored reply, and what Claude reads back, stay as written, and links inside code are left alone.

**Reads:** `glab api graphql`, one query for up to five links on a host and at most 20 links a reply. A reply can link to any host, and `glab` may send a token to the one it is given, so only the hosts `workspace.json` names are asked. The reply never waits: it is drawn as written, and again when the answer lands. When `glab` is missing, signed out, fails, or takes more than 8 seconds, it stays as written and nothing is reported.

**Refreshes:** Only when a reply is drawn again and what is known of a link is old: a minute for an open item, 30 minutes for a merged or closed one, 5 minutes when `glab` had no answer. An old reply can therefore show an old state.

### The task band

The band is not a hook in the list above and has no name in `disabledHooks`. It is drawn by the hooks module, on every surface Claude Code draws on: the terminal, the desktop app, VS Code and mobile.

**Shows:** One dim row above the prompt for each task of the chat. A row gives the task's tracker issue (`no issue` when it has none), its branch, the repos the branch has a worktree in, and its pull request with its checks, such as `gh:199 · feature/x · app · PR #187 open, checks 3/3`. A branch open in several repos is one row. A chat with no tasks shows no band, and the band steps aside while Claude Code shows a survey.

**Reads:** The chat record in `workspace-scratchpad/chats/` whose `sessionId` is the session's own, which is how `chat-record.mjs --whoami` finds it. It asks `gh pr view` in the repo's source clone, or at the workspace root for the workspace repo. A record that does not parse draws nothing. When `gh` is missing, signed out, fails, or takes more than 4 seconds, the row says `no PR`.

**Refreshes:** When the session starts and at the end of each of Claude's own turns, whenever some surface is drawing the session. Claude Desktop runs its sessions through the SDK, so they count as non-interactive, but the app draws them, so they get the band. A session no surface draws, such as `claude -p`, never asks `gh` at all, and a subagent's turn does not refresh the band. The refresh runs in the background, so it holds up neither the first prompt nor the end of a turn. Nothing runs between turns, so a task started or a PR opened mid-turn appears shortly after the turn ends.

## What Scripts Are

Scripts are Node.js files in the plugin's `scripts/` folder, `.claude/skills/ulysses/scripts/`, that consolidate mechanical git sequences. Skills call them — you do not call them directly. They exist to reduce the number of individual shell commands that skills need to issue, which reduces token overhead and error surface.

A script is named by its workspace path, `.claude/skills/ulysses/scripts/<name>.mjs`, which reads the same from a rule, from CLAUDE.md and from a file read with the Read tool. In a plugin skill's own `SKILL.md` the same script is written with `${CLAUDE_PLUGIN_ROOT}` in place of `.claude/skills/ulysses`, which Claude Code substitutes when it loads the skill.

The command scripts take explicit arguments, fail loudly on errors, and print a JSON result for the calling skill to parse. Those that the task lifecycle and the maintenance and update skills use are listed below.

Two of these files are adapter layers rather than command sequences: `.claude/skills/ulysses/scripts/forges/interface.mjs` and `.claude/skills/ulysses/scripts/trackers/interface.mjs`. Skills never call `gh` or `glab` directly for pull-request, release, workflow-run, or issue operations — they call `createForge()` / `createTracker()`, which dispatch to a `github` or `gitlab` module behind a single method surface. The adapter choice lives in `workspace.json` (`workspace.forge.type`, with `workspace.forge.host` naming a self-managed GitLab), and when no type is set, each repo's own origin host picks its adapter — so one workspace can mix GitHub and GitLab repos.

Operations normally run as whoever is logged in to `gh` or `glab`. Two settings, each on `workspace.forge` or `workspace.tracker`, make them run as another identity instead. `account` is for the common case, several GitHub accounts logged in to one `gh`: gh keeps one of them active and any session may switch it, so a workspace whose repos belong to another of them fails with a 403 or a 404 for as long as that one is not active. An `account` names the login the workspace runs as and stands for a `writeIdentity` of `"all"` whose token command is `gh auth token --user <account>`, which prints that account's stored token and leaves the active account alone. It is GitHub-only, a block gives it or a `writeIdentity` and never both, and the tracker takes none from the forge: each block sets its own. `writeIdentity` names a token command and says how much of the adapter runs under it. A list of operations is for a repo whose default branch requires an approving review, where nobody may approve their own PR: it defaults to `prCreate` for a forge and to `createIssue`, `comment` and `closeIssue` for a tracker, and each listed operation gets a token of its own. `"operations": "all"` is for a workspace whose repos only the other account can read, where the reads before a write would otherwise answer 404: every call the adapter makes to `gh` or `glab` then runs under the identity, `claim` included, with one token per adapter, minted on its first call, so "assigned to me" means the identity's issues. `claim` and `listAssignedToMe` ask the forge who the token belongs to (`gh api user`), so under `"all"` the token has to be able to read the user endpoint: a bot's or a person account's can, a GitHub App installation token cannot, and with one of those those two calls stop with an error instead of running as the person. In either form the token command is an argv array, run without a shell from the workspace root, and it must print only the token within 30 seconds. The token reaches the child only in `GH_TOKEN`/`GH_ENTERPRISE_TOKEN` or `GITLAB_TOKEN`. A failing command stops the operation and never falls back to the logged-in account. `task-pr.mjs` checks the command before its first push and before its first merge, and `/maintenance` reports a malformed block or account.

The identity covers the adapter's calls, and one git command besides. Under `"all"`, for a GitHub repo only, `task-pr.mjs` hands its own `git push` the token in `GH_TOKEN` and `GH_ENTERPRISE_TOKEN`; only an https remote served by gh's credential helper takes it, an SSH remote uses its key, and a remote alias in `~/.ssh/config` is the way to give a repo another account's key. Every other git command runs with the person's own git credentials: the fetch made when a task worktree is created, the fetch and rebase `/complete-work` runs, and the launcher's `git pull` after a merge. Since the token sits in the push's environment, the repo's own git hooks, `pre-push` among them, can see it.

The tracker adapters also share an epic surface — `listEpics()`, `getEpic()`, `createEpic()`, `setIssueEpic()`, `listEpicIssues()` — the same method surface on both backends. By default an epic is the label `epic:{name}` carried by every issue in it (the prefix is configurable via `workspace.tracker.epicLabelPrefix`); GitLab Premium instances can instead set `workspace.tracker.epics: "native"` to use group epics — and when those endpoints answer 403/404 (no Premium licence, no group access), the adapter throws an error pointing back at label mode rather than silently downgrading. `/start-work` reads the epic list before creating a new issue and offers an epic picker once any epic exists.

### task-worktree.mjs

Creates, removes and detects the worktrees of the task lifecycle, where a task is one issue, one branch and one worktree per repo it touches. `--create` makes a worktree at `repos/{repo}/.claude/worktrees/{slug}/` — the same location Claude Code's own worktree feature uses — or at `.claude/worktrees/{slug}/` for the workspace repo itself, which is addressed as `.`. A new branch starts from the repo's default branch, or from the branch `--base` names. `--remove` tears one down. `--detect` works out which task the chat is working on; because a task's chat stays at the workspace root rather than inside a worktree, it consults the chat record as well as the current directory, and reports `task` or `none`. [Chapter 2](02-work-sessions.md#the-chat-record-and-the-drawer) covers the record.

```bash
node .claude/skills/ulysses/scripts/task-worktree.mjs --root . --create --repo "my-app" --branch "bugfix/fix-auth"
node .claude/skills/ulysses/scripts/task-worktree.mjs --root . --remove --repo "my-app" --branch "bugfix/fix-auth"
```

### chat-record.mjs

Reads and updates the chat record at `workspace-scratchpad/chats/{chat}.json`: the tasks a chat has open, each with its work item, branch and repo, and its base when it merges somewhere other than the default branch. `--add-task` and `--remove-task` change that list, `--add-task --base` records or changes the base, `--whoami` recovers the chat's own name, and `--owner` names the chat that owns a work item's open task. `--remove-task` takes the entries that match every selector it is given, and needs a work item or a branch: a work item alone takes every branch of that item, a branch alone takes every entry on that branch whatever its work item, and `--repo` keeps either to one repo. A call that matches nothing still exits 0 and prints its result with `"action": "unchanged"`, and writes one line to stderr naming the selectors that matched nothing.

The record follows its chat. A renamed chat takes its record and drawer to the new name at the next session start. `/clear` gives a chat a new session id and leaves its name, so the cleared chat goes on with the record under that name, open tasks and plan included, unless another running session holds it.

The record also names the plan a chat leads, when it leads one: the topic of the file at `workspace-scratchpad/plans/{topic}.md`. `--set-plan` records the lead and `--clear-plan` releases it, and each prints its result as JSON with an `action`. One chat leads a plan, and a chat leads one plan. So `--set-plan` refuses, and writes nothing, when another chat leads the plan or when this chat leads another. The error names the chat that holds the plan, or the plan the chat already leads, and says how to release it. Whether a plan changes hands is the operator's decision. [Chapter 2](02-work-sessions.md#leading-from-a-plan) covers the lead.

```bash
node .claude/skills/ulysses/scripts/chat-record.mjs --root . --add-task --chat "fix-login" --work-item "gh:42" --branch "bugfix/fix-auth" --repo "my-app"
node .claude/skills/ulysses/scripts/chat-record.mjs --root . --add-task --chat "fix-login" --work-item "gh:42" --branch "bugfix/fix-auth" --repo "my-app" --base "integration/wave-3"
node .claude/skills/ulysses/scripts/chat-record.mjs --root . --remove-task --chat "fix-login" --branch "bugfix/fix-auth" --repo "my-app"
node .claude/skills/ulysses/scripts/chat-record.mjs --root . --owner "gh:42"
node .claude/skills/ulysses/scripts/chat-record.mjs --root . --set-plan "faster-checkout" --chat "checkout-lead"
node .claude/skills/ulysses/scripts/chat-record.mjs --root . --clear-plan --chat "checkout-lead"
```

### task-pr.mjs

The task lifecycle's pull-request step, in three commands. `--create` pushes each branch and opens one PR per repo, and writes a JSON description of the run to `--out`. `--checks` reads every PR's CI state without merging anything. `--merge` merges the PRs in order and closes the linked issue. The last two take that JSON file as `--prs`. A repo with no forge remote is neither pushed nor given a PR; `--merge` fast-forwards its base instead. Each PR goes to the task's base in that repo: `--base {repo}={branch}`, else the base on the chat's record entry, else the repo's default branch. [Chapter 2](02-work-sessions.md#ci-checks-and-merge-approval) has the full sequence, including merge approval.

Each repo's branch is normally checked out in its task worktree, which `--create` derives from the branch name. `--worktree {repo}={path}` names a different checkout, repeatable once per repo — a repo named twice is refused while the arguments are read: `/migrate-sessions` finishes a legacy session whose branch is checked out at `work-sessions/{name}/workspace/` for the workspace repo and at `work-sessions/{name}/workspace/repos/{repo}/` for each project repo. A relative path is taken from the current directory. The path has to be the root of a git worktree of the same repository as the repo's source clone, checked out on `--branch`; anything else is refused before anything is pushed, and a repo whose source clone is missing or is not a repository is named as that rather than as a different one. Every entry in the JSON carries its checkout as `worktree`, which is all `--checks` and `--merge` need: they act on the entries as the file records them. The flag is `--create`'s alone — with either of the other two it is an error.

```bash
node .claude/skills/ulysses/scripts/task-pr.mjs --create --root . --branch "bugfix/fix-auth" --repo "." --repo "my-app" \
  --worktree ".=work-sessions/fix-auth/workspace" \
  --worktree "my-app=work-sessions/fix-auth/workspace/repos/my-app" \
  --body-file ".=workspace-scratchpad/migrate-pr-fix-auth-workspace.md" \
  --body-file "my-app=workspace-scratchpad/migrate-pr-fix-auth-my-app.md" \
  --out "workspace-scratchpad/migrate-prs-fix-auth.json"
node .claude/skills/ulysses/scripts/task-pr.mjs --checks --root . --prs "workspace-scratchpad/chats/fix-login/prs-bugfix-fix-auth.json"
```

### team-roster.mjs

Reads and maintains the team roster in `workspace.json` → `workspace.team`. The roster is keyed by `team-member/` folder name, and each entry may carry a display `name`, a `forge` login (or a list of them), `gitEmails` and `aliases`. All fields are optional, and a workspace without a roster has every identity check off. The script also manages the machine-local `workspace.user` that points into the roster. `/workspace-init` and `/maintenance` call it, as do the session-start hook and the maintenance audit; you run it yourself mainly to add your entry.

```bash
node .claude/skills/ulysses/scripts/team-roster.mjs --suggest                      # default name for this machine
node .claude/skills/ulysses/scripts/team-roster.mjs --whoami                       # who this machine is, and its @handle
node .claude/skills/ulysses/scripts/team-roster.mjs --check                        # roster, folders and this machine
node .claude/skills/ulysses/scripts/team-roster.mjs --add alice --name "Alice" --detect   # record this machine's login and email
node .claude/skills/ulysses/scripts/team-roster.mjs --set-user alice               # point this machine at a member
node .claude/skills/ulysses/scripts/team-roster.mjs --merge-alias alicew [--apply] # merge an alias's folder into its owner's
```

`--add` edits `workspace.json` (a tracked change) and refuses a result that would give one login or email to two people. `--merge-alias` is a dry run until `--apply`. It moves tracked files with `git mv`, so history follows them, and moves symlinks as links without following them. It stops before moving anything if a path exists in both folders, even if only the case differs, or if a tracked file is missing from disk. A merge that fails part-way can be finished by running it again.

### repo-remotes.mjs

Gives the workspace repo one remote per project clone, named `repo-{name}` and carrying the clone's origin. Claude Code Desktop decides whether a pull request belongs to a chat by comparing the PR's `owner/name` with the git remotes of the chat's folders. A chat runs at the workspace root, whose own remote is the workspace repo, so without these a pull request opened in a project repo is not matched to a chat that has only the root among its folders.

The remotes are the fallback, not the main route. Desktop reads a folder's extra remotes only in a chat it treats as attended. It doesn't read them in a chat started from Remote Control on a phone or claude.ai, in a chat started by such a chat, or in a scheduled task. There it reads only each folder's own origin. So the skills that create a task worktree (`/start-work`, `/complete-work`, `/promote`, `/release` and `/workspace-update`) also add it to the chat's folders when Desktop's `request_directory` tool is available. The worktree's own origin is the PR's repository, and its checked-out branch is the PR's head, so Desktop matches the PR and binds it to the chat in any session, without `bind_pr`. In auto mode Desktop grants a folder inside a trusted workspace without asking. A PR that was opened before its worktree was added can still be counted by hand, with "Count as this session's work" on its "Linked by Claude" chip.

```bash
node .claude/skills/ulysses/scripts/repo-remotes.mjs --root .               # bring the remotes in step with repos/
node .claude/skills/ulysses/scripts/repo-remotes.mjs --root . --json        # the same, printing what changed as JSON
node .claude/skills/ulysses/scripts/repo-remotes.mjs --root . --remove-all  # take the remotes away again
```

Such a remote exists to be matched, nothing more. Its push URL is the sentinel `no-push`, which no push can resolve. `git fetch --all` and `git remote update` skip it. It has no fetch refspec, so a fetch by name writes `FETCH_HEAD` alone and no `refs/remotes/repo-*` branch ever appears. It therefore holds no remote-tracking branches: the ones a hand-made remote had already fetched are deleted when it is adopted, and deleted whenever a managed remote is removed, because `git remote remove` leaves behind every ref that does not match a refspec. `origin` and every other remote of the workspace repo are never touched, their tracking branches included.

One run brings the remotes in step with `repos/`: it adds a remote for a clone that has none, updates one whose clone's origin has changed, adopts a `repo-{name}` remote that was made by hand with the same sentinel as its push URL, and removes one when the clone's directory is gone. Only a missing directory removes a remote. A clone that is there but cannot be read at that moment — git timed out, or its `.git` or its origin is missing — keeps the remote it has and is reported as skipped, so a slow moment never takes a remote away only for the next launch to add it back. It is safe to run at any time, and a second run changes nothing. The session-start hook runs it at every launch, and `/workspace-init` runs it after cloning, so there is rarely a reason to run it yourself. Without `--json` it prints one line per change, and nothing when nothing changed.

`workspace.repoRemotes: false` in `workspace.json` turns the feature off by undoing it: from then on the session-start hook removes every `repo-{name}` remote the script made or adopted, and adds none. Every other remote is left as it is. `--remove-all` does the same once, whatever `workspace.json` says.

### tidy.mjs

Finds what finished work left behind in the workspace repo and in each project clone, and removes what you approved. `/maintenance tidy` runs it, and session-start, `/complete-work` and `/release` ask it whether there is enough to mention.

```bash
node .claude/skills/ulysses/scripts/tidy.mjs --root .                    # the list, as JSON; changes nothing
node .claude/skills/ulysses/scripts/tidy.mjs --root . --check            # one line when there is enough to tidy, else nothing
node .claude/skills/ulysses/scripts/tidy.mjs --root . --apply "worktree:my-app:quiet-fox"
```

The list has two parts that can be acted on. `finished` holds what can go without losing anything:

- **A worktree** under `.claude/worktrees/` with nothing uncommitted, whose commit is on the default branch or is exactly what a merged pull request held. It is not locked, no open task claims it, no running chat sits in it, and it has not been used for 14 days. Its branch goes with it.
- **A branch**, in the clone or on the forge, when a merged pull request has that exact commit as its head and no pull request targets the branch. The default branch and a task's recorded base are never listed.
- **A chat record** that holds nothing, of a chat that is not running and left no notes.

`notes` holds the files in closed chats' folders that nobody touched for 14 days. Those are only ever suggestions, since a note is the only copy. A chat that leads a plan is left alone: neither its record nor its notes are listed. Everything else that looks left over is under `uncertain` with its reasons, and `--apply` refuses it. When a chat record cannot be read, no worktree or branch counts as finished, because that record may claim it.

Git calls a worktree clean whatever its gitignored files hold, so the script reads those itself. Each file that the clone does not hold too is named in the item's `copies`, and `--apply` copies it to the chat's folder, under `from-{worktree}/`, and checks the copy before the worktree goes. Dependency folders are skipped, and in build output only `.md` files count.

`--apply` scans again before it removes anything. A branch is deleted only while it still points at the commit that was judged, and a forge branch only after asking the forge where it points now. Pull requests are read through the forge adapter, so GitHub and GitLab repos are treated alike. With `workspace.forge: false`, or when the forge cannot be reached, branches are skipped and the result says why. `workspace.tidy` in `workspace.json` changes the two numbers: `{ "threshold": 10, "days": 14 }`.

### refresh-template-banner.mjs

Refreshes the template-freshness banner that [version-freshness-check](#version-freshness-check) maintains, as the last step of `/workspace-update`. The banner says which version the workspace is on, so once an update has landed it offers the very update just applied, and nothing would rewrite it before the next session start — or at all while `workspace.versionCheck.ambient` is `false`, which switches the hook off. The script runs the hook's check as an explicit operator step, whatever that setting says: the version cache is reused for 24 hours unless the installed version has moved past what it knows, and the registry is asked at most once.

```bash
node .claude/skills/ulysses/scripts/refresh-template-banner.mjs --root .
```

The result is printed as JSON. An `outdated` result has rewritten the banner for a newer template it found; a `current` one has deleted the banner; an `unknown` one — the registry could not be reached and nothing usable was cached — deletes the banner when it names a version the workspace is no longer on, and leaves it when it names the current one, which nothing disproves. A check that cannot run prints `{ "error": "…" }` and still exits 0, because a stale banner must never fail an update. Only a bad argument exits non-zero.

## How Hooks and Scripts Work Together

The layers interact in a clear pattern:

**Hooks detect conditions.** session-start names this chat's record and the workspace root, and counts what finished work and the old lifecycle left behind. repo-write-detection detects writes that belong in a worktree.

**Skills make decisions.** When Claude receives a hook's context injection, it uses skill knowledge to decide what to do. "This workspace still has work sessions under the old session model" leads to suggesting `/migrate-sessions`. "You are about to write to the launcher" leads to doing the work in a task worktree instead.

**Scripts execute mechanics.** `/start-work` calls task-worktree.mjs for each worktree and records the task with chat-record.mjs. `/complete-work` hands the push, PR and merge sequence to task-pr.mjs, as `/migrate-sessions` does when it finishes a leftover session. The skill handles the judgment; the script handles the git operations.

This separation means hooks are simple (detect and report), skills are expressive (decide and guide), and scripts are mechanical (execute and confirm). No layer tries to do another layer's job.

---

## Key Takeaways

- Hooks fire automatically on Claude Code events. You do not invoke them.
- The workspace ships ten hooks. The `ulysses` plugin registers seven as scripts in `hooks/hooks.json`, each in exec form, and runs the rest in its hooks module. `settings.json` registers none.
- To switch a hook off, list its name in `workspace.json` → `workspace.disabledHooks`.
- Hooks influence behavior through `additionalContext` injection — adding information to Claude's context at key moments.
- The subagent-start hook is critical — it carries the locked context to every subagent, inlining the short files and pointing to the long ones.
- Scripts consolidate mechanical git sequences that skills invoke. They live in the plugin's `scripts/` folder, take explicit arguments and return JSON.
- The pattern: hooks detect, skills decide, scripts execute.
