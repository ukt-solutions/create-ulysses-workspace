# CLAUDE.md

CLAUDE.md is the entry point of a workspace. It is the first file Claude reads on every conversation turn, and it determines what Claude knows about the project, what rules it follows, and what skills are available. If the workspace is a workbench, CLAUDE.md is the label on the front that says what this bench is for and where everything is.

This chapter explains how CLAUDE.md is structured, how it pulls in other configuration, and how to customize it.

---

## What Claude Sees

When Claude Code starts a conversation in a workspace directory, it reads CLAUDE.md from the current working directory. The content of this file lands in the system prompt area — the highest-priority position in Claude's context window. This means CLAUDE.md content is read first, remembered longest during compaction, and has the strongest influence on Claude's behavior.

The active rules in `.claude/rules/` are loaded alongside CLAUDE.md. Among them is `canonical.md`, generated from the canonical truths. So is the file CLAUDE.md imports with `@`: the index of team-visible context. `CLAUDE.local.md`, when present, adds your personal index. Together, these form the "always-loaded" context that Claude has on every turn — before any conversation happens, before any skill is invoked.

A rule is part of that cost only if it has no `paths:` frontmatter. A rule that declares `paths:` loads when a file matching one of its globs is read, and costs nothing until then. Skills work the same way at a finer grain: a skill's one-line description is always in context, so Claude knows the skill exists, but its body is read only when it is invoked. When you invoke `/start-work`, Claude reads the skill file at that moment, from the `ulysses` plugin that holds all sixteen. When the skill completes, its instructions are no longer actively loaded. This keeps the always-loaded footprint small.

## Structure

The default CLAUDE.md follows a consistent structure. This is the template as it ships:

```markdown
## Workspace: my-workspace

This is a claude-workspace. All conventions are defined in .claude/rules/.

## Quick Reference
- This root is the launcher — all work happens in task worktrees at `repos/{repo}/.claude/worktrees/{slug}/` (`.claude/worktrees/{slug}/` for the workspace repo)
- `/start-work` to start a task
- Ulysses commands come from the plugin at `.claude/skills/ulysses/`. If `/start-work` is unknown, see `claude plugin list`: this folder's own trust (a parent's is not enough), Claude Code ≥ 2.1.331, org policy. Not on ACP hosts (Zed).
- From root: only `local-only-*` and `workspace-scratchpad/` are writable
- Team knowledge lives in `workspace-context/`
- Run `/rename` to label this chat before `/clear` — keeps the chat findable in your CLI history after the context is wiped

## Workspace Config
Config lives in `workspace.json` — read it when a skill needs a value.
@local-only-template-freshness.md

## Team Knowledge
@workspace-context/index.md

## Skills
- `/workspace-init` — first-time workspace setup (clone repos, install template, activate rules)
- `/start-work [issue|handoff|blank]` — start a task, or resume one this chat already has
- `/lead [topic]` — lead work across tasks or chats from a written plan
- `/handoff [name]` — save workstream state
- `/braindump [name]` — capture discussion/reasoning
- `/aside [--quick] <thought>` — capture a drive-by idea without interrupting current work
- `/complete-work` — finalize the work — rebase, PR, merge, close the issue
- `/promote` — move personal memory to shared context
- `/release [version]` — cut a versioned release: bump, tag, forge release with generated notes
- `/workspace-update` — apply template updates, verified by a post-update audit
- `/setup-tracker` — wire this workspace to an issue tracker (GitHub Issues shipped; others pluggable)
- `/maintenance [audit|cleanup|tidy]` — scripted health audit and cleanup
- `/context-placement` — decide where durable content belongs and what each destination costs before writing it
- `/goal-driven-work` — run multi-phase autonomous work under `/goal`
- `/migrate-sessions` — drain the work sessions left over from the old session lifecycle
- `/build-docs-site` — build a comprehensive Docusaurus documentation site for a project

## Compact Instructions

When auto-compacting context, preserve in the summary:
- Decisions made in this session and their rationale
- Constraints and conventions established or confirmed
- Active task list state and the next concrete step
- File paths touched and the nature of the change
- Errors hit and what was tried

Drop from the summary:
- Verbose tool output already reflected in committed code
- Exploratory reads that did not lead to a change
- Conversational asides

Files in `workspace-context/` or the chat drawer (`workspace-scratchpad/chats/{chat}/`), and any `design-*.md`/`plan-*.md` in them, survive compaction — they're on disk; re-read them on demand.
```

Each section has a purpose:

**Quick Reference** gives Claude (and you) the essential rules at a glance: the constraints that apply on every turn — where work happens, what is writable from the root, where team knowledge lives. It also says where the commands come from. The skills are the `ulysses` plugin's, at `.claude/skills/ulysses/`, and a session that does not know `/start-work` is one where the plugin has not loaded. The line names what to check: trust in the folder itself, because a trusted parent folder is not enough, the Claude Code version, and an organization's policy. `claude plugin list` shows what Claude Code sees ([Chapter 10](10-installation-and-upgrades.md#the-ulysses-plugin)). The last bullet is one habit worth keeping: `/rename` a chat before `/clear`, so it stays findable in your CLI history once its context is gone.

**Workspace Config** once imported `workspace.json` here; the import is gone. Most of that file exists for scripts (repo remotes, budgets, directory locations), and paying for all of it on every turn buys nothing. Instead, the SessionStart hook injects a one-line summary at the start of every chat — tracker, forge, and the repo names — and skills read `workspace.json` itself when they need the details (the section keeps a plain pointer line, because ACP clients don't surface hook output). The summary leaves out `sessionModel` on purpose: nothing routes on it, and an older workspace's file still says `"session"`, which echoed back would read as the lifecycle in use. Beside the pointer, the section imports the machine-local template-freshness banner, `@local-only-template-freshness.md`, which the version-freshness-check hook keeps up to date.

**Team Knowledge** imports one file. `@workspace-context/index.md` lists every file under `workspace-context/shared/`, one line each — the canonical files first, then the team-visible working documents — so Claude knows what exists. The working documents are never loaded as content; they are read on demand. The canonical truths themselves need no import: every file in `workspace-context/shared/locked/` is generated, verbatim, into the rule `.claude/rules/canonical.md`, read on every turn. Both files are generated from what is on disk — [Chapter 3](03-workspace-context.md) explains how. A workspace with a large repo may have a second line here, `@CODEBASE.md`, the code map described below.

**Skills** lists the available workflow commands — all sixteen the template ships, each with a one-line summary. They are the `ulysses` plugin's skills, listed by their bare names; each also answers to its namespaced name, as in `/ulysses:start-work` ([Chapter 6](06-skills.md)). This serves as both documentation for you and a reference for Claude to know what skills exist.

**Compact Instructions** tells Claude what to carry through an auto-compaction and what to drop. It ends by naming what survives compaction because it is on disk: files in `workspace-context/` or the task's chat drawer, and any `design-*.md` or `plan-*.md` in them.

## The @-Reference Pattern

The `@` prefix tells Claude Code to include the contents of a file or a directory. The template imports single files: `@workspace-context/index.md` pulls one generated file into every turn. An import is skipped, without a message in a headless session, when its target lies outside the folder the session started in and nobody has approved external imports there. That is why the canonical truths load as a rule.

This is how CLAUDE.md connects team knowledge into the context without duplicating content. Workspace config used to be pulled in the same way, via `@workspace.json` — but almost all of that file exists for scripts, so the import was replaced by a SessionStart hook line that summarizes it (tracker, forge, repos) and by skills reading the file on demand.

You can add your own @-references. If your project has a critical architecture document that Claude should always see, add `@docs/architecture.md` to CLAUDE.md. If you have a local-only file with temporary context that you want front-of-mind, import it by name, as the template does with `@local-only-template-freshness.md`. It has to be by name: the generated catalogs skip gitignored files, so a `local-only-` note is never loaded just because of where it sits.

## The Code Map

`CODEBASE.md` is a map of the workspace's large repos, read on every turn so that a session finds its way around without exploring the tree from scratch. It costs every session its bytes, so it exists only where it pays for that: a repo with 300 or more tracked files.

The template doesn't ship it, and `CLAUDE.md.tmpl` has no `@CODEBASE.md` line. `.claude/skills/ulysses/scripts/codebase-map.mjs` writes the two together:
- `--check` reports each repo's tracked-file count and whether it qualifies. It says whether a map exists, whether this script generated it, whether it's included, gone stale or declined, and which qualifying repos it leaves out. It also gives the size a map would add.
- `--write` generates the map from `git ls-files` and adds `@CODEBASE.md` under `## Team Knowledge`. Each repo gets a section with its file count, its folders sorted by size (one level deeper for any folder holding a quarter of the files), its root files, and the entry points its manifests name. Long lists are capped. A covered repo that isn't cloned on the machine keeps the section it had.
- `--remove` deletes the map and the include together.

The map is generated, the same tree always gives the same file, and a hand edit is overwritten when it is regenerated. Notes that should last belong in `repos/{repo}/CLAUDE.md` or `workspace-context/`.

`/workspace-init` offers a map when a repo qualifies, stating the bytes it adds. `/workspace-update` handles four cases:
- A stale map, or one that misses a repo that has since grown past the threshold, is offered for regeneration.
- Where a repo qualifies and no map exists, one is offered.
- A `CODEBASE.md` the script didn't generate, such as the empty stub earlier templates shipped, is offered for replacement or removal, or can be kept.
- A workspace whose `CODEBASE.md` is gone loses the include, instead of keeping a line that points at nothing.

A "no", like a "keep", is recorded as `workspace.codebaseMap: false`, so later updates stop asking. Generating a map later clears it.

## Context Window Cost

The always-loaded context has a token cost. Every file pulled into CLAUDE.md is read on every turn, consuming context window space that could otherwise hold conversation history or tool results.

Measure it rather than estimating it. `node .claude/skills/ulysses/scripts/context-footprint.mjs --root .` lists every contributor — CLAUDE.md, each import, each unconditional rule — and checks the total against the budget. On a fresh workspace built from the current template the total is about 24KB, which the script estimates at roughly 5,900 tokens: just under 3% of a 200k window, before any canonical file exists. Seven of the eight active rules are in that total. The eighth declares `paths:` in its frontmatter and is counted only when a matching file is read.

Canonical context is one line item in that total, and the one a team controls. That is why `/workspace-init` targets under 10KB for it. At the script's estimate of four bytes to a token, 10KB is another 2,500 tokens on every turn, on top of what the template itself costs.

`workspace.json` carries two budgets for the always-loaded set. Neither is enforced: both are measured and reported.

`workspace.alwaysLoadedBudgetBytes` covers everything read at launch — CLAUDE.md, its imports and the active rules — and the template ships 64KB. `context-footprint.mjs` compares the total against it, and `/maintenance` surfaces an over-budget total as a warning. Nothing stops a session from starting over budget.

`workspace.canonicalBudgetBytes` covers `canonical.md` alone. It is off unless you set it: absent or `null` means every locked file ships in full, and the template ships none. Setting a byte count opts in: when the canonical body exceeds it, the builder trims and then stubs `priority: reference` locked files (guided by their `<!-- canonical:trim -->` markers) to fit, and `/maintenance` reports the budget while it is set and offers triage when it is exceeded.

The practical implication: do not put large documents in canonical context. A 5,000-word design document does not belong in `workspace-context/shared/locked/` — it belongs in `shared/` or in your personal context, where it is read on demand. Locked is for concise, current team truths that Claude needs on every turn.

## Loading Order

When Claude processes a turn, configuration loads in a specific order. Understanding this order helps you know where to put things and what takes priority:

1. **CLAUDE.md** — the entry point. Quick reference, @-references, skill listing.
2. **SessionStart hook context** — the workspace summary line (tracker, forge, repos), the chat record and workspace root, the shared-context catalog, and a line naming any work sessions still to drain, injected when the chat begins.
3. **Rules** — the active `.md` files in `.claude/rules/`. Behavioral constraints. A rule with `paths:` joins the set when a matching file is read.
4. **Canonical context** — among the rules, as the generated `.claude/rules/canonical.md`. Every file in `workspace-context/shared/locked/`.
5. **Skills** — loaded on invocation, not on every turn.

`workspace.json` itself sits outside this order: scripts read it directly, and skills read it on demand.

User instructions in CLAUDE.md take the highest priority. If CLAUDE.md says "never use semicolons" and a rule says "always use semicolons," CLAUDE.md wins. Rules override default Claude behavior but yield to explicit user instructions. Skills override rules where the skill explicitly says so (for example, the handoff skill auto-commits, which overrides the git-conventions rule's normal commit workflow).

## Customizing CLAUDE.md

CLAUDE.md is a template file that you own. The scaffold provides a default, but you can and should customize it for your project:

**Add project-specific quick reference.** If your project has conventions beyond the workspace defaults — a specific testing command, a deployment URL, a critical API endpoint — add them to the Quick Reference section.

**Add @-references.** If there are files Claude should always see — an architecture overview, a style guide, a domain glossary — add them as @-references. Be mindful of the token cost.

**Update the skills list.** If you add custom skills, document them here so Claude (and your team) knows they exist.

**Remove what does not apply.** If your team does not use a particular skill, removing it from the listing reduces noise. The skill itself stays in the plugin at `.claude/skills/ulysses/` and can still be invoked.

The one thing to preserve is the `@workspace-context/index.md` import. It is how Claude knows which team documents exist — removing it leaves only the canonical truths, which load as a rule. The connection to `workspace.json` needs no import to preserve: the SessionStart hook summarizes it in every chat, and skills read the file when they need it.

Your edits survive upgrades. CLAUDE.md is a template file, so `/workspace-update` merges a new template into your customized copy — and asks about anything it cannot merge cleanly — instead of overwriting it. The one thing the merge takes away is what the template itself has retired because it is no longer true: an include it no longer ships, a bullet it no longer ships, or one of the session lifecycle's own lines — its two skill entries, the bullet describing a session's folder, and the compaction line that named its tracker — wherever your copy still carries them. Each is dropped from the merged result and named in the diff you approve. A bullet the template has merely stopped shipping, and that is still true, is kept as yours.

---

## Key Takeaways

- CLAUDE.md is the entry point — Claude reads it on every turn in the highest-priority context position.
- The `@` import pulls in the index of team-visible context, and the canonical truths load as a generated rule; workspace.json is summarized by the SessionStart hook instead of imported, and skills read it on demand.
- Always-loaded context is a cost you can measure: `context-footprint.mjs --root .` prices it against `workspace.alwaysLoadedBudgetBytes`. A fresh workspace is about 24KB, roughly 5,900 tokens.
- Loading order: CLAUDE.md → hook-injected workspace summary → rules → canonical context → skills on invocation.
- Customize CLAUDE.md for your project, but preserve the `@workspace-context/index.md` import that connects Claude to the workspace's shared memory.
