# Installation and Upgrades

A workspace starts with a scaffold command and evolves with template upgrades. The CLI creates the initial structure — the directories, the configuration files, and the Ulysses plugin that carries the skills and hooks. When a new template version ships, the upgrade mechanism stages the changes and a skill applies them interactively. This chapter covers both paths, and the one update that moves a workspace onto the plugin.

---

## Scaffolding a New Workspace

To create a new workspace:

```bash
npx @ulysses-ai/create-workspace@beta --init my-workspace
```

The CLI installs the Ulysses plugin at `.claude/skills/ulysses/` as one unit — its manifest, all fifteen skills, the four agents, the nine hooks and their registration, the script files and the shared library helpers — together with CLAUDE.md (generated from template), workspace.json, the `workspace-context/` directory, and the ignore files. The plugin goes in whole because that is what makes it a plugin, and because `/workspace-init` is one of its skills: nothing can run before it is there. What the workspace decides for itself — the rules, and `.claude/settings.json` — is left to `/workspace-init`, which asks before each file. The `repos/` and `workspace-scratchpad/` directories are lazy-created when they first need to hold something.

`--init` writes files and does nothing else. It does not create a git repository, which is what lets it turn an existing project directory into a workspace. In a fresh directory, run `git init` yourself before `/workspace-init`: that skill does all of its work on a branch, so it needs a repository to branch in.

Until 1.0.0, install with `@beta`: it always names the newest pre-release, a release candidate included. `latest` is not maintained, and a bare `npx @ulysses-ai/create-workspace` may run an older beta.

One detail of the template's layout is invisible in the installed workspace: the package stores `_gitignore`, `_claude/`, and `_mcp.json` under these inert names because Claude Code treats `.claude/` directories and `.mcp.json` files as protected paths that headless workers cannot edit — the live names inside `template/` would block automated maintenance of the template itself. Both `--init` and `--upgrade` write the live names out where the installed skills expect them, and the staged `.workspace-update/` payload always carries `.claude/` and `.mcp.json` under their live names, keeping the layout that older workspaces' already-installed skills read.

If you omit the directory name, the current directory is used — this supports initializing an existing project directory as a workspace:

```bash
cd my-existing-project
npx @ulysses-ai/create-workspace@beta --init
```

If a CLAUDE.md already exists, it is backed up to `CLAUDE.md.bak` and replaced with the workspace version. The old content is preserved for `/workspace-init` to extract useful preferences and conventions from.

After scaffolding, the workspace has this structure:

```
my-workspace/
├── CLAUDE.md                  (generated from template)
├── workspace.json             (with the workspace name and no repos)
├── .gitignore                 (created, or merged into an existing one)
├── .claudeignore
├── workspace-context/
│   └── shared/
│       └── locked/            (the canonical level, where team truths live)
├── .workspace-update/         (staged template payload)
└── .claude/
    ├── .template-baseline.json  (hashes of the installed template files)
    └── skills/
        └── ulysses/             (the Ulysses plugin, installed as one unit)
            ├── .claude-plugin/
            │   └── plugin.json
            ├── skills/          (all fifteen skills)
            ├── agents/
            ├── hooks/           (the nine hooks, and hooks.json)
            ├── scripts/
            ├── lib/
            └── recipes/
```

What is left of the template — the rules, `settings.json` and `.mcp.json` — lives in `.workspace-update/` and is installed interactively by `/workspace-init`. The plugin is never offered file by file: it is already whole, and comparing it against the template, file by file, is what `/workspace-update` does later. `repos/` is created when the first repo is cloned and `workspace-scratchpad/` when the first hook or script needs to write to it. Nothing creates `work-sessions/` any more: only the session lifecycle of earlier versions wrote there.

The interactive scaffolder, `npm create @ulysses-ai/workspace@beta`, installs the whole template up front, the plugin and the rules alike, so `/workspace-init` finds nothing left to install from the payload.

## The Ulysses Plugin

The template's machinery — its skills, hooks, agents and scripts, the helpers they share, and the recipes — is one Claude Code plugin named `ulysses`. A workspace holds it at `.claude/skills/ulysses/`, and it is tracked in git like the rest of `.claude/`, so a teammate who clones the workspace gets it with the clone.

What makes the folder a plugin is a manifest, `.claude-plugin/plugin.json`, whose `name` is `ulysses`. It carries no version. A plugin like this one loads in place, with nothing to install, so a version in the manifest would gate nothing; the version of record is `templateVersion` in `workspace.json`. Claude Code lists the plugin as `ulysses@skills-dir`. There is no marketplace, and none is planned.

From that one folder Claude Code picks up four things:

| In the plugin | What it gives the workspace |
|---|---|
| `skills/` | The fifteen skills. Each resolves by bare name (`/start-work`) and by namespaced name (`/ulysses:start-work`) ([Chapter 6](06-skills.md)). |
| `hooks/` with `hooks.json` | The nine hooks, and the registration that runs them ([Chapter 7](07-hooks-and-scripts.md)). |
| `agents/` | The four agents, addressed by their namespaced names: `ulysses:aside-researcher`, `ulysses:implementer`, `ulysses:researcher` and `ulysses:reviewer` ([Chapter 8](08-agents.md)). |
| `scripts/`, `lib/`, `recipes/` | The helper scripts, with the forge and tracker adapters under `scripts/`; the helpers shared by hooks and scripts; and the recipes. |

Beside the plugin, the workspace keeps its own `.claude/rules/` and `.claude/settings.json`, which registers no hooks, along with `workspace-context/`, `workspace.json` and `CLAUDE.md`. A skill, agent, hook or script the workspace adds for itself sits outside the plugin, and no update moves it.

A plugin loads under three conditions:

- **The workspace folder itself is trusted.** Claude Code loads a plugin only from a folder it trusts in its own right. On the first run in a workspace, trust the folder if Claude Code asks. A parent folder's trust does not count: the plugin stays out, and Claude Code asks for nothing. [Troubleshooting: the plugin does not load](#troubleshooting-the-plugin-does-not-load) says what to do.
- **Claude Code is 2.1.331 or later.** That is the first version that loads the plugin. On anything older the folder is only a folder: none of its commands or hooks exists.
- **The session began after the plugin was installed.** Claude Code picks the plugin up when a session starts. After `--init` installs it, open Claude Code afresh, and after `/workspace-init` finishes, restart so the rules and settings it installed take effect.

If `/start-work` is unknown in a session, those are the things to check, along with an organization's policy on plugins; `claude plugin list` says whether Claude Code sees the plugin. An ACP host such as Zed does not load the plugin, so none of Ulysses's commands or hooks are available there.

### Troubleshooting: the plugin does not load

The first condition is the one that can fail without a sign. Claude Code opens in the workspace and asks for nothing. CLAUDE.md loads and the rules load, and `/start-work` is unknown — `/workspace-init` too. No hook runs and no agent is there to dispatch, and nothing names the cause, because nothing in the plugin runs: a plugin under `.claude/skills/` arrives with the workspace's files rather than from you, and Claude Code uses it only under the workspace folder's own trust record.

The record is missing when the trust went to a folder above the workspace, and nothing ever asked for the workspace itself. If you trusted the folder that holds your workspaces on an earlier occasion, a workspace that is not a git repository of its own — a directory `--init` has just filled, before `git init` — is covered by that trust, and Claude Code skips its dialog. That is why CLAUDE.md and the rules load: a folder under a trusted folder is trusted for everything except what needs the folder's own record. A plugin kept at `.claude/skills/` is on that short list. [Claude Code's permissions documentation](https://code.claude.com/docs/en/permissions#what-runs-before-you-trust-a-folder), under "What runs before you trust a folder", lists a project `@skills-dir` plugin as not used when only a parent folder is trusted, with no dialog offered for it.

To confirm that this is what happened, run `claude plugin list` in the workspace: no `ulysses` plugin is listed, and no error says why. Or start Claude Code with `claude --debug-file <path>` and search the log for `ulysses@skills-dir`: no line names the plugin.

If Claude Code does show the trust dialog for the workspace, accept it. That is all the plugin needs. Trust is keyed on the root of the git repository Claude Code is started in, so a workspace that is a repository of its own — a clone, or a scaffold from `npm create` — normally gets a dialog of its own, even inside a trusted folder. Where no dialog appears, record the trust by hand. Close Claude Code first, and keep a copy of the file you are about to edit: `.claude.json`, in your home folder. In its `projects` object, the workspace's entry gains `"hasTrustDialogAccepted": true`. Change the entry that is already there for the folder, or add it if there is none, and leave the rest of the file as it is:

```json
{
  "projects": {
    "/path/to/my-workspace": {
      "hasTrustDialogAccepted": true
    }
  }
}
```

The key is the workspace folder's absolute path: the root of its git repository, or the folder itself where it is not in one. Open Claude Code in the workspace again and the plugin loads: `claude plugin list` lists `ulysses@skills-dir`.

## First-Time Initialization

After scaffolding, open the workspace in Claude Code and run `/workspace-init`:

```bash
cd my-workspace
claude
/workspace-init
```

Claude Code normally asks you to trust the folder the first time you open it, and accepting is all the plugin needs. If it asks for nothing and `/workspace-init` is unknown, the workspace sits inside a folder you trusted earlier; [Troubleshooting: the plugin does not load](#troubleshooting-the-plugin-does-not-load) has the fix.

The skill creates a `chore/workspace-init` branch and walks you through a comprehensive setup:

1. **Inventory.** Scans for existing files, pre-migration content, and auto-memory.
2. **Clone repos.** Reads workspace.json and offers to clone each configured repo into `repos/`, then registers each clone as a `repo-{name}` remote on the workspace repo, so that a pull request in that project is matched to a chat at the workspace root ([Chapter 7](07-hooks-and-scripts.md#repo-remotesmjs)). With the file open, it notes the work lifecycle: new work is always a task, so there is nothing to choose.
3. **Identify documentation sources.** Asks where project documentation lives (Notion, Confluence, markdown, etc.) — checks for already-extracted content before re-fetching.
4. **Present the plan.** Lays out a numbered plan for the rest of the run, and shows it before executing any of it.
5. **Install template components.** Installs the rules, `.claude/settings.json` and `.mcp.json` from the staged payload, asking before each. The Ulysses plugin is already in place and is never offered file by file. Offers a code map, `CODEBASE.md`, when a repo has 300 or more tracked files, and a `CLAUDE.md` stub for each repo.
6. **Activate optional rules.** Presents `.skip` rules and lets you choose which to activate.
7. **Extract documentation.** Pulls team knowledge from identified sources into rules and workspace context.
8. **Scan Claude chat history.** Searches `~/.claude/projects/` for prior conversation logs, synthesizes decisions and context into workspace context. Uses a manifest to survive auto-compaction during processing.
9. **Preserve local preferences.** Extracts conventions and settings from CLAUDE.md.bak.
10. **Create locked team knowledge.** Combines extracted content into `workspace-context/shared/locked/`.
11. **Set up the issue tracker and MCP servers.** Offers `/setup-tracker`, then gives guidance on configuring MCP servers in `.mcp.json`.
12. **Configure user identity and start the team roster.** Sets your name for your personal context, `workspace-context/team-member/{user}/`, and offers to record you as the roster's first entry.
13. **Clean the root.** Moves everything in the root that is not template structure to `workspace-scratchpad/unmigrated/`.
14. **Clean up the payload.** Deletes `.workspace-update/` and the other pre-migration artifacts.
15. **Verify.** Checks the result for self-contradictions.
16. **Set up the workspace remote.** Creates a new repo, or connects to one that already exists — the case of a workspace initialized locally and then pointed at the team's remote, which rebases the init branch onto it first.
17. **Mark initialized and merge.** Sets `initialized: true`, then offers to squash-merge `chore/workspace-init` into the default branch (pushing it if the workspace repo has an `origin`), so initialization ends with every commit on the default branch. The `repo-{name}` remotes that mirror the project clones do not count towards that: none of them is the workspace's own. The init branch itself is kept for its granular history.

For solo use, many steps are quick or skipped. For teams, the team lead runs the full init, which ends on the default branch. Team members then clone the workspace repo and run `/workspace-init` to connect: because `workspace.json` says the workspace is initialized, the skill runs its **join** flow instead. A join sets up only that one machine — the user identity, any missing repo clones, each registered as a `repo-{name}` remote of the workspace repo, the per-user context folder, and `CLAUDE.local.md`. Everything it writes is gitignored or local git config, so it creates no branch and makes no commits.

## Adding Repos

The repo manifest in workspace.json is the source of truth for which repos belong to the workspace:

```json
{
  "repos": {
    "my-app": {
      "remote": "git@github.com:team/my-app.git",
      "branch": "main"
    },
    "my-api": {
      "remote": "git@github.com:team/my-api.git",
      "branch": "develop"
    }
  }
}
```

Each entry specifies:
- **Key:** the directory name in `repos/` where the repo will be cloned
- **remote:** the git remote URL
- **branch:** the default branch that worktrees branch from and PRs target

The `branch` field tells skills which branch to fetch, rebase against, and create PRs targeting. It is optional: without it, a task follows the clone's origin HEAD, the default branch `git clone` recorded, and falls back to `main` when the clone has none or when the branch it names no longer exists on origin (`git fetch` never updates origin HEAD, so after an upstream renames its default branch, run `git remote set-head origin --auto` in the clone). Set it when the repo integrates on a branch other than its default, such as `develop`; for a short-lived integration branch that only some tasks merge into, give those tasks a [base](02-work-sessions.md#integration-branches) instead. A set value must stay accurate, because a stale one gives every task branch the wrong base without any error. `/maintenance` reports a value that differs from origin HEAD as info, so a deliberate `develop` is noted but never flagged as a problem.

After adding a repo to workspace.json, clone it:

```bash
git clone git@github.com:team/my-api.git repos/my-api
```

Or re-run `/workspace-init`, which will detect uncloned repos and offer to clone them.

Either way the clone is registered as a `repo-{name}` remote on the workspace repo: the session-start hook does it at the next launch, or `node .claude/skills/ulysses/scripts/repo-remotes.mjs --root .` does it at once.

## Template Versioning

workspace.json tracks which template version the workspace was created from:

```json
{
  "workspace": {
    "templateVersion": "0.4.0"
  }
}
```

This field is set during scaffolding and updated during upgrades. It lets the system know what version of the rules, skills, hooks, and scripts the workspace currently has.

What a version number promises is defined in [VERSIONING.md](../../VERSIONING.md). In short: a patch leaves the documented contract as it is, a minor adds something or ships a migration, and a major changes the contract. Until 1.0.0 a breaking change rides on a minor bump instead of a major, so read the release notes rather than relying on the number.

## Upgrading

When a new template version is available, upgrade with the CLI:

```bash
npx @ulysses-ai/create-workspace@beta --upgrade
```

`@beta` matters: until 1.0.0 `latest` is not maintained and may point to an older beta, which is what a bare `npx @ulysses-ai/create-workspace` installs. When the session-start banner or a `/maintenance` audit finding names a version, install that one exactly — `npx @ulysses-ai/create-workspace@<version> --upgrade`.

The upgrade does not apply changes directly. Instead, it stages a payload:

1. The CLI verifies the workspace is initialized and reads its current template version. It refuses when the template it ships is older than that version — see [Refusing downgrades](#refusing-downgrades) — and when the workspace predates v0.15.0-beta.0, the oldest it upgrades directly — see [Upgrading a Workspace Older Than v0.15](#upgrading-a-workspace-older-than-v015).
2. It writes the full new template to `.workspace-update/` with a manifest recording `action`, `fromVersion`, and `templateVersion`.
3. When the workspace has no usable template baseline (it predates v0.21, or the file is corrupt), the CLI reconstructs one for the installed version and stages it **inside the payload** as `.workspace-update/.template-baseline.reconstructed.json` — never in the launcher. It fetches that version's package tarball from the npm registry (registry fetch with a 15s abort timeout, `npm pack` fallback with a 30s timeout), hashes the template files that version shipped — handling both the old live-name layout (`.claude/`, `.mcp.json`) and the current inert one (`_claude/`, `_mcp.json`) — and marks the baseline `"reconstructed": true`. Staging it in the payload matters because a workspace with a remote applies updates inside a task worktree that can only see what travels with the payload, and an untracked launcher baseline would dirty the launcher against the incoming PR. The same fetched tarball also stages the installed version's template files at `.workspace-update/.template-base/` — the merge base `/workspace-update` merges locally edited files against (see [Applying Updates](#applying-updates)). If the tarball cannot be fetched (unknown version, no network) the CLI warns and continues without a baseline or merge base; the upgrade never fails because of this.
4. It installs the payload's `workspace-update` skill, replacing whatever older copy the workspace carries — the skill that processes the payload is always the current one, never a stale installed flow improvising around a format it predates. Where it goes depends on the workspace. One that already has the Ulysses plugin keeps the skill inside it, at `.claude/skills/ulysses/skills/workspace-update/`. One that does not yet — every workspace on a template earlier than 0.30 — gets it at `.claude/skills/workspace-update/`, as a project skill beside where the plugin will go, so the session resolves the name either way. A locally customised `SKILL.md` (matching neither the payload's copy nor the hash of what the installed version shipped) is backed up as `SKILL.md.local-backup` first, and the new tree is staged and swapped in only after the copy succeeded, so a failure leaves the old skill intact.

The `.workspace-update/` directory is a staging area, gitignored since v0.19.0. No other files have been modified yet. The actual application happens interactively through the `/workspace-update` skill.

A Claude Code session that was already open when the CLI ran still holds the skills it loaded when it started, so its `/workspace-update` is the previous release's. The CLI's closing message says so: run `/reload-plugins`, or start a new session, before `/workspace-update`. Until the update is applied, the `workspace-update-check` hook also tells Claude, at session start and before every tool call, to read the payload's own copy of the skill and follow it. If the CLI finds `.workspace-update/` already tracked by git — a leftover from upgrading an older workspace — it warns and tells you to untrack it (`git rm -r --cached .workspace-update`) before continuing.

### Refusing downgrades

`--upgrade` stages the template of the CLI version that runs it. When that template is older than the workspace's, staging it would hand `/workspace-update` a downgrade, so the CLI refuses instead: it names both versions and the command to run instead, exits non-zero, and writes nothing — no payload, so the workspace-update-check hook has nothing to pick up. This is the state a bare `npx @ulysses-ai/create-workspace` leaves you in while `latest` sits behind `beta`: the older CLI, run on a newer workspace.

```bash
npx @ulysses-ai/create-workspace@<version> --upgrade
```

`<version>` is the workspace's own template version or a newer one. Until the workspace is on a stable release, the dist-tag of its channel — `@beta`, or `@rc` for a release candidate — is the shortest way to name the newest one. A workspace whose `templateVersion` is missing or is not a version is never refused: there is nothing to compare. To stage an older template on purpose, pass `--allow-downgrade`:

```bash
npx @ulysses-ai/create-workspace@<version> --upgrade --allow-downgrade
```

A template from before canonical became a rule writes `workspace-context/canonical.md` again and imports it. After downgrading to one, delete `.claude/rules/canonical.md`, or the canonical truths load twice.

## Applying Updates

After the CLI stages an upgrade, the workspace-update-check hook detects the `.workspace-update/` directory — at the start of the next chat, and on every tool call from then on — and tells Claude to run `/workspace-update` before doing anything else. On a workspace on a template earlier than 0.30, that update moves the machinery into the plugin; [Upgrading to 0.30](#upgrading-to-030-the-move-onto-the-plugin) covers what it adds to the steps below.

The `/workspace-update` skill applies the staged changes interactively:

1. **Decides where the update lands.** Whenever the workspace repo has an `origin` — even one you cannot push to — the update is applied in a task worktree (`chore/template-update-{version}`) and lands through a PR or MR, like any other change to the workspace repo. A commit made directly on the launcher's local default branch would diverge from `origin/<default>`: the push is refused on a protected default branch, and task worktrees based on `origin/<default>` could not fast-forward past it. The default branch is therefore never pushed directly. Only a workspace repo with no `origin` applies the update in place, making the single sanctioned launcher commit on its default branch. The `repo-{name}` remotes that mirror the project clones do not count towards this: they are never pushed to, so they say nothing about where an update can land. The task scripts (`task-worktree.mjs`, `task-pr.mjs`) run from the staged payload whenever the workspace's own copies are missing — pre-0.18 workspaces predate them, and the payload always carries them. Before the PR/MR merges, the skill restores the launcher's replaced skill copy, so that the `--no-rebase --ff-only` pull `task-pr.mjs` runs after the merge finds a clean launcher. It merges the PR/MR, pulls `--no-rebase --ff-only` by hand only when task-pr has not already pulled, rebuilds the context catalogs (the pull can delete the gitignored per-user index that `CLAUDE.local.md` imports), and removes the update worktree together with its local branch. Newly added skills appear only after that merge — a new chat or `/reload-plugins` picks them up. The update then ends by refreshing the template-freshness banner at the launcher, which names the version the workspace was on and would otherwise go on offering the update just applied until the next session start.

2. **Classifies the payload.** `classify-update.mjs` compares every verbatim-installed payload file against both the workspace and the template baseline (`.claude/.template-baseline.json`, the hashes of what the template last shipped here — in the worktree flow passed with `--baseline`, defaulting to the workspace's own baseline and falling back to the payload's `.template-baseline.reconstructed.json`; a corrupt baseline file counts as absent) and prints the decision lists. `new` means no installed counterpart, and `updated` that the file still holds the baseline content while the template changed it; the two are batched together. `identical` is already current, and `localOnly` a local edit on a file the template did not change — informational, never asked. `differs` is a local edit on a file the template also changed, and is asked per file. `config` covers `.mcp.json` and `.claude/settings.json` (see below), and `activated` a rule the template ships as optional but this workspace keeps active: its `.skip` is never installed, and the rule — still the template's — is classified by its active file like any other, so it goes on receiving template changes, each entry marked with its kind. A rule with a `.skip` copy still sitting beside it counts as activated too: the entry says so, and the update offers to delete the copy. `deletedLocally` files are in the template and its baseline but missing from the workspace, and get one restore offer. `removed` files are ones the template no longer ships, minus what the workspace owns, and `staleTests` are dev-checkout test files the package never ships. On the update that moves a workspace onto the plugin, two more lists appear: `moved`, the machinery moving into `.claude/skills/ulysses/`, and `hookMigration`, what becomes of the hook registrations in `settings.json` ([see below](#upgrading-to-030-the-move-onto-the-plugin)). Entries in `differs`, `localOnly`, `deletedLocally`, and `removed` carry their registered reason from `.claude/template-modifications.json` (see below) when the path is in its `modifications` map. Comparisons normalize line endings, so a Windows autocrlf checkout doesn't read as locally modified. `removed` entries can carry markers: `referencedBy` names a hook that a workspace-only `settings.json` entry still registers; `userOwned` flags a file with no baseline record — the template never shipped it, so it is the workspace's own; and `movedTo` names the plugin copy that superseded an old one left behind by an interrupted move, with `edited` saying whether its bytes exist anywhere else. `implicitDefaults` reports `workspace.json` keys whose absence carried a default in the version being upgraded from: between v0.15 and v0.19 an absent `canonicalBudgetBytes` meant a 40 KB budget (earlier versions had no budget at all; since v0.19 absent means off). `staleModifications` lists registry entries whose installed file already matches the payload — the update offers to drop them — `legacyKeys` lists registry data still sitting in `workspace.json`, which the update offers to migrate, and `ignoredKeys` lists registry keys that escape `.claude/` — the registry covers `.claude/` paths only, so those keys cover nothing. A registry that doesn't parse fails the classification closed: `modificationsError` names the error, every `removed` entry is marked unverifiable, and the update stops and asks you to fix the JSON before any per-file decision.

3. **Applies with confirmation.** New and template-updated files are batched behind a single confirmation. On the update that moves machinery into the plugin the batch has no question of its own: the plugin's manifest and hook registration are among the new files, and the plugin is no use without the move, so the batch and the move are asked about together, once. Locally modified files are merged three-way against the staged base when one exists — clean merges batch behind one confirmation, conflicts are resolved one file at a time with the operator's approval (see below) — and asked about one by one, with a diff on request, otherwise; a registered file's reason is shown at each of those decisions, and keeping your version of a file offers to record one. The hook registrations the template shipped are settled before any file is merged, so that by the time `settings.json` is, only the workspace's own hooks are left in it, and they stay. The two JSON configs — `.mcp.json` and `.claude/settings.json` — are never copied wholesale (that would wipe a workspace's own MCP servers): each is reported with a key-level diff and merged key by key — template keys are added, workspace-only keys are kept, conflicting keys are asked about individually, and array-valued keys (hooks event lists, `permissions.allow`/`deny`) diff by element and merge as a union, so only true scalar conflicts ask. A config the workspace doesn't have yet is offered once, never installed silently. The canonical truths move from `workspace-context/canonical.md` to the rule `.claude/rules/canonical.md` before `CLAUDE.md` is merged, and the old import goes only once the old file has, so an update stopped halfway still loads them exactly once. A rule of your own already named `canonical.md` is never overwritten: the update asks to rename it. `.gitignore` and `CLAUDE.md` are merged too, never overwritten. New `workspace.json` keys are shown with their template defaults before being added — existing keys and deliberately activated rules are never removed or renamed, except the legacy `localFiles`/`templateModifications` keys, which migrate into `.claude/template-modifications.json` with your yes. An activated rule is never left behind either: it stays under its `.md` name and takes the template's later changes to it there — batched with the template-updated files while you haven't edited it, merged three-way ([see below](#how-locally-edited-files-are-merged)) when you have and the template changed it too. A few cases get their own ask: a removed hook still registered in `settings.json` is removed as a pair (file plus settings entry, never one without the other); a removed file the template never shipped is offered a `localFiles` entry in `.claude/template-modifications.json` instead of deletion; a CLAUDE.md merge reporting an `@`-include whose file doesn't exist asks whether to create the file or leave the include out; the code map is offered for regeneration when stale, or for generation when a repo has 300 or more tracked files and no map exists, unless the workspace declined one ([Chapter 4](04-claude-md.md#the-code-map)); a merge dropping something the template has retired because it is no longer true — an `@`-include it no longer ships (today `@workspace.json`, whose config summary the SessionStart hook now injects, `@workspace-context/canonical.md` once the canonical truths have moved to a rule, and `@CODEBASE.md` where the map it names doesn't exist), or a line of prose: the Quick Reference line that placed all work in session worktrees; its line on where Ulysses commands come from, as first worded, which named plain folder trust as the thing to check although a trusted parent folder does not load the plugin; and the session lifecycle's own lines — its two skill entries, the bullet describing a session's folder, and the compaction line that named its tracker — names each drop in its output so it is visible in the diff you approve. A template line the payload no longer ships but that still holds is kept as the workspace's; and an upgrade from v0.15–v0.19 writes `canonicalBudgetBytes: 40960` explicitly, keeping the workspace's previous trimming instead of silently turning it off. A removal you confirm takes the folders it left empty with it: the classifier's `--prune-empty` mode removes each folder under `.claude/` that the deletion emptied, walking up to `.claude/` and never removing it.

4. **Updates templateVersion and runs migrators.** Sets `workspace.json`'s `templateVersion` to the new version, then runs the two idempotent migrators that execute on every update (always with `--root .` — migrators resolve the workspace from `--root` or the cwd, never from their own location inside the payload). One-shot migrators run only when the workspace's previous version predates the layout step they migrate.

5. **Verifies.** The context catalogs are rebuilt (`build-workspace-context.mjs --write`) and `--check` must pass clean, then the scripted maintenance audit runs once with the list of files this update touched — findings on those files are labeled `(from this update)` so new drift is distinguishable from pre-existing state.

6. **Points at what is left to drain.** When the sessions directory still holds sessions under the old session lifecycle — counted by the post-update audit from the directory alone — the report ends with a line pointing at `/migrate-sessions`. New work starts as a task whatever `workspace.json` says, and the sessions already on disk stay exactly where they are until `/migrate-sessions` finishes or archives them.

The two-stage approach (CLI stages, skill applies) means upgrades are never automatic or silent. You see every change before it takes effect.

The baseline is what keeps repeat upgrades quiet: written at scaffold time and rewritten at the end of every update, it records the hash of every verbatim-installed file the template last shipped. Entries hold the payload's hash — even for a file you kept in your own version, which then reads as a purely local edit (listed for information) until the template changes it again — an active rule with a `.skip` copy still beside it excepted, as below — while an update you declined keeps the older entry so the change is offered again next time, and a file nobody touched is never mistaken for a local edit. Workspaces upgraded from versions before v0.21 have no baseline of their own; `--upgrade` reconstructs one from the installed version's published tarball and stages it in the payload (see above), the worktree-flow classification picks it up through `--baseline`, and the first update writes the real baseline inside the worktree — committed through the PR, so every clone gets it. Only when reconstruction fails does the first update fall back to asking about each changed file, writing the baseline for the next.

### How locally edited files are merged

A file you edited that the template also changed (`differs`) is not a choice between your version and the template's. The update merges it three-way, using the template files of the version being upgraded from — staged at `.workspace-update/.template-base/` by `--upgrade`, best effort — as the common ancestor. The helper (`template-merge.mjs`) runs `git merge-file` per file with your copy as "local", the staged base as the ancestor, and the payload's copy as "template"; a base is trusted only when its content hash matches the baseline's entry for that path, so a base that does not match what the baseline records is rejected (`noBase`) rather than merged against — which is also what happens to a file whose update you previously declined, since its baseline entry keeps the older version's hash. Merged text lands in `.workspace-update/.merged/`, mirroring each path — never directly in your file, and in your file's own line-ending and byte content (a CRLF working copy is handled line-ending-aware, non-UTF-8 bytes pass through untouched). Clean merges are shown as diffs and applied behind one batched confirmation; files with conflicts go one at a time: the skill shows the conflict hunks, proposes a resolution, and writes only after your approval for that file. When no base exists for a file — or the tarball could not be fetched at all, offline or unpublished — the file falls back to the two-way ask (show diff, apply, or keep). An optional rule you activated and edited, whose `.skip` the template changed too, merges the same way as long as no `.skip` copy sits beside the active file: your active `.md` is "local", and the `.skip` of the version being upgraded from and the payload's are the ancestor and the template. The result lands at the rule's active path, and the `.skip` is never installed. That merge stands on the baseline's entry for the rule's `.skip`, and only a baseline that tracks activated rules — one carrying `activatedRules: "tracked"` — can vouch for it. Baselines written before that mark recorded those entries without looking at the active file, and a baseline reconstructed for a workspace that had none cannot know how old its activated rules are, so neither is trusted about an activated rule. The first update after it therefore asks about each activated rule that differs from the template — a two-way choice between your version and the template's, with no merge — and writes a baseline that can be trusted from then on, for every rule with no `.skip` copy beside it. A rule with one is held to a stricter rule for as long as the copy stays, because earlier updates kept its entry against the copy: the entry counts only while the active file is exactly what it records, so an edited rule is asked about two-way on every update, even one that leaves the template unchanged, and nothing merges it.

### Recording deliberate divergences

`.claude/template-modifications.json` is the workspace's own registry of how it deliberately diverges from the template. It is a tracked file the template never ships and never overwrites — upgrades carry no copy of it, and it is never offered as a template removal — so it is entirely the workspace's to edit:

```json
{
  "localFiles": ["skills/my-skill/**"],
  "modifications": {
    "rules/git-conventions.md": "our trunk-based flow has no long-lived branches"
  }
}
```

Paths are relative to `.claude/` (a leading `.claude/` is tolerated and stripped when read, as are backslashes and a leading `./`). The registry covers `.claude/` paths only — root files like `CLAUDE.md`, `.mcp.json`, and `.claudeignore` are handled by their own merge paths — and a key that escapes `.claude/` (`../CLAUDE.md`, an absolute path) reports in the update output's `ignoredKeys` and in the maintenance audit, rather than sitting silently inert. The two fields answer different questions:

- **`localFiles`** — files the workspace owns outright, as exact paths or globs (`**` spans directories). Updates never offer them: no update ask, no removal ask. This replaces the old `workspace.json` → `workspace.localFiles` array, with unchanged semantics.
- **`modifications`** — deliberate edits to files the template still owns, each mapped to the reason it is kept. These files keep updating normally (three-way merge when both sides changed); the reason is simply shown whenever the file comes up for a decision, so "why does this file differ?" survives the person who made the edit.

The registry earns its keep through what the update flow does with it. Classification attaches each registered reason to the file's `differs`/`localOnly`/`deletedLocally`/`removed` entry and the merge helper carries it on its output, so every per-file decision shows why the divergence exists. When you keep your version of a file, the skill offers to record a reason. Registrations whose file has gone back to the template's content — you took the template's version at some point — are reported as stale and offered for removal, by the update (against the staged payload) and by `/maintenance audit` (against the baseline). And workspaces that predate the file keep their data in `workspace.json` (`workspace.localFiles`, or the improvised `workspace.templateModifications` map): both are still read for one release, flagged as `legacyKeys`, and migrated into the file — with your yes — by the next `/workspace-update`. A registry that doesn't parse fails closed: the update reports `modificationsError`, marks every template removal unverifiable, and stops to ask you to fix the JSON before any per-file decision.

## Upgrading to 0.30: The Move Onto the Plugin

Before 0.30 the template's machinery sat in folders of its own at the top of `.claude/`: the skills directly under `.claude/skills/`, and the agents, hooks, scripts, `lib` and recipes each in a folder beside them. From 0.30 all of it is the Ulysses plugin at `.claude/skills/ulysses/`. The update from 0.29 to 0.30 takes a workspace there, and it runs once per workspace. Everything in [Applying Updates](#applying-updates) still applies to that update; this section covers what it adds.

The move is not a reinstall. Each file is classified against the copy the workspace already holds, exactly as it would be if it were staying in place. An unedited file moves silently, a locally edited one keeps its edits, and only a file edited on both sides is asked about. Skills and scripts of the workspace's own never move: the baseline has no record of the template shipping them, so they stay where they are.

### One question for the whole move

The classifier reports the files to be moved as a `moved` list. `/workspace-update` shows the counts and asks once, for the move and for the update's new and changed files together:

> Apply these {N} new and {U} template-updated files, and move {M} unedited and {L} locally edited machinery files into the plugin at `.claude/skills/ulysses/`? [Y/n]

A **yes** installs the batch first, so the plugin's files are in place before anything moves, and then carries out the move. Each unedited file is written from the payload and each locally edited one in the workspace's own bytes; the old copy is deleted, and the folders the old copies leave empty are removed. A file edited on both sides takes the three-way merge described under [How locally edited files are merged](#how-locally-edited-files-are-merged), with the workspace's copy at the old path as its side, and lands at its plugin path. Keys in `.claude/template-modifications.json` that name a moved file are rewritten to its new path. A `localFiles` glob is the workspace's to write, so it is never rewritten; one that matched a moved path is reported, because from now on it excludes nothing.

A **no** stops the update. Nothing is installed and nothing is moved; the workspace is exactly as it was, and the payload stays in place for `/workspace-update` to apply whenever the operator is ready.

Two things are handled around the move, and each has its own section below: a skill edited on both sides gets one question first, and the hook registrations in `settings.json` are settled before the move runs, while the old hook scripts are still in place.

### Why a skill shadow exists

A skill that was edited locally, on a template that changed it too, would normally be merged three-way like any other file. Here the operator can decline that merge and answer "keep" instead of "merge". The skill then stays where it is, at `.claude/skills/{name}/`, as a project skill in the workspace's own `skills/` folder. That copy is called a **shadow**.

The shadow exists so that the operator's edits keep working without being lost or overwritten. A merge folds the template's wording into a file whose local edits were made for reasons the merge cannot know. Keeping the file as it is leaves that call with the person who made the edits. From then on the skill is the workspace's own, and it no longer follows the template.

Three things follow from the choice:

- **The plugin copy is installed anyway.** Every file of the skill arrives from the payload at its plugin path, and nothing is deleted from the old folder. The shadow owns the bare command, `/{name}`; the namespaced command, `/ulysses:{name}`, reaches the plugin's copy.
- **The shadow's paths are rewritten.** Its text still names the old locations, so the update rewrites the markdown in that folder. A `.claude/scripts/`, `.claude/hooks/`, `.claude/lib/`, `.claude/agents/` or `.claude/recipes/` path becomes the matching path under the plugin when the plugin holds that file. A reference to a script or agent of the workspace's own, which did not move, stays as it is.
- **The folder is claimed in the registry.** `.claude/template-modifications.json` → `localFiles` gains `skills/{name}/**`, so no later update offers the shadow as a removal.

### Hook registrations

`settings.json` used to register the hooks itself. The plugin registers them now, from its own `hooks/hooks.json`, so an old registration left in place would fire its hook twice, or fail on a script the move has deleted. The update settles each registration by what the workspace did with it:

- **Left as the template shipped it.** Retired without a question. The plugin's registration takes over.
- **Changed locally** — another timeout, other arguments, or a matcher on the group. One question each, with both sides shown: take the plugin's registration, or disable the plugin's and keep the workspace's own. Keeping points the registration's script path at the plugin's copy and leaves everything else as it was: the command around the path, its arguments, the timeout, the status message and the matcher. It also adds the hook to `workspace.disabledHooks`. Keeping both is never offered, because the hook would fire twice. Every changed registration needs an answer before any of them is applied.
- **Switched off** — a shipped hook with no registration left anywhere. The workspace turned it off on purpose, and the plugin would run it again, so its name is added to `workspace.disabledHooks`. There is nothing to ask.
- **None of Ulysses's hooks registered**, while their old scripts are still in place. One question: keep them all off, which puts every hook the plugin registers into `workspace.disabledHooks`, or let the plugin run them.

A registration that names a hook the template never shipped is the workspace's own. It is left exactly where it is.

### The Claude Code version

The plugin loads only from Claude Code 2.1.331 on. Before applying the move, the update asks which version hosts the session — the version on the newest transcript of this project, which is the binary running the session — and warns once if it is older, or if no version can be found. It never stops on the answer: the version can be missing, and nothing in the move depends on the host. On anything older the update is safe to apply, but the plugin will not load there, and with it neither Ulysses's commands nor its hooks.

### Restart

After the move, restart Claude Code, or run `/reload-plugins`, so that the plugin loads and its hooks replace the old registrations. The session that applied the update still holds the registrations it started with, and the scripts they name have moved. On the first run after the move, trust the folder if Claude Code asks. If it does not ask and `/start-work` is unknown once the session is up, a parent folder's trust is the reason; [Troubleshooting: the plugin does not load](#troubleshooting-the-plugin-does-not-load) has the fix.

### Files of the workspace's own that point at the old locations

A script or hook of the workspace's own may import a template module by a relative path, and that module has just moved. The same goes for text that is no import — in the rules, in the workspace's own skills, and in the permission lists of `settings.json`. The update lists every such import and reference, naming where what it names is now: a script's `../lib/freshness.mjs` becomes `../skills/ulysses/lib/freshness.mjs`, and a hook's `./_utils.mjs` becomes `../skills/ulysses/hooks/_utils.mjs`. It reports and never edits, because those files are the workspace's own.

### Engine options

The skill carries the move out through the classifier's two apply modes. They are internal to `/workspace-update`, and an operator answers the skill's questions rather than running them; they are named here so the commands in its output are recognisable:

- `classify-update.mjs --apply-moves`, with `--shadow 'skill,…'` for the skills kept at their old path.
- `classify-update.mjs --apply-hook-migration`, with `--plugin-hooks 'Event/hook,…'` for the registrations the plugin takes over, `--keep-hooks 'hook,…'` for the ones the workspace keeps, and `--all-hooks-off` for a workspace that registers none of them.

The hook migration runs first, while the old hook scripts are still in place, and the move follows. Each classifies the workspace again as it starts and writes only under the root it is given, so rerunning `/workspace-update` after an interruption asks only what is still open and repeats nothing that is done. The hook migration records that it has run by writing `workspace.disabledHooks`, an empty list when there is nothing to disable; that list is what keeps the rerun from asking the all-off question again.

One window stays open. An update interrupted after the hook step and before the move can leave a kept registration pointing at the plugin's copy of a script the move has not written yet. That hook fails to start until `/workspace-update` is rerun and completes the move.

## Upgrading a Workspace Older Than v0.15

A direct upgrade migrates from v0.15.0-beta.0 on. The one-shot migrations for older layouts, v0.10's in-worktree sessions and v0.15's rename of `shared-context/` to `workspace-context/`, left the package after v0.31.0-beta.0, the last release that carries them. On an older workspace `--upgrade` refuses before writing anything, and names the route, which takes two hops:

```bash
npx @ulysses-ai/create-workspace@0.31.0-beta.0 --upgrade
```

Run `/workspace-update`, merge its PR, then upgrade again with the current version.

A workspace from before v0.8.0 needs a manual procedure first. It is documented, with the v0.10 migration, in [this chapter as of v0.31.0-beta.0](https://github.com/ukt-solutions/create-ulysses-workspace/blob/v0.31.0-beta.0/docs/chapters/10-installation-and-upgrades.md#upgrading-to-v080-one-time-manual-procedure).

## Staying Current

The workspace-update-check hook runs at the start of every session and on every tool call. If a `.workspace-update/` directory exists, it injects a reminder into Claude's context. This means you will not forget about a pending update — Claude will mention it until you apply or dismiss it.

For teams, one person typically runs the upgrade and commits the result. The updated files — the rules and the whole Ulysses plugin — are tracked in git, so the rest of the team gets them on their next pull. After a pull that brings the plugin, each teammate restarts Claude Code so it loads.

Custom rules, custom skills, and custom agents are not affected by upgrades. The template only manages its own files. Your additions are yours — and `.claude/template-modifications.json` records which files are yours outright (`localFiles`) and which template files you deliberately keep modified, with the reason why (see [Recording deliberate divergences](#recording-deliberate-divergences)).

---

## Key Takeaways

- `npx @ulysses-ai/create-workspace@beta --init` scaffolds a workspace with the Ulysses plugin installed as one unit. The rules and settings are staged for interactive installation.
- The plugin sits at `.claude/skills/ulysses/`. It loads from a folder trusted in its own right — a trusted parent folder is not enough — on Claude Code 2.1.331 or later, once a session has started after it was installed.
- `/workspace-init` handles first-time configuration — cloning repos, installing the rules and settings, extracting team knowledge, activating rules, formalizing worktrees, setting user identity.
- Template versioning tracks which version of the template the workspace has.
- `--upgrade` stages changes, and refuses to stage an older template unless `--allow-downgrade` is passed; `/workspace-update` applies the staged changes interactively and verifies with a scripted post-update audit.
- The update from 0.29 to 0.30 moves the machinery into the plugin behind one question. Locally edited files keep their edits, a skill the operator declines to merge stays as a shadow at its old path, old hook registrations are retired, and Claude Code needs a restart afterwards.
- Custom files are not affected by upgrades — the template manages only its own files.
