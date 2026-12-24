<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ukt-solutions/create-ulysses-workspace/main/docs/assets/logo-dark.png">
    <img src="https://raw.githubusercontent.com/ukt-solutions/create-ulysses-workspace/main/docs/assets/logo.png" alt="Ulysses Workspace" width="220">
  </picture>
</p>

# @ulysses-ai/create-workspace

[![npm version](https://img.shields.io/npm/v/@ulysses-ai/create-workspace.svg)](https://www.npmjs.com/package/@ulysses-ai/create-workspace)

> Rules, skills, and hooks that steer Claude Code through real work. Tracked tasks from issue to pull request, multi-repo with versioning, shared context that survives chat boundaries.

> **Beta.** Pre-1.0 releases ship under the `@beta` dist-tag — install with `@beta`, as every command below does. Release candidates for 1.0.0 ship under `@rc`, and `@beta` is moved up to each one, so it always installs the newest pre-release. `latest` is not maintained until 1.0.0 and may point to an older beta, so use `@beta` for now. Breaking changes are still allowed before 1.0.0 and ride on minor bumps, so read a release's notes before upgrading — [VERSIONING.md](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/VERSIONING.md) defines what counts as one. Beta testers welcome — please [open an issue](https://github.com/ukt-solutions/create-ulysses-workspace/issues) if anything's confusing.

Requires Node 20.9 or later. Ulysses runs as a Claude Code plugin and needs Claude Code 2.1.331 or later to load.

## Quick start

```bash
# npm
npm create @ulysses-ai/workspace@beta

# yarn
yarn create @ulysses-ai/workspace@beta

# pnpm
pnpm create @ulysses-ai/workspace@beta

# bun
bun create @ulysses-ai/workspace@beta
```

Then:

```bash
cd my-workspace
claude
/workspace-init
/start-work
```

## Migrate an existing project

Already have a project directory? Run `--init` from inside it with no target argument:

```bash
cd my-existing-project
npx @ulysses-ai/create-workspace@beta --init
```

`--init` treats the current directory as the workspace root and adds the workspace around what is already there. An existing `.gitignore` gains the template's entries. An existing `.mcp.json` is kept, and `/workspace-init` offers to add the template's servers to it. An existing `CLAUDE.md` is backed up to `CLAUDE.md.bak` and replaced with the workspace template, so your old content is preserved for `/workspace-init` to extract from.

Then run `claude` and `/workspace-init`. The skill discovers any repos already present, asks which to register in `workspace.json`, prompts for any additional repos to add, and extracts documentation from existing sources. Then `/start-work` to begin.

The interactive scaffolder is for a new workspace and needs an empty directory: one that doesn't exist yet, or holds nothing but a freshly created, empty git repository. Pointed at a directory that already has files, it refuses and leaves them as they are, naming `--init` as the way to go.

## Upgrade an existing workspace

When a new template version ships, upgrade in place:

```bash
cd my-workspace
npx @ulysses-ai/create-workspace@beta --upgrade
```

This stages the new template payload to `.workspace-update/` without changing anything yet. Open Claude Code and run `/workspace-update` — the skill applies each change interactively (asks how to resolve any file you've customized) and verifies the result with a scripted maintenance audit.

A workspace on a template earlier than 0.30 has one more step inside that update. Its skills, agents, hooks and scripts still sit in separate folders under `.claude/`, and the update moves them into the plugin. It asks about the move once, together with the rest of the update's new and changed files; a no leaves the workspace exactly as it was. Afterwards, restart Claude Code so the plugin loads. [Chapter 10](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/10-installation-and-upgrades.md) has the detail.

## Why "Ulysses"?

Ulysses lashed himself to the mast so he could hear the Sirens without being steered into the rocks. A workspace does the same for Claude — freedom to do the work, constraints that keep it on course.

Rules say what's safe. Skills say how to do the recurring things. Hooks notice what would otherwise slip through. The combination is what gets you home.

## What it gives you

Four things, in the order you'll touch them:

1. **A workflow lifecycle that survives chat boundaries.** `/start-work` provisions the work — issue, branch, worktree — and `/complete-work` rebases, opens PRs, merges, and tears down. Work is a **task**: one issue, one branch and one worktree per repo it touches, with the chat staying at the workspace root. That is the only lifecycle. Earlier versions also had **sessions** — a long effort wrapped in a self-contained folder with a tracker file — and a workspace that still has such folders drains them with `/migrate-sessions`.

2. **Parallel work you can run from separate terminals.** Each unit of work gets its own branch and its own git worktrees, so two can't collide on a branch or a working directory. A task's worktrees live under each repo's `.claude/worktrees/{slug}/`.

3. **Multi-repo support with versioning across repos.** A workspace wraps your project repos rather than replacing them. A task can span one repo or many. `/release` cuts a versioned release per repo — bump, tag, forge release with notes generated from merged PRs.

4. **Shared context with a locked layer that stays in the window.** `workspace-context/shared/locked/` is loaded every turn and injected into subagents. Team truths arrive in the model's context window without anyone remembering to paste them.

> Everything Claude needs is in the file system. Everything a team shares is in git.

## What you get

A scaffolded workspace with:

- **15 skills** covering the workflow lifecycle, releases, handoffs, and maintenance
- **8 active rules** + **9 optional `.skip` rules** for behaviors you can opt into
- **10 hooks** for SessionStart, SubagentStart, PreCompact, and the rest of the small set the conventions rely on
- **4 agents** for research, review, implementation and background research
- A **`workspace-context/`** memory system with three visibility levels: `shared/locked/` (team truths), `shared/` (team-visible ephemerals), `team-member/{user}/` (personal)
- Conventions for **multi-repo tasks** with isolated git worktrees, parallelizable from separate terminals

(Counts are static prose, but a `prepublishOnly` audit script verifies them against the template at publish time — they don't drift.)

## How It Is Put Together

The rules, skills, hooks, agents and scripts ship as one Claude Code plugin named `ulysses`. It is a folder inside the workspace: Claude Code loads it from there once the folder is trusted, and lists it as `ulysses@skills-dir`. There is no marketplace, and none is planned.

```
.claude/
├── skills/
│   └── ulysses/                   # the `ulysses` plugin
│       ├── .claude-plugin/
│       │   └── plugin.json        # the manifest
│       ├── skills/                # the 15 skills
│       ├── hooks/                 # the 10 hooks, and hooks.json, which registers them
│       ├── agents/                # the 4 agents
│       ├── scripts/               # helper scripts, forge and tracker adapters
│       ├── lib/                   # helpers shared by hooks and scripts
│       └── recipes/
├── rules/                         # 8 active rules, 9 optional `.skip` rules
└── settings.json                  # registers no hooks
```

Skills resolve by bare name (`/start-work`) and by namespaced name (`/ulysses:start-work`). Agents are addressed by their namespaced names only: `ulysses:aside-researcher`, `ulysses:implementer`, `ulysses:researcher` and `ulysses:reviewer`.

Around the plugin, the workspace keeps `workspace-context/`, `workspace.json` and `CLAUDE.md`.

### Disabling a hook

The plugin registers its hooks itself, and a workspace cannot unregister what a plugin provides. The switch is a list in the workspace's own `workspace.json`, under `workspace.disabledHooks`:

```json
{ "workspace": { "disabledHooks": ["bash-output-advisory"] } }
```

An entry is a hook's name, as the hooks chapter lists it: for a command hook, its script's file name without `.mjs`. Because the switch works by name, one entry covers every event that hook is registered on. The ten names are `bash-output-advisory`, `gitlab-link-previews`, `post-compact`, `pre-compact`, `repo-write-detection`, `session-end`, `session-start`, `subagent-start`, `version-freshness-check` and `workspace-update-check`. Any other entry disables nothing, and `/maintenance` reports it.

## Supported hosts

- **Claude Code CLI** and **Claude Desktop (Code tab)** are supported.
- **ACP hosts** such as Zed do not load the plugin, so Ulysses's commands and hooks are unavailable there.
- **Cloud sessions** are unchecked.

## CLI

| Command | What it does |
| --- | --- |
| `npm create @ulysses-ai/workspace@beta` | Interactive scaffolder (recommended) |
| `npx @ulysses-ai/create-workspace@beta --init [dir]` | Non-interactive fresh install (pass dir directly) |
| `npx @ulysses-ai/create-workspace@beta --upgrade [dir]` | Apply template updates to an existing workspace |
| `npx @ulysses-ai/create-workspace@beta --upgrade [dir] --allow-downgrade` | Stage an update from an older template; without the flag, `--upgrade` refuses a downgrade |
| `npx @ulysses-ai/create-workspace@beta --help` | Print usage and exit |
| `npx @ulysses-ai/create-workspace@beta --version` | Print the CLI version and exit |

Any other option is rejected with usage and a non-zero exit, so a mistyped flag never starts the interactive scaffolder.

> **Why two forms?** `npm create <pkg>` resolves to `npx create-<pkg>`, but it consumes the `--init` flag for itself (npm's own subcommand alias). Use the bare `npm create` form for interactive scaffolding; use `npx` directly when you want to pass `--init <dir>` non-interactively.

## Documentation

Start here:

- **[Solo Developer Guide](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/guides/solo-developer.md)** — recommended starting point
- **[Team Lead Guide](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/guides/team-lead.md)**
- **[New Team Member Guide](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/guides/new-team-member.md)**

The eleven [chapters](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/) cover the model in depth — concepts, the toolkit, the release lifecycle, behavioral patterns:

| Part | Chapter | Topic |
|------|---------|-------|
| Concepts | [01](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/01-what-is-a-workspace.md) | What Is a Workspace |
| | [02](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/02-work-sessions.md) | Tasks |
| | [03](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/03-workspace-context.md) | Workspace Context |
| The Toolkit | [04](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/04-claude-md.md) | CLAUDE.md |
| | [05](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/05-rules.md) | Rules |
| | [06](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/06-skills.md) | Skills |
| | [07](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/07-hooks-and-scripts.md) | Hooks and Scripts |
| | [08](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/08-agents.md) | Agents |
| Lifecycle | [09](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/09-the-release-cycle.md) | The Release Cycle |
| | [10](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/10-installation-and-upgrades.md) | Installation and Upgrades |
| Practice | [11](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/docs/chapters/11-behavioral-patterns.md) | Behavioral Patterns |

What counts as a breaking change, and what the version number does and does not promise, is defined in [VERSIONING.md](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/VERSIONING.md).

> **About these docs.** The guides and chapters were generated with AI assistance and have not had an independent review, so they may contain mistakes. If a page says one thing and Ulysses does another, the behaviour is the reference — please [open an issue](https://github.com/ukt-solutions/create-ulysses-workspace/issues/new) saying which page and what you saw.

## Status

In release candidacy for 1.0.0. The workspace this template is developed in runs on it, and a few workspaces outside it have run real work on the release candidates; more beta testers are welcome. Conventions and CLI flags are not stable yet: breaking changes are still allowed before 1.0.0 and ride on minor bumps, as [VERSIONING.md](https://github.com/ukt-solutions/create-ulysses-workspace/blob/main/VERSIONING.md) defines. v1.0 will mark a stability commitment.

## Feedback

Beta testers, early adopters, and anyone curious — feedback of any shape is genuinely wanted.

- **Bugs, rough edges, "this didn't do what I expected"** → [open an issue](https://github.com/ukt-solutions/create-ulysses-workspace/issues/new)
- **Design questions, "why does it work this way?", ideas for new skills or rules** → [start a discussion](https://github.com/ukt-solutions/create-ulysses-workspace/discussions)

First-hand reports of the scaffold-and-go-for-it experience are the single most useful thing at this stage — especially anything that surprised you, tripped you up, or felt like friction the CLI could have caught.

## License

MIT
